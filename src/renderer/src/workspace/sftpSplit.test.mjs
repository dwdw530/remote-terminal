import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SFTP_SPLIT_DEFAULT,
  SFTP_SPLIT_DIVIDER,
  SFTP_SPLIT_STEP,
  SFTP_SPLIT_STORAGE_KEY,
  clampSftpSplitRatio,
  nextSftpSplitLeftForKey,
  readSftpSplitRatio,
  resolveSftpSplit,
  sftpSplitMetrics,
  sftpSplitRatioForLeft,
  sftpSplitWidthsForLeft,
  writeSftpSplitRatio
} from './sftpSplit.ts'

const PREFS = 0.65

test('the same 65% preference resolves to the documented widths and restores on widening', () => {
  const wide = resolveSftpSplit(920, PREFS)
  assert.equal(wide.metrics.available, 920 - SFTP_SPLIT_DIVIDER)
  assert.equal(wide.metrics.min, 240)
  assert.equal(wide.left, 593)
  assert.equal(wide.right, 319)
  assert.equal(wide.left + wide.right, wide.metrics.available)

  const medium = resolveSftpSplit(530, PREFS)
  assert.equal(medium.metrics.min, 208)
  assert.equal(medium.left, 314)
  assert.equal(medium.right, 208)
  assert.equal(medium.metrics.resizable, true)

  const narrow = resolveSftpSplit(360, PREFS)
  assert.equal(narrow.metrics.min, 160)
  assert.equal(narrow.left, 192)
  assert.equal(narrow.right, 160)

  // Returning to a wide window restores the untouched preference.
  const restored = resolveSftpSplit(920, PREFS)
  assert.equal(restored.left, 593)
  assert.equal(restored.right, 319)
})

test('odd available widths let the right pane absorb the remainder', () => {
  // 501 - 8 divider = 493 available; even ratio 0.5 would be 246.5.
  const odd = resolveSftpSplit(501, 0.5)
  assert.equal(odd.metrics.available, 493)
  assert.equal(odd.left + odd.right, 493)
  assert.equal(Number.isInteger(odd.left) && Number.isInteger(odd.right), true)
  // At 50% the rounding can differ by 1px and right always absorbs the remainder.
  const tiny = resolveSftpSplit(301, 0.5)
  assert.equal(tiny.metrics.available, 293)
  assert.equal(tiny.left, 147)
  assert.equal(tiny.right, 146)
  assert.equal(tiny.left + tiny.right, 293)
  assert.equal(tiny.metrics.resizable, true)
})

test('unmeasured, zero and extremely narrow containers keep an equal split and disable the handle', () => {
  for (const width of [0, -10, NaN, Infinity]) {
    const layout = resolveSftpSplit(width, PREFS)
    assert.equal(layout.metrics.measured, false)
    assert.equal(layout.metrics.resizable, false)
    assert.deepEqual([layout.left, layout.right], [0, 0])
  }
  // 8px is all divider, no room for panes.
  const dividerOnly = resolveSftpSplit(8, PREFS)
  assert.equal(dividerOnly.metrics.available, 0)
  assert.equal(dividerOnly.metrics.resizable, false)
  assert.deepEqual([dividerOnly.left, dividerOnly.right], [0, 0])
  // 300px container -> 292 available -> min 160 leaves no travel to drag.
  const cramped = resolveSftpSplit(300, PREFS)
  assert.equal(cramped.metrics.available, 292)
  assert.equal(cramped.metrics.resizable, false)
  assert.equal(cramped.left, 146)
  assert.equal(cramped.right, 146)
  assert.equal(nextSftpSplitLeftForKey(146, 'ArrowRight', cramped.metrics), null)
  assert.equal(sftpSplitRatioForLeft(cramped.metrics, 146), null)
})

test('drag previews clamp to dynamic bounds without touching the stored ratio', () => {
  const metrics = sftpSplitMetrics(920)
  assert.deepEqual(sftpSplitWidthsForLeft(metrics, 9999), {
    left: metrics.max,
    right: metrics.available - metrics.max
  })
  assert.deepEqual(sftpSplitWidthsForLeft(metrics, -50), {
    left: metrics.min,
    right: metrics.available - metrics.min
  })
  const moved = sftpSplitWidthsForLeft(metrics, 500)
  assert.equal(moved.left, 500)
  assert.equal(moved.left + moved.right, metrics.available)
  // Cancelling a preview simply re-resolves from the unchanged 65% preference.
  assert.equal(resolveSftpSplit(920, PREFS).left, 593)
})

test('arrow keys move 8px per press and stop at the dynamic boundaries', () => {
  const metrics = sftpSplitMetrics(920)
  assert.equal(nextSftpSplitLeftForKey(500, 'ArrowRight', metrics), 500 + SFTP_SPLIT_STEP)
  assert.equal(nextSftpSplitLeftForKey(500, 'ArrowLeft', metrics), 500 - SFTP_SPLIT_STEP)
  assert.equal(nextSftpSplitLeftForKey(500, 'ArrowUp', metrics), null)
  assert.equal(nextSftpSplitLeftForKey(500, 'Enter', metrics), null)
  assert.equal(nextSftpSplitLeftForKey(metrics.max, 'ArrowRight', metrics), metrics.max)
  assert.equal(nextSftpSplitLeftForKey(metrics.min, 'ArrowLeft', metrics), metrics.min)
  // At the boundary the value does not change, which callers treat as "no preference update".
  assert.equal(nextSftpSplitLeftForKey(metrics.max, 'ArrowRight', metrics), metrics.max)
})

test('committing converts local width into a valid ratio and rejects unusable values', () => {
  const metrics = sftpSplitMetrics(920)
  const ratio = sftpSplitRatioForLeft(metrics, 593)
  assert.ok(ratio !== null && ratio > 0 && ratio < 1)
  assert.equal(Math.round(metrics.available * (ratio ?? 0)), 593)
  assert.equal(sftpSplitRatioForLeft(metrics, 0), null)
  assert.equal(sftpSplitRatioForLeft(metrics, metrics.available), null)
  assert.equal(sftpSplitRatioForLeft(metrics, NaN), null)
  assert.equal(sftpSplitRatioForLeft(sftpSplitMetrics(0), 100), null)
})

test('ratio parsing accepts only finite values strictly between 0 and 1', () => {
  assert.equal(clampSftpSplitRatio(0.65), 0.65)
  assert.equal(clampSftpSplitRatio(0.001), 0.001)
  for (const invalid of [0, 1, -0.2, 1.2, NaN, Infinity, -Infinity, '0.5', null, undefined]) {
    assert.equal(clampSftpSplitRatio(invalid), SFTP_SPLIT_DEFAULT)
  }
})

test('ratio storage is best-effort and tolerates invalid data or blocked storage', () => {
  const memory = new Map()
  const storage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value)
  }
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
  writeSftpSplitRatio(0.65, storage)
  assert.equal(memory.has(SFTP_SPLIT_STORAGE_KEY), true)
  assert.equal(readSftpSplitRatio(storage), 0.65)

  memory.set(SFTP_SPLIT_STORAGE_KEY, '{broken')
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
  memory.set(SFTP_SPLIT_STORAGE_KEY, JSON.stringify(0))
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
  memory.set(SFTP_SPLIT_STORAGE_KEY, JSON.stringify(1))
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
  memory.set(SFTP_SPLIT_STORAGE_KEY, JSON.stringify('wide'))
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
  memory.set(SFTP_SPLIT_STORAGE_KEY, JSON.stringify(0.72))
  assert.equal(readSftpSplitRatio(storage), 0.72)

  const throwing = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('quota')
    }
  }
  assert.equal(readSftpSplitRatio(throwing), SFTP_SPLIT_DEFAULT)
  assert.doesNotThrow(() => writeSftpSplitRatio(0.6, throwing))
  assert.equal(readSftpSplitRatio(null), SFTP_SPLIT_DEFAULT)
  // Writing an invalid ratio falls back to the default rather than persisting garbage.
  writeSftpSplitRatio(0, storage)
  assert.equal(readSftpSplitRatio(storage), SFTP_SPLIT_DEFAULT)
})

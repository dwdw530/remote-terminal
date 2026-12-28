import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SFTP_HEIGHT_DEFAULT,
  SFTP_HEIGHT_LIMITS,
  SFTP_HEIGHT_STORAGE_KEY,
  SFTP_RESIZER_HEIGHT,
  SFTP_TERMINAL_MIN_HEIGHT,
  clampSftpHeightPref,
  nextSftpHeight,
  nextSftpHeightForKey,
  readSftpHeight,
  resolveSftpDrawerHeight,
  sftpDrawerLimits,
  writeSftpHeight
} from './sftpHeight.ts'

// Typical 1280x800 window: workspace column 800px, header ~48px, status ~26px.
const roomy = { columnHeight: 800, otherHeight: 74 }
// Typical 900x600 window.
const small = { columnHeight: 600, otherHeight: 74 }

test('clampSftpHeightPref sanitizes invalid values and clamps the range', () => {
  assert.equal(clampSftpHeightPref(undefined), SFTP_HEIGHT_DEFAULT)
  assert.equal(clampSftpHeightPref('420'), SFTP_HEIGHT_DEFAULT)
  assert.equal(clampSftpHeightPref(NaN), SFTP_HEIGHT_DEFAULT)
  assert.equal(clampSftpHeightPref(Infinity), SFTP_HEIGHT_DEFAULT)
  assert.equal(clampSftpHeightPref(-10), SFTP_HEIGHT_LIMITS.min)
  assert.equal(clampSftpHeightPref(5000), SFTP_HEIGHT_LIMITS.max)
  assert.equal(clampSftpHeightPref(420.6), 421)
})

test('height storage is best-effort and survives unavailable or corrupt storage', () => {
  const memory = new Map()
  const storage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value)
  }
  assert.equal(readSftpHeight(storage), SFTP_HEIGHT_DEFAULT)
  writeSftpHeight(560, storage)
  assert.equal(memory.has(SFTP_HEIGHT_STORAGE_KEY), true)
  assert.equal(readSftpHeight(storage), 560)

  memory.set(SFTP_HEIGHT_STORAGE_KEY, '{not json')
  assert.equal(readSftpHeight(storage), SFTP_HEIGHT_DEFAULT)
  memory.set(SFTP_HEIGHT_STORAGE_KEY, JSON.stringify('tall'))
  assert.equal(readSftpHeight(storage), SFTP_HEIGHT_DEFAULT)
  memory.set(SFTP_HEIGHT_STORAGE_KEY, JSON.stringify(9000))
  assert.equal(readSftpHeight(storage), SFTP_HEIGHT_LIMITS.max)

  const throwing = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('quota')
    }
  }
  assert.equal(readSftpHeight(throwing), SFTP_HEIGHT_DEFAULT)
  assert.doesNotThrow(() => writeSftpHeight(500, throwing))
  assert.equal(readSftpHeight(null), SFTP_HEIGHT_DEFAULT)
})

test('sftpDrawerLimits reserves the terminal minimum and stays within absolute bounds', () => {
  const limits = sftpDrawerLimits(roomy)
  // 800 - 74 - 8 divider - 160 terminal = 558 available for the drawer.
  assert.equal(limits.max, 800 - 74 - SFTP_RESIZER_HEIGHT - SFTP_TERMINAL_MIN_HEIGHT)
  assert.equal(limits.min, SFTP_HEIGHT_LIMITS.min)

  // Other drawers (monitor / exec) reduce the space available to SFTP.
  const withMonitor = sftpDrawerLimits({ columnHeight: 800, otherHeight: 74 + 400 })
  assert.equal(withMonitor.max, 800 - 474 - SFTP_RESIZER_HEIGHT - SFTP_TERMINAL_MIN_HEIGHT)

  // Very small window: 300 - 120 - 8 = 172 is available; the drawer keeps its
  // 140 floor and the terminal gets the remaining 32.
  const tiny = sftpDrawerLimits({ columnHeight: 300, otherHeight: 120 })
  assert.equal(tiny.min, SFTP_HEIGHT_LIMITS.min)
  assert.equal(tiny.max, 172 - 32)

  // When the other drawers alone exceed the column there is no room left and the
  // drawer collapses to 0 instead of pushing the status bar out of the window.
  const exhausted = sftpDrawerLimits({ columnHeight: 600, otherHeight: 74 + 300 + 230 })
  assert.deepEqual(exhausted, { min: 0, max: 0 })

  // Not measured yet: fall back to absolute bounds.
  assert.deepEqual(sftpDrawerLimits({ columnHeight: 0, otherHeight: 0 }), {
    min: SFTP_HEIGHT_LIMITS.min,
    max: SFTP_HEIGHT_LIMITS.max
  })
})

test('resolveSftpDrawerHeight shrinks temporarily and restores the preference on wider windows', () => {
  assert.equal(resolveSftpDrawerHeight({ ...roomy, preferred: 540 }), 540)
  // 900x600 window can only give 600 - 74 - 8 - 160 = 358.
  assert.equal(resolveSftpDrawerHeight({ ...small, preferred: 540 }), 358)
  // The saved preference is untouched and comes back on the roomy window.
  assert.equal(resolveSftpDrawerHeight({ ...roomy, preferred: 540 }), 540)
  // A preference below the minimum is clamped up.
  assert.equal(resolveSftpDrawerHeight({ ...roomy, preferred: 20 }), SFTP_HEIGHT_LIMITS.min)
})

test('nextSftpHeight follows the boundary: dragging up grows, down shrinks, clamped', () => {
  assert.equal(nextSftpHeight(420, 40, roomy), 460)
  assert.equal(nextSftpHeight(420, -40, roomy), 380)
  assert.equal(nextSftpHeight(420, 9999, roomy), sftpDrawerLimits(roomy).max)
  assert.equal(nextSftpHeight(420, -9999, roomy), SFTP_HEIGHT_LIMITS.min)
  // Dragging in a small window starts from the displayed height and clamps.
  const smallLimits = sftpDrawerLimits(small)
  assert.equal(nextSftpHeight(smallLimits.max, 100, small), smallLimits.max)
  assert.equal(nextSftpHeight(300, -400, small), SFTP_HEIGHT_LIMITS.min)
})

test('arrow keys move 8px in screen direction and clamp at limits', () => {
  assert.equal(nextSftpHeightForKey(420, 'ArrowUp', roomy), 428)
  assert.equal(nextSftpHeightForKey(420, 'ArrowDown', roomy), 412)
  assert.equal(nextSftpHeightForKey(420, 'ArrowLeft', roomy), null)
  assert.equal(nextSftpHeightForKey(420, 'Enter', roomy), null)
  const limits = sftpDrawerLimits(roomy)
  assert.equal(nextSftpHeightForKey(limits.max, 'ArrowUp', roomy), limits.max)
  assert.equal(nextSftpHeightForKey(limits.min, 'ArrowDown', roomy), limits.min)
})

test('the persisted 420px default is clamped by the current window', () => {
  assert.equal(resolveSftpDrawerHeight({ ...roomy, preferred: SFTP_HEIGHT_DEFAULT }), SFTP_HEIGHT_DEFAULT)
  // On a 900x600 window the default 420 exceeds the 358 dynamic max.
  assert.equal(resolveSftpDrawerHeight({ ...small, preferred: SFTP_HEIGHT_DEFAULT }), 358)
  // With a 400px monitor drawer open only 800 - 474 - 8 = 318 remains for SFTP and terminal;
  // the terminal reserve wins and the default is clamped to 158.
  assert.equal(resolveSftpDrawerHeight({ columnHeight: 800, otherHeight: 474, preferred: SFTP_HEIGHT_DEFAULT }), 158)
  // With both monitor and exec open on 800px only 800 - 74 - 400 - 230 - 8 = 88 remains;
  // the drawer keeps its floor and the terminal gives way instead of clipping controls.
  assert.equal(
    resolveSftpDrawerHeight({ columnHeight: 800, otherHeight: 74 + 400 + 230, preferred: SFTP_HEIGHT_DEFAULT }),
    88
  )
})

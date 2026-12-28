import test from 'node:test'
import assert from 'node:assert/strict'
import { APPEARANCE_LIMITS, DEFAULT_APPEARANCE_SETTINGS } from '../../../shared/appearance.ts'
import {
  TERMINAL_FONT_WHEEL_DEFAULT,
  TERMINAL_FONT_WHEEL_IDLE_MS,
  TERMINAL_FONT_WHEEL_MAX,
  TERMINAL_FONT_WHEEL_MIN,
  TERMINAL_FONT_WHEEL_PIXEL_THRESHOLD,
  TERMINAL_FONT_WHEEL_STEP,
  TerminalWheelAccumulator,
  clampTerminalFontUnits,
  terminalFontSizeFromUnits,
  terminalFontUnits
} from './fontWheel.ts'

function wheel(overrides = {}) {
  return {
    deltaX: 0,
    deltaY: -100,
    deltaMode: 0,
    ctrlKey: true,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...overrides
  }
}

test('wheel constants stay in sync with shared appearance limits and defaults', () => {
  assert.deepEqual(
    {
      min: TERMINAL_FONT_WHEEL_MIN,
      max: TERMINAL_FONT_WHEEL_MAX,
      step: TERMINAL_FONT_WHEEL_STEP
    },
    APPEARANCE_LIMITS.terminalFontSize
  )
  assert.equal(TERMINAL_FONT_WHEEL_DEFAULT, DEFAULT_APPEARANCE_SETTINGS.terminalFontSize)
  assert.equal(terminalFontUnits(13.5), 27)
  assert.equal(terminalFontSizeFromUnits(27), 13.5)
  assert.equal(terminalFontSizeFromUnits(48), 24)
  assert.equal(clampTerminalFontUnits(5), 20)
  assert.equal(clampTerminalFontUnits(99), 48)
})

test('Ctrl+wheel maps wheel up to zoom in and wheel down to zoom out; other gestures are not handled', () => {
  const acc = new TerminalWheelAccumulator()
  assert.deepEqual(acc.feed(wheel({ deltaY: -100 }), 0), { handled: true, steps: 1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 100 }), 10), { handled: true, steps: -1 })
  for (const bad of [
    wheel({ ctrlKey: false }),
    wheel({ altKey: true }),
    wheel({ metaKey: true }),
    wheel({ shiftKey: true }),
    wheel({ deltaY: 0 }),
    wheel({ deltaY: 0, deltaX: -50 }),
    wheel({ deltaX: -120, deltaY: -20 }),
    wheel({ deltaY: Number.NaN })
  ]) {
    assert.deepEqual(acc.feed(bad, 20), { handled: false, steps: 0 }, JSON.stringify(bad))
  }
})

test('small pixel deltas accumulate to the 40px threshold and keep the remainder', () => {
  const acc = new TerminalWheelAccumulator()
  assert.deepEqual(acc.feed(wheel({ deltaY: -20 }), 0), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -20 }), 10), { handled: true, steps: 1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 20), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 30), { handled: true, steps: 1 })
  // -60 crosses once leaving -20; one more -20 finishes the next notch.
  assert.deepEqual(acc.feed(wheel({ deltaY: -20 }), 40), { handled: true, steps: 1 })
  assert.equal(TERMINAL_FONT_WHEEL_PIXEL_THRESHOLD, 40)
})

test('large pixel deltas and line/page modes produce exactly one step per event', () => {
  const acc = new TerminalWheelAccumulator()
  assert.deepEqual(acc.feed(wheel({ deltaY: -1200 }), 0), { handled: true, steps: 1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 2400 }), 10), { handled: true, steps: -1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -1, deltaMode: 1 }), 20), { handled: true, steps: 1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 500, deltaMode: 1 }), 30), { handled: true, steps: -1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -1, deltaMode: 2 }), 40), { handled: true, steps: 1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 500, deltaMode: 2 }), 50), { handled: true, steps: -1 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 0, deltaMode: 1 }), 60), { handled: false, steps: 0 })
})

test('direction changes, Ctrl release and long pauses discard the partial delta', () => {
  const acc = new TerminalWheelAccumulator()
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 0), { handled: true, steps: 0 })
  // Reversing discards -30, so +30 leaves +30 rather than cancelling to zero.
  assert.deepEqual(acc.feed(wheel({ deltaY: 30 }), 10), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: 30 }), 20), { handled: true, steps: -1 })

  // Ctrl released between small moves resets the remainder.
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 30), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30, ctrlKey: false }), 40), { handled: false, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 50), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 60), { handled: true, steps: 1 })

  // A pause longer than the idle window clears the remainder.
  const pause = TERMINAL_FONT_WHEEL_IDLE_MS + 100
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 1000), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 1000 + pause), { handled: true, steps: 0 })
  assert.deepEqual(acc.feed(wheel({ deltaY: -30 }), 1000 + pause + 20), { handled: true, steps: 1 })
})

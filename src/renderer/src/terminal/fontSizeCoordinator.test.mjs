import test from 'node:test'
import assert from 'node:assert/strict'
import { TerminalFontSizeCoordinator } from './fontSizeCoordinator.ts'
import { TerminalWheelAccumulator } from './fontWheel.ts'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function createHarness(initialUnits = 27) {
  const writes = []
  const resolvers = []
  const errors = []
  const timers = []
  const coordinator = new TerminalFontSizeCoordinator({
    initialUnits,
    minUnits: 20,
    maxUnits: 48,
    intervalMs: 90,
    write: (units) => {
      writes.push(units)
      const { promise, resolve } = Promise.withResolvers()
      resolvers.push(resolve)
      return promise
    },
    onError: (error) => errors.push(error),
    timers: {
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (handle) => {
        if (handle) handle.cleared = true
      }
    }
  })
  return {
    coordinator,
    writes,
    errors,
    timers,
    activeTimers: () => timers.filter((timer) => !timer.cleared),
    resolveNext(result = { ok: true }) {
      const resolve = resolvers.shift()
      assert.ok(resolve, 'expected an in-flight write')
      resolve(result)
    },
    fireTimer() {
      const timer = timers.find((item) => !item.cleared)
      assert.ok(timer, 'expected an active coalescing timer')
      timer.cleared = true
      timer.fn()
    }
  }
}

test('first notch writes immediately, subsequent notches coalesce to the latest target', async () => {
  const h = createHarness()
  assert.equal(h.coordinator.adjustSteps(1), true)
  assert.deepEqual(h.writes, [28])
  assert.equal(h.coordinator.adjustSteps(1), true)
  assert.equal(h.coordinator.adjustSteps(1), true)
  assert.deepEqual(h.writes, [28])
  assert.equal(h.activeTimers().length, 1)
  assert.equal(h.activeTimers()[0].ms, 90)
  h.fireTimer()
  assert.deepEqual(h.writes, [28])
  h.resolveNext()
  await tick()
  // All three notches are preserved: 27 + 3 = 30.
  assert.deepEqual(h.writes, [28, 30])
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28, 30])
  assert.equal(h.activeTimers().length, 0)
})

test('a notch that arrives while an in-flight write resolves fast still waits for the coalescing timer', async () => {
  const h = createHarness()
  h.coordinator.adjustSteps(1)
  h.coordinator.adjustSteps(1)
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28])
  assert.equal(h.activeTimers().length, 1)
  h.fireTimer()
  assert.deepEqual(h.writes, [28, 29])
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28, 29])
})

test('bounds clamp without duplicate writes and accept wheel-back to the confirmed value', async () => {
  const h = createHarness(48)
  assert.equal(h.coordinator.adjustSteps(1), false)
  assert.equal(h.coordinator.adjustSteps(50), false)
  assert.deepEqual(h.writes, [])
  assert.equal(h.coordinator.adjustSteps(-1), true)
  assert.deepEqual(h.writes, [47])
  assert.equal(h.coordinator.adjustSteps(-100), true)
  assert.deepEqual(h.writes, [47])
  h.fireTimer()
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [47, 20])
  h.resolveNext()
  await tick()
  assert.equal(h.coordinator.adjustSteps(-1), false)
  assert.equal(h.coordinator.adjustSteps(1), true)
  assert.deepEqual(h.writes, [47, 20, 21])
})

test('a failed write reports once, returns to the confirmed size and does not retry automatically', async () => {
  const h = createHarness()
  h.coordinator.adjustSteps(1)
  h.coordinator.adjustSteps(1)
  h.resolveNext({ ok: false, error: '写入失败' })
  await tick()
  assert.deepEqual(h.errors, ['写入失败'])
  assert.deepEqual(h.writes, [28])
  assert.equal(h.activeTimers().length, 0)
  // A new user gesture starts from the confirmed size, not the failed target.
  h.coordinator.adjustSteps(1)
  assert.deepEqual(h.writes, [28, 28])
  h.resolveNext()
  await tick()
  assert.deepEqual(h.errors, ['写入失败'])
})

test('an explicit selection clears queued wheel work and wins after an in-flight wheel write', async () => {
  const h = createHarness()
  h.coordinator.adjustSteps(1)
  h.coordinator.adjustSteps(1)
  const explicit = h.coordinator.setExplicitUnits(40)
  assert.equal(h.activeTimers().length, 0)
  // A delayed authoritative snapshot for the in-flight value must not clobber the explicit target.
  h.coordinator.syncConfirmed(28)
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28, 40])
  h.resolveNext()
  assert.deepEqual(await explicit, { ok: true })
  await tick()
  assert.deepEqual(h.writes, [28, 40])
})

test('manual selection equal to the old confirmed value still runs after an in-flight wheel write', async () => {
  const h = createHarness()
  h.coordinator.adjustSteps(1)
  const explicit = h.coordinator.setExplicitUnits(27)
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28, 27])
  h.resolveNext()
  assert.deepEqual(await explicit, { ok: true })
  await tick()
  assert.deepEqual(h.writes, [28, 27])
})

test('explicit selection at the already-confirmed size resolves without a write', async () => {
  const h = createHarness()
  assert.deepEqual(await h.coordinator.setExplicitUnits(27), { ok: true })
  assert.deepEqual(h.writes, [])
})

test('a wheel failure keeps a newer explicit selection queued behind it', async () => {
  const h = createHarness()
  h.coordinator.adjustSteps(1)
  const explicit = h.coordinator.setExplicitUnits(40)
  h.resolveNext({ ok: false, error: '临时失败' })
  await tick()
  assert.deepEqual(h.errors, ['临时失败'])
  assert.deepEqual(h.writes, [28, 40])
  h.resolveNext()
  assert.deepEqual(await explicit, { ok: true })
  await tick()
})

test('explicit failures resolve the caller with the error and return to confirmed size', async () => {
  const h = createHarness()
  const explicit = h.coordinator.setExplicitUnits(40)
  h.resolveNext({ ok: false, error: '没有权限' })
  assert.deepEqual(await explicit, { ok: false, error: '没有权限' })
  assert.deepEqual(h.errors, ['没有权限'])
  assert.deepEqual(h.writes, [40])
  h.coordinator.adjustSteps(1)
  assert.deepEqual(h.writes, [40, 28])
})

test('consumer pipeline: wheel normalization feeds the coordinator and coalesces real notches', async () => {
  const h = createHarness()
  const acc = new TerminalWheelAccumulator()
  const emit = (deltaY, now, overrides = {}) => {
    const result = acc.feed(
      {
        deltaX: 0,
        deltaY,
        deltaMode: 0,
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        ...overrides
      },
      now
    )
    if (result.handled && result.steps !== 0) h.coordinator.adjustSteps(result.steps)
    return result
  }
  assert.deepEqual(emit(-100, 0), { handled: true, steps: 1 })
  assert.deepEqual(h.writes, [28])
  // Sub-threshold trackpad movement does not write anything yet.
  assert.deepEqual(emit(-25, 10), { handled: true, steps: 0 })
  assert.deepEqual(emit(-25, 20), { handled: true, steps: 1 })
  assert.deepEqual(h.writes, [28])
  assert.deepEqual(emit(-25, 30), { handled: true, steps: 0 })
  // Reversal, Ctrl release and normal non-Ctrl wheel never adjust or write.
  assert.deepEqual(emit(30, 40), { handled: true, steps: 0 })
  assert.deepEqual(emit(-30, 50, { ctrlKey: false }), { handled: false, steps: 0 })
  assert.deepEqual(emit(-100, 60, { shiftKey: true }), { handled: false, steps: 0 })
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28])
  h.fireTimer()
  assert.deepEqual(h.writes, [28, 29])
  h.resolveNext()
  await tick()
  assert.deepEqual(h.writes, [28, 29])
})

test('syncConfirmed updates the idle starting point and dispose cancels pending work', async () => {
  const h = createHarness()
  h.coordinator.syncConfirmed(40)
  h.coordinator.adjustSteps(-1)
  assert.deepEqual(h.writes, [39])
  h.resolveNext()
  await tick()

  const h2 = createHarness()
  h2.coordinator.adjustSteps(1)
  h2.coordinator.adjustSteps(1)
  h2.coordinator.dispose()
  assert.equal(h2.activeTimers().length, 0)
  h2.resolveNext()
  await tick()
  assert.deepEqual(h2.writes, [28])
  assert.equal(h2.coordinator.adjustSteps(1), false)
  assert.deepEqual(h2.writes, [28])
})

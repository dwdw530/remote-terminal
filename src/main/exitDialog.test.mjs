import test from 'node:test'
import assert from 'node:assert/strict'
import { ExitDialogManager } from './exitDialogManager.ts'

test('exit dialog manager settles a valid response and ignores late or duplicate ids', async () => {
  const manager = new ExitDialogManager()
  const opened = manager.open('close-action')
  assert.ok(opened)
  assert.equal(manager.hasPending, true)
  assert.equal(manager.pendingKind, 'close-action')
  // A second prompt cannot stack while one is pending.
  assert.equal(manager.open('exit-risk'), null)

  assert.equal(
    manager.respond({ requestId: opened.requestId, action: 'tray', remember: true }),
    true
  )
  assert.equal(manager.hasPending, false)
  assert.deepEqual(await opened.promise, {
    requestId: opened.requestId,
    action: 'tray',
    remember: true
  })
  // Duplicate or late responses never settle a new prompt.
  assert.equal(manager.respond({ requestId: opened.requestId, action: 'exit' }), false)
  const next = manager.open('exit-risk')
  assert.ok(next)
  assert.equal(manager.respond({ requestId: opened.requestId, action: 'quit' }), false)
  assert.equal(manager.hasPending, true)
  manager.respond({ requestId: next.requestId, action: 'cancel' })
  assert.deepEqual(await next.promise, {
    requestId: next.requestId,
    action: 'cancel',
    remember: false
  })
})

test('exit dialog manager rejects actions outside the dialog kind', () => {
  const manager = new ExitDialogManager()
  const close = manager.open('close-action')
  assert.throws(
    () => manager.respond({ requestId: close.requestId, action: 'quit' }),
    /无效的退出确认操作/
  )
  assert.equal(manager.hasPending, true)
  manager.respond({ requestId: close.requestId, action: 'cancel' })
  const risk = manager.open('exit-risk')
  assert.throws(
    () => manager.respond({ requestId: risk.requestId, action: 'tray' }),
    /无效的退出确认操作/
  )
  assert.throws(() => manager.respond({ requestId: '', action: 'cancel' }), /无效的退出确认响应/)
  manager.respond({ requestId: risk.requestId, action: 'handle' })
})

test('a delivered close choice or risk warning remains actionable after the delivery timeout', async () => {
  const manager = new ExitDialogManager()
  for (const [kind, action] of [['close-action', 'exit'], ['exit-risk', 'handle']]) {
    const { requestId, promise } = manager.open(kind)
    assert.equal(manager.acknowledge(requestId), true)
    assert.equal(manager.expireUndelivered(requestId), false)
    assert.equal(manager.open(kind), null)
    assert.equal(manager.respond({ requestId, action }), true)
    assert.equal((await promise).action, action)
  }
})

test('a missed delivery cancels safely and a late acknowledgement cannot claim a newer prompt', async () => {
  const manager = new ExitDialogManager()
  const first = manager.open('close-action')
  assert.equal(manager.acknowledge('wrong-id'), false)
  assert.equal(manager.expireUndelivered(first.requestId), true)
  assert.equal((await first.promise).action, 'cancel')
  const second = manager.open('close-action')
  assert.equal(manager.acknowledge(first.requestId), false)
  assert.equal(manager.expireUndelivered(first.requestId), false)
  assert.equal(manager.expireUndelivered(second.requestId), true)
  assert.equal((await second.promise).action, 'cancel')
})

test('reload cancels even a delivered prompt and unlocks the next close', async () => {
  const manager = new ExitDialogManager()
  const first = manager.open('exit-risk')
  assert.equal(manager.acknowledge(first.requestId), true)
  assert.equal(manager.cancelPending(), true)
  assert.deepEqual(await first.promise, {
    requestId: first.requestId,
    action: 'cancel',
    remember: false
  })
  assert.equal(manager.hasPending, false)
  assert.equal(manager.cancelPending(), false)

  const second = manager.open('close-action')
  assert.ok(second)
  assert.equal(manager.cancelPending(), true)
  assert.equal((await second.promise).action, 'cancel')
  assert.equal(manager.hasPending, false)

  const third = manager.open('close-action')
  assert.ok(third)
  manager.respond({ requestId: third.requestId, action: 'exit' })
  assert.equal((await third.promise).action, 'exit')
})

test('renderer disappearance resolves the pending prompt as null for native fallback', async () => {
  const manager = new ExitDialogManager()
  const opened = manager.open('close-action')
  assert.equal(manager.disappear(), true)
  assert.equal(await opened.promise, null)
  assert.equal(manager.hasPending, false)
  // A fresh prompt works after the renderer returns.
  const next = manager.open('exit-risk')
  assert.ok(next)
  manager.respond({ requestId: next.requestId, action: 'cancel' })
  assert.equal((await next.promise).action, 'cancel')
})

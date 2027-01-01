import test from 'node:test'
import assert from 'node:assert/strict'
import { createSftpFixture, sftpRealpath, waitFor } from './testFixture.mjs'
import { collectExitRisks } from '../../shared/exitRisk.ts'
import { AgentRunner } from '../ai/runner.ts'

function risks(pool, extra = {}) {
  return collectExitRisks({
    activeSshCount: pool.activeCount(),
    activeExecCount: pool.activeExecCount(),
    ...extra
  })
}

test('reproduction: an old exec must not release a replacement connection', async (t) => {
  const hold = Promise.withResolvers()
  const fx = await createSftpFixture(t, { execHold: hold.promise })
  try {
    const execPromise = fx.pool.exec({ sessionId: fx.sessionId, command: 'echo hi' })
    await fx.execEntered
    assert.equal(fx.pool.status(fx.sessionId), 'connected')
    assert.equal(fx.pool.activeExecCount(), 1)

    // Simulate a reconnect while the old exec is still winding down.
    fx.pool.disconnect(fx.sessionId)
    await fx.pool.acquire(fx.sessionId)
    assert.equal(fx.pool.status(fx.sessionId), 'connected')

    hold.resolve()
    await execPromise
    assert.equal(fx.pool.activeExecCount(), 0)
    // Releasing the old exec must not release the new connection's reference.
    assert.equal(fx.pool.status(fx.sessionId), 'connected')
    await assert.doesNotReject(fx.sftp.withChannel(fx.sessionId, sftpRealpath))
  } finally {
    hold.resolve()
  }
})

test('an old lease cannot release a replacement connection; retained task holds stay balanced', async (t) => {
  const fx = await createSftpFixture(t)
  const baselineListeners = fx.pool.listenerCount('state')
  const oldLease = await fx.pool.acquireLease(fx.sessionId)
  fx.pool.disconnect(fx.sessionId)
  const newLease = await fx.pool.acquireLease(fx.sessionId)
  assert.equal(fx.pool.status(fx.sessionId), 'connected')
  assert.equal(fx.pool.activeCount(), 1)

  // The old owner releasing after reconnect must not drop the new owner.
  oldLease.release()
  oldLease.release()
  assert.equal(fx.pool.status(fx.sessionId), 'connected')
  assert.equal(fx.pool.activeCount(), 1)

  newLease.release()
  assert.equal(fx.pool.status(fx.sessionId), 'disconnected')
  assert.equal(fx.pool.activeCount(), 0)
  assert.equal(fx.pool.activeExecCount(), 0)
  assert.deepEqual(risks(fx.pool), [])
  assert.equal(fx.pool.listenerCount('state'), baselineListeners)
})

test('split panes, concurrent browsing, transfer hold during pane close and reconnect all return to baseline', async (t) => {
  const fx = await createSftpFixture(t)
  const baselineStateListeners = fx.pool.listenerCount('state')
  const sessionId = fx.sessionId

  // Two terminal panes hold the SSH connection.
  const paneA = await fx.pool.acquireLease(sessionId)
  const paneB = await fx.pool.acquireLease(sessionId)

  // Two concurrent SFTP browse/transfer operations share one channel.
  const opEntered = Promise.withResolvers()
  const opFinish = Promise.withResolvers()
  const transferEntered = Promise.withResolvers()
  const transferFinish = Promise.withResolvers()
  const browse = fx.sftp.withChannel(sessionId, async (sftp) => {
    const path = await sftpRealpath(sftp)
    opEntered.resolve()
    await opFinish.promise
    return path
  })
  const transfer = fx.sftp.withChannel(sessionId, async (sftp) => {
    const path = await sftpRealpath(sftp)
    transferEntered.resolve()
    await transferFinish.promise
    return path
  })
  await Promise.all([opEntered.promise, transferEntered.promise])
  assert.equal(fx.channels(), 1, 'concurrent operations reuse the cached SFTP channel')
  assert.deepEqual(risks(fx.pool, { activeSftpTransferCount: 1 }), [
    { key: 'ssh', count: 1 },
    { key: 'sftp', count: 1 }
  ])

  // Close pane A: pane B plus both operations keep one SSH connection alive.
  paneA.release()
  assert.equal(fx.pool.status(sessionId), 'connected')
  assert.deepEqual(risks(fx.pool), [{ key: 'ssh', count: 1 }])

  // Close pane B while the transfer is still in flight.
  paneB.release()
  assert.equal(fx.pool.status(sessionId), 'connected')
  assert.deepEqual(risks(fx.pool), [{ key: 'ssh', count: 1 }])

  // Simulated disconnect: old operations finish late on the dead connection
  // and cannot affect the reconnected session.
  fx.pool.disconnect(sessionId)
  assert.equal(fx.pool.status(sessionId), 'disconnected')
  const paneC = await fx.pool.acquireLease(sessionId)
  assert.equal(fx.pool.status(sessionId), 'connected')
  transferFinish.resolve()
  opFinish.resolve()
  // Late completions on the old connection settle without error here and are
  // prevented from affecting the replacement by the connection-bound lease.
  assert.deepEqual(await Promise.all([browse, transfer]), ['/home/tester', '/home/tester'])
  assert.equal(fx.pool.status(sessionId), 'connected', 'old operations must not release pane C')
  assert.deepEqual(risks(fx.pool), [{ key: 'ssh', count: 1 }])

  paneC.release()
  assert.equal(fx.pool.status(sessionId), 'disconnected')
  assert.equal(fx.pool.activeCount(), 0)
  assert.equal(fx.pool.activeExecCount(), 0)
  assert.equal(await fx.sftp.peekChannel(sessionId), null)
  assert.deepEqual(risks(fx.pool), [])
  assert.equal(fx.pool.listenerCount('state'), baselineStateListeners)
})

test('an Agent run holds SSH without auto-connect and its listener/counts return to baseline on dispose', async (t) => {
  const fx = await createSftpFixture(t)
  const baselineListeners = fx.pool.listenerCount('state')
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const ended = Promise.withResolvers()
  const runner = new AgentRunner({
    pool: fx.pool,
    shouldSaveHistory: () => false,
    getDb: () => {
      throw new Error('No persistent data in this test')
    },
    getProviderWithKey: async () => ({
      record: { baseUrl: 'http://127.0.0.1', model: 'test', supportsTools: false, contextLimit: 8000 },
      apiKey: null
    }),
    chatCompletion: async () => {
      entered.resolve()
      await finish.promise
      return { content: 'Completed', toolCalls: [] }
    }
  })
  t.after(() => runner.dispose())

  // Before any connection, retaining does not auto-connect.
  assert.equal(fx.pool.retainConnected(fx.sessionId), null)
  assert.equal(fx.pool.status(fx.sessionId), 'disconnected')
  assert.equal(fx.channels(), 0)

  const pane = await fx.pool.acquireLease(fx.sessionId)
  runner.on('event', (event) => {
    if (event.type === 'run_finished') ended.resolve(event)
  })
  runner.start({ sessionId: fx.sessionId, providerId: 'isolated', prompt: 'Read-only diagnosis' })
  await entered.promise
  pane.release()
  assert.equal(fx.pool.status(fx.sessionId), 'connected')
  assert.equal(runner.activeRunCount(), 1)
  assert.equal(runner.pendingApprovalCount(), 0)

  finish.resolve()
  assert.equal((await ended.promise).status, 'completed')
  assert.equal(fx.pool.activeCount(), 0)
  assert.equal(runner.activeRunCount(), 0)
  assert.deepEqual(risks(fx.pool), [])

  runner.dispose()
  assert.equal(fx.pool.listenerCount('state'), baselineListeners)
})

const loopRounds = (() => {
  const raw = Number(process.env.RT_STABILITY_ROUNDS)
  return Number.isInteger(raw) && raw > 0 ? raw : 50
})()

test('stability loop: connection/task counts, listeners and exit risks return to baseline every round', async (t) => {
  const execDelayMs = 20
  const fx = await createSftpFixture(t, { execDelayMs })
  const sessionId = fx.sessionId
  const baselineStateListeners = fx.pool.listenerCount('state')
  const baselineHostkeyListeners = fx.pool.listenerCount('hostkey')
  const baselineSftpListeners = fx.sftp.listenerCount('channelClosed')
  const startedAt = Date.now()
  let errors = 0
  let execRounds = 0
  let reconnectRounds = 0
  let maxRefsSeen = 0

  for (let round = 0; round < loopRounds; round += 1) {
    try {
      // Split panes act like two terminal leases on the same session.
      const paneA = await fx.pool.acquireLease(sessionId)
      const paneB = await fx.pool.acquireLease(sessionId)
      maxRefsSeen = Math.max(maxRefsSeen, fx.pool.activeCount())

      // Concurrent SFTP operations against the shared channel.
      const gate = Promise.withResolvers()
      const opA = fx.sftp.withChannel(sessionId, async (sftp) => {
        await sftpRealpath(sftp)
        await gate.promise
        return 'a'
      })
      const opB = fx.sftp.withChannel(sessionId, async (sftp) => {
        await sftpRealpath(sftp)
        await gate.promise
        return 'b'
      })
      // Let both operations open the shared channel before panes start closing.
      await waitFor(() => fx.channels() > 0, 'sftp channel')
      await new Promise((resolve) => setImmediate(resolve))
      paneA.release()
      assert.equal(fx.pool.status(sessionId), 'connected')
      assert.deepEqual(
        collectExitRisks({ activeSshCount: fx.pool.activeCount() }),
        [{ key: 'ssh', count: 1 }]
      )

      if (round % 3 === 0) {
        // Real in-flight exec task while panes close: must be visible as risk.
        const execBefore = fx.execs()
        const execPromise = fx.pool.exec({
          sessionId,
          command: 'printf exec-ok',
          timeoutMs: 5000
        })
        await waitFor(() => fx.execs() > execBefore, 'exec channel')
        assert.equal(fx.pool.activeExecCount(), 1)
        assert.deepEqual(
          collectExitRisks({
            activeSshCount: fx.pool.activeCount(),
            activeExecCount: fx.pool.activeExecCount()
          }),
          [
            { key: 'ssh', count: 1 },
            { key: 'exec', count: 1 }
          ]
        )
        paneB.release()
        gate.resolve()
        assert.deepEqual(await Promise.all([opA, opB]), ['a', 'b'])
        const result = await execPromise
        assert.equal(result.exitCode, 0)
        assert.match(result.stdout, /exec-ok/)
        execRounds += 1
      } else {
        gate.resolve()
        paneB.release()
        assert.deepEqual(await Promise.all([opA, opB]), ['a', 'b'])
      }

      if (round % 5 === 0) {
        // User-initiated reconnect while an old lease is still held.
        const oldLease = await fx.pool.acquireLease(sessionId)
        fx.pool.disconnect(sessionId)
        const newLease = await fx.pool.acquireLease(sessionId)
        oldLease.release()
        assert.equal(fx.pool.status(sessionId), 'connected', 'old lease must not release reconnect')
        newLease.release()
        reconnectRounds += 1
      }

      // Every round creates and disposes an AgentRunner to catch listener leaks.
      const runner = new AgentRunner({
        pool: fx.pool,
        shouldSaveHistory: () => false,
        getDb: () => {
          throw new Error('No persistent data in this test')
        },
        getProviderWithKey: async () => {
          throw new Error('not used')
        },
        chatCompletion: async () => ({ content: '', toolCalls: [] })
      })
      assert.equal(runner.activeRunCount(), 0)
      assert.equal(runner.pendingApprovalCount(), 0)
      runner.dispose()

      assert.equal(fx.pool.activeCount(), 0, `round ${round}: active SSH`)
      assert.equal(fx.pool.activeExecCount(), 0, `round ${round}: active exec`)
      assert.equal(fx.pool.status(sessionId), 'disconnected')
      assert.equal(await fx.sftp.peekChannel(sessionId), null)
      assert.deepEqual(risks(fx.pool), [])
      assert.equal(fx.pool.listenerCount('state'), baselineStateListeners)
      assert.equal(fx.pool.listenerCount('hostkey'), baselineHostkeyListeners)
      assert.equal(fx.sftp.listenerCount('channelClosed'), baselineSftpListeners)
    } catch (err) {
      errors += 1
      t.diagnostic(`round ${round} failed: ${err instanceof Error ? err.message : String(err)}`)
      fx.sftp.closeAll()
      fx.pool.disconnectAll()
      throw err
    }
  }

  // After the final round nothing should remain connected or attached.
  const durationMs = Date.now() - startedAt
  assert.equal(fx.pool.activeCount(), 0)
  assert.equal(fx.pool.activeExecCount(), 0)
  assert.equal(await fx.sftp.peekChannel(sessionId), null)
  assert.equal(fx.pool.listenerCount('state'), baselineStateListeners)

  // Disconnect the fixture completely and verify no timers/handles remain.
  await fx.close()
  t.diagnostic(
    `stability loop: rounds=${loopRounds} durationMs=${durationMs} errors=${errors} execRounds=${execRounds} reconnectRounds=${reconnectRounds} maxActiveSsh=${maxRefsSeen} leftoverSsh=${fx.pool.activeCount()} leftoverExec=${fx.pool.activeExecCount()} leftoverChannel=${await fx.sftp.peekChannel(sessionId)} stateListeners=${fx.pool.listenerCount('state')}/${baselineStateListeners} sftpChannelClosed=${fx.sftp.listenerCount('channelClosed')}/${baselineSftpListeners}`
  )
})

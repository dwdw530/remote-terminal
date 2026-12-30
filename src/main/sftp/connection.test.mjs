import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import ssh2 from 'ssh2'
import { SshPool } from '../ssh/pool.ts'
import { SftpConnectionManager } from './connection.ts'
import { collectExitRisks } from '../../shared/exitRisk.ts'
import { AgentRunner } from '../ai/runner.ts'

const { Server, utils } = ssh2
const hostKey = utils.generateKeyPairSync('ed25519').private

async function fixture(t, { rejectSftp = false } = {}) {
  const clients = new Set()
  let channelCount = 0
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => {})
    client.on('authentication', (ctx) => ctx.accept())
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp, reject) => {
          if (rejectSftp) return reject()
          channelCount += 1
          const sftp = acceptSftp()
          sftp.on('REALPATH', (id) => {
            sftp.name(id, [{ filename: '/home/tester', longname: '/home/tester', attrs: {} }])
          })
        })
      })
    })
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const record = {
    id: 'test-session', name: 'Isolated SSH', type: 'ssh',
    host: '127.0.0.1', port: server.address().port, username: 'tester',
    authType: 'password', keyPath: null, jumpSessionId: null, proxyType: 'none'
  }
  const pool = new SshPool({
    getSessionWithSecret: async () => ({ record, password: 'test-only', proxyPassword: null }),
    listSessions: () => [record],
    getKnownHost: () => null,
    saveKnownHost: () => {}
  })
  pool.on('hostkey', ({ requestId }) => pool.confirmHostKey(requestId, true))
  const sftp = new SftpConnectionManager(pool)
  t.after(async () => {
    sftp.closeAll()
    pool.disconnectAll()
    for (const client of clients) client.end()
    await new Promise((resolve) => server.close(resolve))
  })
  return { pool, sftp, sessionId: record.id, channels: () => channelCount }
}

function realpath(sftp) {
  const { promise, resolve, reject } = Promise.withResolvers()
  sftp.realpath('.', (error, path) => error ? reject(error) : resolve(path))
  return promise
}

test('closing the last terminal releases cached SFTP and leaves no SSH exit risk', async (t) => {
  const { pool, sftp, sessionId, channels } = await fixture(t)
  await pool.acquire(sessionId)
  assert.equal(await sftp.withChannel(sessionId, realpath), '/home/tester')
  assert.equal(await sftp.withChannel(sessionId, realpath), '/home/tester')
  assert.equal(channels(), 1, 'browsing reuses the channel while a terminal owns SSH')
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'disconnected')
  assert.deepEqual(collectExitRisks({ activeSshCount: pool.activeCount() }), [])
  assert.equal(await sftp.peekChannel(sessionId), null)
})

test('closing one split pane retains SSH until the remaining pane closes', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  await pool.acquire(sessionId)
  await sftp.withChannel(sessionId, realpath)
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'connected')
  assert.deepEqual(collectExitRisks({ activeSshCount: pool.activeCount() }), [{ key: 'ssh', count: 1 }])
  pool.release(sessionId)
  assert.equal(pool.activeCount(), 0)
})

test('an in-flight SFTP operation survives terminal close and releases SSH after completion', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const operation = sftp.withChannel(sessionId, async (channel) => {
    const path = await realpath(channel)
    entered.resolve()
    await finish.promise
    return path
  })
  await entered.promise
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'connected')
  assert.deepEqual(collectExitRisks({ activeSshCount: pool.activeCount(), activeSftpTransferCount: 1 }),
    [{ key: 'ssh', count: 1 }, { key: 'sftp', count: 1 }])
  finish.resolve()
  assert.equal(await operation, '/home/tester')
  assert.equal(pool.activeCount(), 0)
})

test('concurrent SFTP users retain one shared channel until both operations finish', async (t) => {
  const { pool, sftp, sessionId, channels } = await fixture(t)
  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  const entered = [Promise.withResolvers(), Promise.withResolvers()]
  const operations = gates.map((gate, index) => sftp.withChannel(sessionId, async (channel) => {
    const path = await realpath(channel)
    entered[index].resolve()
    await gate.promise
    return path
  }))
  await Promise.all(entered.map((gate) => gate.promise))
  assert.equal(channels(), 1)
  gates[0].resolve()
  assert.equal(await operations[0], '/home/tester')
  assert.equal(pool.status(sessionId), 'connected')
  gates[1].resolve()
  assert.equal(await operations[1], '/home/tester')
  assert.equal(pool.activeCount(), 0)
})

test('SFTP callback and channel-open failures release their SSH references', async (t) => {
  const first = await fixture(t)
  await assert.rejects(first.sftp.withChannel(first.sessionId, async (channel) => {
    assert.equal(await realpath(channel), '/home/tester')
    throw new Error('operation failed')
  }), /operation failed/)
  assert.equal(first.pool.activeCount(), 0)
  const second = await fixture(t, { rejectSftp: true })
  await assert.rejects(second.sftp.withChannel(second.sessionId, realpath))
  assert.equal(second.pool.activeCount(), 0)
})

test('an old SFTP operation cannot release a reference on a reconnected terminal', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const old = sftp.withChannel(sessionId, async (channel) => {
    const path = await realpath(channel)
    entered.resolve()
    await finish.promise
    return path
  })
  await entered.promise
  const releaseOldTask = pool.retainConnected(sessionId)
  pool.disconnect(sessionId)
  await pool.acquire(sessionId)
  releaseOldTask()
  finish.resolve()
  assert.equal(await old, '/home/tester')
  assert.equal(pool.status(sessionId), 'connected')
  assert.equal(await sftp.withChannel(sessionId, realpath), '/home/tester')
  pool.release(sessionId)
  assert.equal(pool.activeCount(), 0)
})

test('a real Agent run survives closing the last terminal and releases SSH when it finishes', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  await sftp.withChannel(sessionId, realpath)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const ended = Promise.withResolvers()
  const runner = new AgentRunner({
    pool,
    shouldSaveHistory: () => false,
    getDb: () => { throw new Error('No persistent data in this test') },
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
  runner.on('event', (event) => {
    if (event.type === 'run_finished') ended.resolve(event)
  })
  runner.start({ sessionId, providerId: 'isolated', prompt: 'Read-only diagnosis' })
  await entered.promise
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'connected')
  assert.equal(runner.activeRunCount(), 1)
  finish.resolve()
  assert.equal((await ended.promise).status, 'completed')
  assert.equal(pool.activeCount(), 0)
  assert.equal(runner.activeRunCount(), 0)
})

test('an existing task retains SSH without auto-connect or duplicate release', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  assert.equal(pool.retainConnected(sessionId), null, 'retaining a task never auto-connects')
  await pool.acquire(sessionId)
  const releaseTask = pool.retainConnected(sessionId)
  await sftp.withChannel(sessionId, realpath)
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'connected')
  assert.deepEqual(collectExitRisks({ activeSshCount: pool.activeCount() }), [{ key: 'ssh', count: 1 }])
  releaseTask()
  releaseTask()
  assert.equal(pool.activeCount(), 0)
  assert.deepEqual(collectExitRisks({ activeSshCount: pool.activeCount() }), [])
})

test('an automatic listing never reconnects, but explicit browsing still works offline', async (t) => {
  const { pool, sftp, sessionId, channels } = await fixture(t)
  const read = async (channel) => ({ path: await realpath(channel), parent: '/', entries: [] })
  await assert.rejects(sftp.listDirectory(sessionId, false, read), /尚未连接/)
  assert.equal(channels(), 0)
  assert.equal((await sftp.listDirectory(sessionId, true, read)).path, '/home/tester')
  assert.equal(channels(), 1)
  assert.equal(pool.activeCount(), 0)
  assert.equal(sftp.hasBrowsed(sessionId, '/home/tester'), false)
})

test('bookmark rebind requires a successful directory read on this exact SSH connection', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  assert.equal(sftp.hasBrowsed(sessionId, '/logs'), false)
  await assert.rejects(sftp.listDirectory(sessionId, false, async () => {
    throw new Error('denied')
  }), /denied/)
  assert.equal(sftp.hasBrowsed(sessionId, '/logs'), false)
  await sftp.listDirectory(sessionId, false, async () => ({ path: '/logs', entries: [], parent: '/' }))
  assert.equal(sftp.hasBrowsed(sessionId, '/logs'), true)
  assert.equal(sftp.hasBrowsed(sessionId, '/Logs'), false)
  assert.equal(sftp.hasBrowsed('other', '/logs'), false)
  pool.disconnect(sessionId)
  await pool.acquire(sessionId)
  assert.equal(sftp.hasBrowsed(sessionId, '/logs'), false)
  pool.release(sessionId)
})

test('an expired read releases only its own SSH hold and cannot grant a late rebind', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const controller = new AbortController()
  const listing = sftp.listDirectory(sessionId, false, async () => {
    entered.resolve()
    await finish.promise
    return { path: '/old', parent: '/', entries: [] }
  }, controller.signal)
  await entered.promise
  controller.abort(new Error('timeout'))
  assert.equal(pool.status(sessionId), 'connected')
  assert.equal(await sftp.withExistingChannel(sessionId, realpath), '/home/tester')
  pool.release(sessionId)
  assert.equal(pool.activeCount(), 0)
  finish.resolve()
  await assert.rejects(listing, /timeout/)
  assert.equal(sftp.hasBrowsed(sessionId, '/old'), false)
})

test('a late directory read cannot authorize a path on a replacement connection', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const read = sftp.listDirectory(sessionId, false, async () => {
    entered.resolve()
    await finish.promise
    return { path: '/old', parent: '/', entries: [] }
  })
  await entered.promise
  pool.disconnect(sessionId)
  await pool.acquire(sessionId)
  finish.resolve()
  await assert.rejects(read, /连接已断开/)
  assert.equal(sftp.hasBrowsed(sessionId, '/old'), false)
  pool.release(sessionId)
})

test('withExistingChannel fails cleanly when disconnected and never opens a connection', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await assert.rejects(sftp.withExistingChannel(sessionId, realpath), /会话尚未连接/)
  assert.equal(pool.status(sessionId), 'disconnected')
  assert.equal(pool.activeCount(), 0)
  // No implicit connection is attempted: the client never even connects.
  await pool.acquire(sessionId)
  assert.equal(await sftp.withExistingChannel(sessionId, realpath), '/home/tester')
  assert.equal(pool.status(sessionId), 'connected')
  // The borrowed reference does not keep SSH alive after the owner releases it.
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'disconnected')
  assert.equal(pool.activeCount(), 0)
})

test('withExistingChannel releases its reference after a successful or failed read', async (t) => {
  const { pool, sftp, sessionId } = await fixture(t)
  await pool.acquire(sessionId)
  assert.equal(await sftp.withExistingChannel(sessionId, realpath), '/home/tester')
  await assert.rejects(
    sftp.withExistingChannel(sessionId, async () => {
      throw new Error('remote listing failed')
    }),
    /remote listing failed/
  )
  // Only the terminal's own reference remains; releasing it drops the connection.
  pool.release(sessionId)
  assert.equal(pool.status(sessionId), 'disconnected')
  assert.equal(pool.activeCount(), 0)
})

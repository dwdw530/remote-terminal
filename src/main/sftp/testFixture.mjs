import { once } from 'node:events'
import ssh2 from 'ssh2'
import { SshPool } from '../ssh/pool.ts'
import { SftpConnectionManager } from './connection.ts'

const { Server, utils } = ssh2
const hostKey = utils.generateKeyPairSync('ed25519').private

/**
 * Loopback-only SSH/SFTP test fixture. It never accepts anything except
 * 127.0.0.1 and uses an in-memory host key. Supports gated SFTP/exec/shell
 * channels so stability tests can hold a channel open while reconnecting.
 */
export async function createSftpFixture(
  t,
  {
    rejectSftp = false,
    execHold = null,
    execDelayMs = 0,
    realpathHold = null,
    shellBanner = 'shell-ready\n'
  } = {}
) {
  const clients = new Set()
  let channelCount = 0
  let execCount = 0
  let shellCount = 0
  const execEntered = Promise.withResolvers()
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
            const reply = () => {
              try {
                sftp.name(id, [{ filename: '/home/tester', longname: '/home/tester', attrs: {} }])
              } catch {
                // The channel may have closed while the gate was held.
              }
            }
            if (realpathHold) void Promise.resolve(realpathHold).then(reply)
            else reply()
          })
        })
        session.on('pty', (accept) => accept && accept())
        session.on('window-change', (accept) => accept && accept())
        session.on('shell', (accept) => {
          shellCount += 1
          const stream = accept()
          try {
            stream.write(shellBanner)
          } catch {
            // The channel may already be closed.
          }
          stream.on('data', (chunk) => {
            try {
              stream.write(`echo:${chunk.toString('utf8')}`)
            } catch {
              // Ignore writes racing channel teardown.
            }
          })
          stream.on('close', () => stream.end())
        })
        session.on('exec', (accept) => {
          execCount += 1
          const stream = accept()
          execEntered.resolve()
          const finish = () => {
            try {
              stream.write('exec-ok\n')
              stream.exit(0)
              stream.end()
            } catch {
              // The connection may have been torn down while the command ran.
            }
          }
          if (execHold) {
            void Promise.resolve(execHold).then(finish)
          } else if (execDelayMs > 0) {
            setTimeout(finish, execDelayMs)
          } else {
            finish()
          }
        })
      })
    })
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const record = {
    id: 'test-session',
    name: 'Isolated SSH',
    type: 'ssh',
    host: '127.0.0.1',
    port: server.address().port,
    username: 'tester',
    authType: 'password',
    keyPath: null,
    jumpSessionId: null,
    proxyType: 'none'
  }
  const pool = new SshPool({
    getSessionWithSecret: async () => ({ record, password: 'test-only', proxyPassword: null }),
    listSessions: () => [record],
    getKnownHost: () => null,
    saveKnownHost: () => {}
  })
  pool.on('hostkey', ({ requestId }) => pool.confirmHostKey(requestId, true))
  const sftp = new SftpConnectionManager(pool)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    sftp.closeAll()
    pool.disconnectAll()
    for (const client of clients) client.end()
    await new Promise((resolve) => server.close(resolve))
  }
  if (t?.after) t.after(close)
  return {
    pool,
    sftp,
    sessionId: record.id,
    channels: () => channelCount,
    execs: () => execCount,
    shells: () => shellCount,
    execEntered: execEntered.promise,
    close
  }
}

export function sftpRealpath(sftp) {
  const { promise, resolve, reject } = Promise.withResolvers()
  sftp.realpath('.', (error, path) => (error ? reject(error) : resolve(path)))
  return promise
}

export function waitFor(predicate, label = 'condition', timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      try {
        const value = predicate()
        if (value) {
          resolve(value)
          return
        }
      } catch (err) {
        reject(err)
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`))
        return
      }
      setTimeout(tick, 5)
    }
    tick()
  })
}

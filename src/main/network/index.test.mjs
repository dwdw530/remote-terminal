import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import ssh2 from 'ssh2'
import { MAX_JUMP_HOPS, resolveJumpChain } from '../ssh/jump.ts'
import { openProxySocket } from '../ssh/proxy.ts'
import { SshPool } from '../ssh/pool.ts'
import { PortForwardManager } from '../ssh/portForward.ts'
import {
  deletePortForward,
  listPortForwards,
  savePortForward
} from '../store/portForwards.ts'
import {
  buildSessionExportPayload,
  commitSessionImport,
  parseSessionImportJson,
  parseSshConfigText
} from '../store/sessionTransfer.ts'

const { Server, utils } = ssh2

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await delay(intervalMs)
  }
}

function listen(server, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : port)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve()
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

async function getFreePort() {
  const server = net.createServer()
  const port = await listen(server)
  await closeServer(server)
  return port
}

function readSocketData(socket, byteLength, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('读取 socket 数据超时'))
    }, timeoutMs)
    const onData = (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= byteLength) {
        cleanup()
        const all = Buffer.concat(chunks)
        resolve(all.subarray(0, byteLength))
      }
    }
    const onError = (err) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      if (total >= byteLength) return
      cleanup()
      reject(new Error('socket 在读取完成前关闭'))
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.resume()
  })
}

async function exchangeEcho(port, payload, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    const chunks = []
    let total = 0
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('echo 超时'))
    }, 4000)
    socket.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= Buffer.byteLength(payload)) {
        clearTimeout(timer)
        socket.end()
        resolve(Buffer.concat(chunks).toString('utf8'))
      }
    })
  })
}

async function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

async function assertPortClosed(port) {
  const deadline = Date.now() + 1500
  for (;;) {
    if (!(await isPortOpen(port))) return
    if (Date.now() > deadline) throw new Error(`端口 ${port} 仍然开放`)
    await delay(25)
  }
}

async function startEchoServer() {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(chunk))
  })
  const port = await listen(server)
  return {
    server,
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await closeServer(server)
    }
  }
}

/* ------------------------------------------------------------------ */
/* Mock SSH server & SshPool fixture                                   */
/* ------------------------------------------------------------------ */

function createMockSshServer(options = {}) {
  const hostKey = options.hostKey ?? utils.generateKeyPairSync('ed25519').private
  const connections = []
  const execCommands = []
  const tcpipRequests = []
  const forwardRequests = []
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    connections.push(client)
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' || ctx.method === 'none') ctx.accept()
      else ctx.reject()
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, reject, info) => {
          execCommands.push(info.command)
          const stream = acceptExec()
          if (options.onExec) {
            options.onExec(stream, info, client)
            return
          }
          stream.write(`${options.execPrefix ?? 'exec:'}${info.command}`)
          stream.exit(0)
          stream.end()
        })
      })
      client.on('tcpip', (accept, reject, info) => {
        tcpipRequests.push(info)
        if (options.onTcpip) {
          options.onTcpip(accept, reject, info, client)
          return
        }
        if (!options.allowTcpip) {
          reject()
          return
        }
        const stream = accept()
        const socket = net.createConnection({ host: info.destIP, port: info.destPort })
        socket.on('error', () => {
          try {
            stream.close()
          } catch {}
        })
        stream.on('error', () => socket.destroy())
        socket.on('connect', () => {
          stream.pipe(socket)
          socket.pipe(stream)
        })
      })
      client.on('request', (accept, reject, name, info) => {
        forwardRequests.push({ name, info })
        if (name === 'tcpip-forward' || name === 'cancel-tcpip-forward') {
          if (options.onRequest) {
            options.onRequest(accept, reject, name, info, client)
            return
          }
          accept?.()
        } else {
          reject?.()
        }
      })
    })
  })
  return listen(server, '127.0.0.1', options.port ?? 0).then((port) => ({
    server,
    port,
    hostKey,
    connections,
    execCommands,
    tcpipRequests,
    forwardRequests
  }))
}

function makeSessionRecord(id, name, host, port, overrides = {}) {
  const now = new Date().toISOString()
  return {
    id,
    name,
    type: 'ssh',
    host,
    port,
    username: 'tester',
    authType: 'password',
    keyPath: null,
    hasSecret: true,
    jumpSessionId: null,
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    hasProxySecret: false,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function createPoolFixture() {
  const sessions = new Map()
  const known = new Map()
  let seq = 0
  const deps = {
    getSessionWithSecret: async (id) => {
      const entry = sessions.get(id)
      if (!entry) throw new Error('会话不存在')
      return {
        record: entry.record,
        password: entry.password,
        proxyPassword: entry.proxyPassword
      }
    },
    listSessions: () => [...sessions.values()].map((entry) => entry.record),
    getKnownHost: (host, port) => known.get(`${host}:${port}`) ?? null,
    saveKnownHost: (host, port, keyType, fingerprint) => {
      known.set(`${host}:${port}`, { keyType, fingerprint })
    }
  }
  const pool = new SshPool(deps)
  const addSession = (name, port, overrides = {}, secrets = {}) => {
    const id = `session-${++seq}`
    const record = makeSessionRecord(id, name, '127.0.0.1', port, overrides)
    sessions.set(id, {
      record,
      password: secrets.password ?? 'pw',
      proxyPassword: secrets.proxyPassword ?? null
    })
    return { id, record }
  }
  return { pool, addSession, known }
}

function autoConfirmHostkeys(pool, options = {}) {
  const requests = []
  pool.on('hostkey', (request) => {
    requests.push(request)
    const accept = !options.reject && !(options.rejectSessions ?? []).includes(request.sessionId)
    setImmediate(() => {
      try {
        pool.confirmHostKey(request.requestId, accept)
      } catch {
        // The request may already have been cancelled.
      }
    })
  })
  return requests
}

/* ------------------------------------------------------------------ */
/* 1. Jump chain validation                                            */
/* ------------------------------------------------------------------ */

test('跳板链解析：顺序、防环、跳数上限与非 SSH 拒绝', () => {
  const nodes = new Map([
    ['j1', { id: 'j1', name: 'j1', type: 'ssh', jumpSessionId: null }],
    ['j2', { id: 'j2', name: 'j2', type: 'ssh', jumpSessionId: 'j1' }],
    ['j3', { id: 'j3', name: 'j3', type: 'ssh', jumpSessionId: 'j2' }],
    ['target', { id: 'target', name: 'target', type: 'ssh', jumpSessionId: 'j3' }],
    ['rdp', { id: 'rdp', name: 'rdp', type: 'rdp', jumpSessionId: null }]
  ])
  const lookup = (id) => nodes.get(id)

  assert.deepEqual(resolveJumpChain('target', lookup), ['j1', 'j2', 'j3', 'target'])
  assert.deepEqual(resolveJumpChain('j1', lookup), ['j1'])
  assert.equal(MAX_JUMP_HOPS, 5)

  // Self loop
  nodes.set('self', { id: 'self', name: 'self', type: 'ssh', jumpSessionId: 'self' })
  assert.throws(() => resolveJumpChain('self', lookup), /循环引用/)

  // 2-node cycle
  nodes.set('a', { id: 'a', name: 'a', type: 'ssh', jumpSessionId: 'b' })
  nodes.set('b', { id: 'b', name: 'b', type: 'ssh', jumpSessionId: 'a' })
  assert.throws(() => resolveJumpChain('a', lookup), /循环引用/)

  // 3-node cycle
  nodes.set('c', { id: 'c', name: 'c', type: 'ssh', jumpSessionId: 'd' })
  nodes.set('d', { id: 'd', name: 'd', type: 'ssh', jumpSessionId: 'e' })
  nodes.set('e', { id: 'e', name: 'e', type: 'ssh', jumpSessionId: 'c' })
  assert.throws(() => resolveJumpChain('c', lookup), /循环引用/)

  // More than 5 hops
  for (let i = 1; i <= 7; i += 1) {
    nodes.set(`h${i}`, {
      id: `h${i}`,
      name: `h${i}`,
      type: 'ssh',
      jumpSessionId: i === 1 ? null : `h${i - 1}`
    })
  }
  assert.throws(() => resolveJumpChain('h7', lookup), /不能超过 5 级/)
  // Exactly 5 hops is allowed
  assert.equal(resolveJumpChain('h6', lookup).length, 6)

  // Non-SSH jump
  nodes.set('to-rdp', { id: 'to-rdp', name: 'to-rdp', type: 'ssh', jumpSessionId: 'rdp' })
  assert.throws(() => resolveJumpChain('to-rdp', lookup), /已是存在的 SSH 会话|必须为已存在的 SSH 会话/)
  // Missing jump
  nodes.set('to-missing', { id: 'to-missing', name: 'x', type: 'ssh', jumpSessionId: 'nope' })
  assert.throws(() => resolveJumpChain('to-missing', lookup), /必须为已存在的 SSH 会话/)
})

/* ------------------------------------------------------------------ */
/* 2. HTTP CONNECT / SOCKS5 proxy client                               */
/* ------------------------------------------------------------------ */

function startHttpProxy(options = {}) {
  const requests = []
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk.toString('latin1')
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      socket.removeListener('data', onData)
      const head = buffer.slice(0, headerEnd)
      const rest = buffer.slice(headerEnd + 4)
      const lines = head.split('\r\n')
      const headers = {}
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':')
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
        }
      }
      requests.push({ line: lines[0] ?? '', headers })
      if (options.auth) {
        const expected =
          'Basic ' +
          Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')
        if (headers['proxy-authorization'] !== expected) {
          socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
          return
        }
      }
      if (options.status && options.status !== 200) {
        socket.end(`HTTP/1.1 ${options.status} Error\r\n\r\n`)
        return
      }
      const early = options.early ?? ''
      socket.write(`HTTP/1.1 200 Connection Established\r\n\r\n${early}`)
      if (options.tunnelPort) {
        const target = net.createConnection({ host: '127.0.0.1', port: options.tunnelPort })
        target.on('error', () => socket.destroy())
        socket.on('error', () => target.destroy())
        target.on('connect', () => {
          socket.pipe(target)
          target.pipe(socket)
          if (rest.length > 0) target.write(Buffer.from(rest, 'latin1'))
        })
        return
      }
      socket.on('data', (data) => {
        if (options.echo !== false) socket.write(data)
      })
      if (rest.length > 0 && options.echo !== false) {
        socket.write(Buffer.from(rest, 'latin1'))
      }
    }
    socket.on('data', onData)
  })
  return listen(server).then((port) => ({ server, port, requests }))
}

function startSocks5Proxy(options = {}) {
  const requests = []
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let stage = 'greet'
    let tunnelSocket = null
    const process = () => {
      for (;;) {
        if (stage === 'greet') {
          if (buffer.length < 2) return
          if (buffer[0] !== 0x05) {
            socket.destroy()
            return
          }
          const count = buffer[1]
          if (buffer.length < 2 + count) return
          const methods = buffer.subarray(2, 2 + count)
          buffer = buffer.subarray(2 + count)
          if (options.requireAuth) {
            if (!methods.includes(0x02)) {
              socket.end(Buffer.from([0x05, 0xff]))
              return
            }
            socket.write(Buffer.from([0x05, 0x02]))
            stage = 'auth'
            continue
          }
          socket.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
          continue
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return
          const ulen = buffer[1]
          if (buffer.length < 2 + ulen + 1) return
          const plen = buffer[2 + ulen]
          if (buffer.length < 2 + ulen + 1 + plen) return
          const user = buffer.subarray(2, 2 + ulen).toString('utf8')
          const pass = buffer.subarray(2 + ulen + 1, 2 + ulen + 1 + plen).toString('utf8')
          buffer = buffer.subarray(2 + ulen + 1 + plen)
          if (user === (options.username ?? '') && pass === (options.password ?? '')) {
            socket.write(Buffer.from([0x01, 0x00]))
            stage = 'request'
            continue
          }
          socket.end(Buffer.from([0x01, 0x01]))
          return
        }
        if (stage === 'request') {
          if (buffer.length < 4) return
          const cmd = buffer[1]
          const atyp = buffer[3]
          let host = ''
          let addrLen = 0
          if (atyp === 0x01) {
            if (buffer.length < 4 + 4 + 2) return
            host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`
            addrLen = 4
          } else if (atyp === 0x04) {
            if (buffer.length < 4 + 16 + 2) return
            const parts = []
            for (let i = 0; i < 16; i += 2) {
              parts.push(buffer.readUInt16BE(4 + i).toString(16))
            }
            host = parts.join(':')
            addrLen = 16
          } else if (atyp === 0x03) {
            if (buffer.length < 5) return
            const len = buffer[4]
            if (buffer.length < 5 + len + 2) return
            host = buffer.subarray(5, 5 + len).toString('utf8')
            addrLen = len
          } else {
            socket.destroy()
            return
          }
          const headSize = atyp === 0x03 ? 5 + addrLen : 4 + addrLen
          const total = headSize + 2
          if (buffer.length < total) return
          const destPort = buffer.readUInt16BE(headSize)
          buffer = buffer.subarray(total)
          requests.push({ cmd, atyp, host, port: destPort })
          if (cmd !== 0x01) {
            socket.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const rep = options.replyCode ?? 0x00
          if (rep !== 0x00) {
            socket.end(Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const early = options.early ? Buffer.from(options.early) : Buffer.alloc(0)
          socket.write(
            Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]), early])
          )
          if (options.tunnelPort) {
            tunnelSocket = net.createConnection({ host: '127.0.0.1', port: options.tunnelPort })
            tunnelSocket.on('error', () => socket.destroy())
            socket.on('error', () => tunnelSocket?.destroy())
            socket.on('close', () => tunnelSocket?.destroy())
            tunnelSocket.on('data', (data) => socket.write(data))
          }
          stage = 'tunnel'
          continue
        }
        if (stage === 'tunnel') {
          if (buffer.length > 0) {
            if (tunnelSocket) tunnelSocket.write(buffer)
            else socket.write(buffer)
            buffer = Buffer.alloc(0)
          }
          return
        }
      }
    }
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      process()
    })
  })
  return listen(server).then((port) => ({ server, port, requests }))
}

test('HTTP CONNECT 代理：无认证/认证/错误/CRLF 注入拦截/粘包不丢字节', async () => {
  // No auth + sticky early packet
  const plainProxy = await startHttpProxy({ early: 'EARLY' })
  try {
    const sock = await openProxySocket({
      type: 'http',
      proxyHost: '127.0.0.1',
      proxyPort: plainProxy.port,
      targetHost: 'example.test',
      targetPort: 22,
      timeoutMs: 3000
    })
    assert.equal((await readSocketData(sock, 5)).toString(), 'EARLY')
    sock.write('ping')
    assert.equal((await readSocketData(sock, 4)).toString(), 'ping')
    sock.destroy()
    assert.equal(plainProxy.requests.length, 1)
    assert.equal(plainProxy.requests[0].line, 'CONNECT example.test:22 HTTP/1.1')
  } finally {
    await closeServer(plainProxy.server)
  }

  // Basic auth success and failure
  const authProxy = await startHttpProxy({ auth: { username: 'user', password: 'pass' } })
  try {
    const sock = await openProxySocket({
      type: 'http',
      proxyHost: '127.0.0.1',
      proxyPort: authProxy.port,
      proxyUsername: 'user',
      proxyPassword: 'pass',
      targetHost: '10.0.0.5',
      targetPort: 80,
      timeoutMs: 3000
    })
    sock.destroy()
    assert.equal(authProxy.requests.length, 1)
    assert.ok(authProxy.requests[0].headers['proxy-authorization']?.startsWith('Basic '))

    await assert.rejects(
      () =>
        openProxySocket({
          type: 'http',
          proxyHost: '127.0.0.1',
          proxyPort: authProxy.port,
          proxyUsername: 'user',
          proxyPassword: 'wrong',
          targetHost: '10.0.0.5',
          targetPort: 80,
          timeoutMs: 3000
        }),
      /代理认证失败/
    )
  } finally {
    await closeServer(authProxy.server)
  }

  // 403 forbidden
  const forbiddenProxy = await startHttpProxy({ status: 403 })
  try {
    await assert.rejects(
      () =>
        openProxySocket({
          type: 'http',
          proxyHost: '127.0.0.1',
          proxyPort: forbiddenProxy.port,
          targetHost: '10.0.0.5',
          targetPort: 80,
          timeoutMs: 3000
        }),
      /代理拒绝连接到目标主机/
    )
  } finally {
    await closeServer(forbiddenProxy.server)
  }

  // CRLF injection in target host / username / password is rejected before connecting
  await assert.rejects(
    () =>
      openProxySocket({
        type: 'http',
        proxyHost: '127.0.0.1',
        proxyPort: 1,
        targetHost: 'evil\r\nX-Injected: 1',
        targetPort: 80
      }),
    /目标主机无效/
  )
  await assert.rejects(
    () =>
      openProxySocket({
        type: 'http',
        proxyHost: '127.0.0.1',
        proxyPort: 1,
        proxyUsername: 'user\r\nX: 1',
        targetHost: 'example.test',
        targetPort: 80
      }),
    /代理用户名包含非法字符/
  )

  // IPv6 target formatting
  const v6Proxy = await startHttpProxy()
  try {
    const sock = await openProxySocket({
      type: 'http',
      proxyHost: '127.0.0.1',
      proxyPort: v6Proxy.port,
      targetHost: '::1',
      targetPort: 22,
      timeoutMs: 3000
    })
    sock.destroy()
    assert.equal(v6Proxy.requests[0].line, 'CONNECT [::1]:22 HTTP/1.1')
  } finally {
    await closeServer(v6Proxy.server)
  }
})

test('SOCKS5 代理：无认证/用户名密码/域名与 IPv4/IPv6/错误/粘包', async () => {
  // No auth, domain target, sticky early bytes
  const noAuthProxy = await startSocks5Proxy({ early: 'EARLY' })
  try {
    const sock = await openProxySocket({
      type: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: noAuthProxy.port,
      targetHost: 'example.test',
      targetPort: 22,
      timeoutMs: 3000
    })
    assert.equal((await readSocketData(sock, 5)).toString(), 'EARLY')
    sock.write('ping')
    assert.equal((await readSocketData(sock, 4)).toString(), 'ping')
    sock.destroy()
    assert.equal(noAuthProxy.requests.length, 1)
    assert.deepEqual(noAuthProxy.requests[0], {
      cmd: 1,
      atyp: 3,
      host: 'example.test',
      port: 22
    })

    // IPv4 target
    const sock4 = await openProxySocket({
      type: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: noAuthProxy.port,
      targetHost: '10.0.0.5',
      targetPort: 3306,
      timeoutMs: 3000
    })
    sock4.destroy()
    assert.deepEqual(noAuthProxy.requests[1], {
      cmd: 1,
      atyp: 1,
      host: '10.0.0.5',
      port: 3306
    })

    // IPv6 target
    const sock6 = await openProxySocket({
      type: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: noAuthProxy.port,
      targetHost: '::1',
      targetPort: 8080,
      timeoutMs: 3000
    })
    sock6.destroy()
    assert.equal(noAuthProxy.requests[2].atyp, 4)
    assert.equal(noAuthProxy.requests[2].port, 8080)
  } finally {
    await closeServer(noAuthProxy.server)
  }

  // Username/password authentication
  const authProxy = await startSocks5Proxy({
    requireAuth: true,
    username: 'user',
    password: 'pass'
  })
  try {
    const sock = await openProxySocket({
      type: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: authProxy.port,
      proxyUsername: 'user',
      proxyPassword: 'pass',
      targetHost: 'example.test',
      targetPort: 80,
      timeoutMs: 3000
    })
    sock.destroy()
    assert.equal(authProxy.requests.length, 1)

    await assert.rejects(
      () =>
        openProxySocket({
          type: 'socks5',
          proxyHost: '127.0.0.1',
          proxyPort: authProxy.port,
          proxyUsername: 'user',
          proxyPassword: 'bad',
          targetHost: 'example.test',
          targetPort: 80,
          timeoutMs: 3000
        }),
      /代理认证失败/
    )
  } finally {
    await closeServer(authProxy.server)
  }

  // Connection refused reply
  const refuseProxy = await startSocks5Proxy({ replyCode: 0x05 })
  try {
    await assert.rejects(
      () =>
        openProxySocket({
          type: 'socks5',
          proxyHost: '127.0.0.1',
          proxyPort: refuseProxy.port,
          targetHost: 'example.test',
          targetPort: 80,
          timeoutMs: 3000
        }),
      /代理拒绝连接到目标主机/
    )
  } finally {
    await closeServer(refuseProxy.server)
  }

  // CRLF injection in SOCKS5 credentials / target also blocked
  await assert.rejects(
    () =>
      openProxySocket({
        type: 'socks5',
        proxyHost: '127.0.0.1',
        proxyPort: 1,
        proxyUsername: 'u\n',
        targetHost: 'example.test',
        targetPort: 80
      }),
    /代理用户名包含非法字符/
  )
})

/* ------------------------------------------------------------------ */
/* 3. Jump host end-to-end via real ssh2.Server                        */
/* ------------------------------------------------------------------ */

test('SshPool 跳板机双跳端到端 exec、独立 TOFU 指纹与上游断线级联清理', async () => {
  const targetMock = await createMockSshServer({ execPrefix: 'target:' })
  const bastionMock = await createMockSshServer({ allowTcpip: true })
  const fixture = createPoolFixture()
  const bastion = fixture.addSession('bastion', bastionMock.port)
  const target = fixture.addSession(
    'target',
    targetMock.port,
    { jumpSessionId: bastion.id },
    {}
  )
  const requests = autoConfirmHostkeys(fixture.pool)
  try {
    await fixture.pool.connect(target.id)
    assert.equal(fixture.pool.status(target.id), 'connected')
    assert.equal(fixture.pool.status(bastion.id), 'connected')
    assert.ok(requests.some((r) => r.sessionId === bastion.id && !r.viaJump))
    assert.ok(requests.some((r) => r.sessionId === target.id && r.viaJump === 'bastion'))
    assert.deepEqual(fixture.pool.getJumpChainSummary(target.id), ['bastion', 'target'])

    const result = await fixture.pool.exec({ sessionId: target.id, command: 'echo hi' })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, 'target:echo hi')
    assert.deepEqual(bastionMock.execCommands, [])
    assert.deepEqual(targetMock.execCommands, ['echo hi'])

    const states = []
    fixture.pool.on('state', (sessionId, state, message) => {
      states.push({ sessionId, state, message })
    })
    fixture.pool.disconnect(bastion.id)
    await waitFor(() => fixture.pool.status(target.id) === 'disconnected')
    assert.ok(
      states.some(
        (entry) =>
          entry.sessionId === target.id &&
          entry.state === 'disconnected' &&
          entry.message === '上游跳板连接已断开'
      )
    )
    assert.equal(fixture.pool.activeCount(), 0)
  } finally {
    fixture.pool.disconnectAll()
    await closeServer(bastionMock.server)
    await closeServer(targetMock.server)
  }
})

test('跳板机每一跳独立校验主机指纹，目标指纹变化时硬阻断', async () => {
  const targetMock = await createMockSshServer({ execPrefix: 't1:' })
  const bastionMock = await createMockSshServer({ allowTcpip: true })
  const fixture = createPoolFixture()
  const bastion = fixture.addSession('bastion', bastionMock.port)
  const target = fixture.addSession('target', targetMock.port, {
    jumpSessionId: bastion.id
  })
  const requests = autoConfirmHostkeys(fixture.pool)
  await fixture.pool.connect(target.id)
  assert.ok(requests.some((r) => r.sessionId === bastion.id))
  assert.ok(requests.some((r) => r.sessionId === target.id && r.viaJump === 'bastion'))
  fixture.pool.disconnect(target.id)
  await closeServer(targetMock.server)

  const newKey = utils.generateKeyPairSync('ed25519').private
  const replaced = await createMockSshServer({
    port: targetMock.port,
    hostKey: newKey,
    execPrefix: 't2:'
  })
  try {
    await assert.rejects(
      () => fixture.pool.connect(target.id),
      /主机指纹已变化，已阻断连接/
    )
    assert.equal(fixture.pool.status(target.id), 'disconnected')
  } finally {
    fixture.pool.disconnectAll()
    await closeServer(bastionMock.server)
    await closeServer(replaced.server)
  }
})

/* ------------------------------------------------------------------ */
/* 4. Port forwarding (local / remote / dynamic)                       */
/* ------------------------------------------------------------------ */

function createForwardDb(sessionIds = [], rdpIds = []) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL
    );
    CREATE TABLE port_forwards (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL CHECK (type IN ('local', 'remote', 'dynamic')),
      bind_host TEXT NOT NULL DEFAULT '127.0.0.1',
      bind_port INTEGER NOT NULL,
      target_host TEXT NOT NULL DEFAULT '',
      target_port INTEGER NOT NULL DEFAULT 0,
      auto_start INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_port_forwards_session ON port_forwards(session_id);
  `)
  for (const id of sessionIds) {
    db.prepare('INSERT INTO sessions (id, type) VALUES (?, ?)').run(id, 'ssh')
  }
  for (const id of rdpIds) {
    db.prepare('INSERT INTO sessions (id, type) VALUES (?, ?)').run(id, 'rdp')
  }
  return db
}

test('port_forwards 存储校验与级联删除', () => {
  const db = createForwardDb(['s1', 's2'], ['rdp1'])
  try {
    const rule = savePortForward(
      { sessionId: 's1', type: 'dynamic', bindHost: '0.0.0.0', bindPort: 1080 },
      db
    )
    assert.equal(rule.targetHost, '')
    assert.equal(rule.targetPort, 0)
    assert.equal(listPortForwards('s1', db).length, 1)
    assert.throws(
      () =>
        savePortForward(
          { sessionId: 's1', type: 'local', bindPort: 8080, targetHost: '', targetPort: 80 },
          db
        ),
      /目标主机不能为空/
    )
    assert.throws(
      () =>
        savePortForward(
          { sessionId: 's1', type: 'local', bindPort: 0, targetHost: 'a', targetPort: 80 },
          db
        ),
      /监听端口必须在 1-65535 之间/
    )
    assert.throws(
      () => savePortForward({ sessionId: 'missing', type: 'dynamic', bindPort: 1080 }, db),
      /所属会话不存在/
    )
    assert.throws(
      () => savePortForward({ sessionId: 'rdp1', type: 'dynamic', bindPort: 1080 }, db),
      /只有 SSH 会话可以配置端口转发/
    )
    const r2 = savePortForward({ sessionId: 's2', type: 'dynamic', bindPort: 1081 }, db)
    db.prepare('DELETE FROM sessions WHERE id = ?').run('s2')
    assert.equal(listPortForwards('s2', db).length, 0)
    assert.equal(deletePortForward(r2.id, db), false)
  } finally {
    db.close()
  }
})

test('本地转发 -L：流量计数、双向数据与停止后端口释放', async () => {
  const echo = await startEchoServer()
  const sshMock = await createMockSshServer({ allowTcpip: true })
  const fixture = createPoolFixture()
  const session = fixture.addSession('local-session', sshMock.port)
  autoConfirmHostkeys(fixture.pool)
  const db = createForwardDb([session.id])
  const manager = new PortForwardManager({ pool: fixture.pool, db, throttleMs: 10 })
  try {
    await fixture.pool.connect(session.id)
    const bindPort = await getFreePort()
    const rule = await manager.save({
      sessionId: session.id,
      name: 'local db',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort,
      targetHost: '127.0.0.1',
      targetPort: echo.port
    })
    const started = await manager.start(rule.id)
    assert.equal(started.status, 'active')
    assert.equal(await exchangeEcho(bindPort, 'ping-local'), 'ping-local')
    await waitFor(() => {
      const state = manager.getState(rule.id)
      return state.bytesIn > 0 && state.bytesOut > 0
    })
    await waitFor(() => manager.getState(rule.id).activeConnections === 0)
    const stopped = await manager.stop(rule.id)
    assert.equal(stopped.status, 'stopped')
    await assertPortClosed(bindPort)
  } finally {
    manager.stopAll()
    fixture.pool.disconnectAll()
    db.close()
    await closeServer(sshMock.server)
    await echo.close()
  }
})

test('远程转发 -R：统一 tcp connection 路由、数据往返与 unforwardIn', async () => {
  const echo = await startEchoServer()
  const sshMock = await createMockSshServer({
    onRequest: (accept) => accept?.()
  })
  const fixture = createPoolFixture()
  const session = fixture.addSession('remote-session', sshMock.port)
  autoConfirmHostkeys(fixture.pool)
  const db = createForwardDb([session.id])
  const manager = new PortForwardManager({ pool: fixture.pool, db, throttleMs: 10 })
  try {
    await fixture.pool.connect(session.id)
    const bindPort = await getFreePort()
    const rule = await manager.save({
      sessionId: session.id,
      name: 'remote web',
      type: 'remote',
      bindHost: '127.0.0.1',
      bindPort,
      targetHost: '127.0.0.1',
      targetPort: echo.port
    })
    const started = await manager.start(rule.id)
    assert.equal(started.status, 'active')
    await waitFor(() =>
      sshMock.forwardRequests.some(
        (request) =>
          request.name === 'tcpip-forward' && request.info.bindPort === bindPort
      )
    )

    const connection = await waitFor(() => sshMock.connections[0])
    const remoteStream = await new Promise((resolve, reject) => {
      connection.forwardOut(
        '127.0.0.1',
        bindPort,
        '203.0.113.7',
        40000,
        (err, channel) => (err ? reject(err) : resolve(channel))
      )
    })
    remoteStream.write('ping-remote')
    const echoed = await readSocketData(remoteStream, 'ping-remote'.length)
    assert.equal(echoed.toString(), 'ping-remote')
    remoteStream.end()

    await waitFor(() => {
      const state = manager.getState(rule.id)
      return state.bytesIn > 0 && state.bytesOut > 0
    })

    const stopped = await manager.stop(rule.id)
    assert.equal(stopped.status, 'stopped')
    await waitFor(() =>
      sshMock.forwardRequests.some((request) => request.name === 'cancel-tcpip-forward')
    )
  } finally {
    manager.stopAll()
    fixture.pool.disconnectAll()
    db.close()
    await closeServer(sshMock.server)
    await echo.close()
  }
})

async function socks5Negotiate(port, target, targetPort, atyp = 'domain') {
  const socket = net.createConnection({ host: '127.0.0.1', port })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.write(Buffer.from([0x05, 0x01, 0x00]))
  const greeting = await readSocketData(socket, 2)
  assert.deepEqual([...greeting], [0x05, 0x00])
  let address
  if (atyp === 'domain') {
    const domain = Buffer.from(target, 'utf8')
    address = Buffer.concat([Buffer.from([0x03, domain.length]), domain])
  } else {
    address = Buffer.from([0x01, ...target.split('.').map(Number)])
  }
  const portBytes = Buffer.alloc(2)
  portBytes.writeUInt16BE(targetPort, 0)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]))
  const reply = await readSocketData(socket, 10)
  assert.equal(reply[0], 5)
  assert.equal(reply[1], 0)
  return socket
}

test('动态转发 -D：SOCKS5 CONNECT（域名/IPv4）、拒绝 UDP 与断线自动停止', async () => {
  const echo = await startEchoServer()
  const sshMock = await createMockSshServer({
    onTcpip: (accept) => {
      const stream = accept()
      const socket = net.createConnection({ host: '127.0.0.1', port: echo.port })
      socket.on('error', () => {
        try {
          stream.close()
        } catch {}
      })
      stream.on('error', () => socket.destroy())
      socket.on('connect', () => {
        stream.pipe(socket)
        socket.pipe(stream)
      })
    }
  })
  const fixture = createPoolFixture()
  const session = fixture.addSession('dynamic-session', sshMock.port)
  autoConfirmHostkeys(fixture.pool)
  const db = createForwardDb([session.id])
  const manager = new PortForwardManager({
    pool: fixture.pool,
    db,
    throttleMs: 10,
    handshakeTimeoutMs: 400
  })
  try {
    await fixture.pool.connect(session.id)
    const bindPort = await getFreePort()
    const rule = await manager.save({
      sessionId: session.id,
      name: 'socks',
      type: 'dynamic',
      bindHost: '127.0.0.1',
      bindPort
    })
    const started = await manager.start(rule.id)
    assert.equal(started.status, 'active')

    const domainSock = await socks5Negotiate(bindPort, 'echo.internal', 3306, 'domain')
    domainSock.write('ping-domain')
    assert.equal((await readSocketData(domainSock, 11)).toString(), 'ping-domain')
    domainSock.end()

    const v4Sock = await socks5Negotiate(bindPort, '127.0.0.1', 4123, 'ipv4')
    v4Sock.write('ping-v4')
    assert.equal((await readSocketData(v4Sock, 7)).toString(), 'ping-v4')
    v4Sock.end()

    await waitFor(() => {
      const state = manager.getState(rule.id)
      return state.bytesIn > 0 && state.bytesOut > 0
    })
    assert.ok(
      sshMock.tcpipRequests.some(
        (info) => info.destIP === 'echo.internal' && info.destPort === 3306
      )
    )
    assert.ok(
      sshMock.tcpipRequests.some(
        (info) => info.destIP === '127.0.0.1' && info.destPort === 4123
      )
    )

    // UDP ASSOCIATE must be rejected with 0x07
    const udpSocket = net.createConnection({ host: '127.0.0.1', port: bindPort })
    await new Promise((resolve, reject) => {
      udpSocket.once('connect', resolve)
      udpSocket.once('error', reject)
    })
    udpSocket.write(Buffer.from([0x05, 0x01, 0x00]))
    assert.deepEqual([...(await readSocketData(udpSocket, 2))], [0x05, 0x00])
    udpSocket.write(Buffer.from([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
    const udpReply = await readSocketData(udpSocket, 10)
    assert.equal(udpReply[1], 0x07)
    udpSocket.destroy()

    // Disconnecting the owning session auto-stops the forwarding listener
    fixture.pool.disconnect(session.id)
    await waitFor(() => manager.getState(rule.id).status === 'stopped')
    await assertPortClosed(bindPort)
  } finally {
    manager.stopAll()
    fixture.pool.disconnectAll()
    db.close()
    await closeServer(sshMock.server)
    await echo.close()
  }
})

test('autoStart：会话连接后自动拉起规则，单条失败不影响会话与其他规则', async () => {
  const echo = await startEchoServer()
  const sshMock = await createMockSshServer({ allowTcpip: true })
  const fixture = createPoolFixture()
  const session = fixture.addSession('auto-session', sshMock.port)
  autoConfirmHostkeys(fixture.pool)
  const db = createForwardDb([session.id])
  const manager = new PortForwardManager({ pool: fixture.pool, db, throttleMs: 10 })
  const occupied = net.createServer()
  const occupiedPort = await listen(occupied)
  const okPort = await getFreePort()
  try {
    const failing = await manager.save({
      sessionId: session.id,
      name: 'conflict',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: occupiedPort,
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      autoStart: true
    })
    const good = await manager.save({
      sessionId: session.id,
      name: 'auto-ok',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: okPort,
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      autoStart: true
    })
    await fixture.pool.connect(session.id)
    await waitFor(() => manager.getState(failing.id).status === 'error')
    await waitFor(() => manager.getState(good.id).status === 'active')
    assert.equal(fixture.pool.status(session.id), 'connected')
    assert.ok(manager.getState(failing.id).error)
    assert.equal(await exchangeEcho(okPort, 'auto-start'), 'auto-start')
    await manager.stop(good.id)
  } finally {
    manager.stopAll()
    fixture.pool.disconnectAll()
    db.close()
    await closeServer(occupied)
    await closeServer(sshMock.server)
    await echo.close()
  }
})

/* ------------------------------------------------------------------ */
/* 5. Session export / import & ~/.ssh/config parser                   */
/* ------------------------------------------------------------------ */

function createTransferStore(initialSessions = []) {
  const sessions = new Map(initialSessions.map((session) => [session.id, { ...session }]))
  const secrets = new Map()
  for (const session of initialSessions) {
    secrets.set(session.id, {
      password: session.hasSecret ? 'SECRET-MARKER' : null,
      proxy: session.hasProxySecret ? 'PROXY-MARKER' : null
    })
  }
  const forwards = []
  const recordedInputs = []
  let seq = 0
  const deps = {
    listSessions: () => [...sessions.values()].map((session) => ({ ...session })),
    saveSession: async (input) => {
      recordedInputs.push({ ...input })
      const existing = input.id ? sessions.get(input.id) : null
      const id = existing ? existing.id : `new-${++seq}`
      const previous = existing ? secrets.get(existing.id) : null
      let passwordMarker = previous?.password ?? null
      let proxyMarker = previous?.proxy ?? null
      if (input.type === 'rdp' || input.authType === 'key') passwordMarker = null
      if (input.clearProxySecret === true) proxyMarker = null
      if (input.proxyType === 'none') proxyMarker = null
      secrets.set(id, { password: passwordMarker, proxy: proxyMarker })
      const now = new Date().toISOString()
      const record = {
        id,
        name: input.name,
        type: input.type,
        host: input.host,
        port: input.port,
        username: input.username,
        authType: input.authType,
        keyPath: input.keyPath ?? null,
        hasSecret: Boolean(passwordMarker),
        jumpSessionId: input.jumpSessionId ?? null,
        proxyType: input.proxyType ?? 'none',
        proxyHost: input.proxyHost ?? '',
        proxyPort: input.proxyPort ?? 0,
        proxyUsername: input.proxyUsername ?? '',
        hasProxySecret: Boolean(proxyMarker),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      }
      sessions.set(id, record)
      return { ...record }
    },
    savePortForward: (input) => {
      const now = new Date().toISOString()
      const record = {
        id: `pf-${++seq}`,
        sessionId: input.sessionId,
        name: input.name ?? '',
        type: input.type,
        bindHost: input.bindHost ?? '127.0.0.1',
        bindPort: input.bindPort,
        targetHost: input.targetHost ?? '',
        targetPort: input.targetPort ?? 0,
        autoStart: Boolean(input.autoStart),
        createdAt: now,
        updatedAt: now
      }
      forwards.push(record)
      return record
    }
  }
  return {
    deps,
    getSessions: () => [...sessions.values()].map((session) => ({ ...session })),
    getSecrets: () => secrets,
    getForwards: () => forwards,
    recordedInputs
  }
}

test('JSON 脱敏导出与导入：白名单、跳板映射、环路拦截与三种冲突策略', async () => {
  const bastion = makeSessionRecord('s-bastion', 'bastion', '127.0.0.1', 22, {
    hasSecret: true,
    hasProxySecret: true,
    proxyType: 'socks5',
    proxyHost: '127.0.0.1',
    proxyPort: 1080,
    proxyUsername: 'pu'
  })
  const app = makeSessionRecord('s-app', 'app', '10.0.0.5', 22, {
    jumpSessionId: 's-bastion'
  })
  // Inject extra fields that must never leak through the whitelist.
  bastion.password = 'LEAK_PASSWORD'
  bastion.secret = 'LEAK_SECRET'
  bastion.proxySecretCiphertext = 'LEAK_CIPHER'
  bastion.privateKeyContent = 'LEAK_KEY'
  const forwards = [
    {
      id: 'pf1',
      sessionId: 's-app',
      name: 'db',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: 13306,
      targetHost: '10.0.0.5',
      targetPort: 3306,
      autoStart: true,
      createdAt: '',
      updatedAt: ''
    }
  ]
  const { payload } = buildSessionExportPayload({
    sessions: [bastion, app],
    portForwards: forwards,
    appVersion: '0.1.0'
  })
  const json = JSON.stringify(payload)
  assert.ok(!json.includes('LEAK'))
  assert.ok(!json.includes('ciphertext'))
  assert.ok(!/"(?:password|proxyPassword|secret|ciphertext|proxySecretCiphertext)"\s*:/.test(json))
  const allowedKeys = new Set([
    'exportKey',
    'name',
    'type',
    'host',
    'port',
    'username',
    'authType',
    'keyPath',
    'jumpExportKey',
    'proxyType',
    'proxyHost',
    'proxyPort',
    'proxyUsername',
    'portForwards'
  ])
  for (const exported of payload.sessions) {
    for (const key of Object.keys(exported)) assert.ok(allowedKeys.has(key), `unexpected field ${key}`)
  }
  const bastionExport = payload.sessions.find((session) => session.name === 'bastion')
  const appExport = payload.sessions.find((session) => session.name === 'app')
  assert.ok(bastionExport && appExport)
  assert.equal(appExport.jumpExportKey, bastionExport.exportKey)
  assert.equal(appExport.portForwards.length, 1)
  assert.equal(appExport.portForwards[0].bindPort, 13306)
  assert.equal(appExport.portForwards[0].autoStart, true)

  const preview = parseSessionImportJson(json, { filePath: 'test.json' })
  assert.equal(preview.source, 'json')
  assert.equal(preview.candidates.length, 2)
  const parsedBastion = preview.candidates.find((c) => c.name === 'bastion')
  const parsedApp = preview.candidates.find((c) => c.name === 'app')
  assert.ok(parsedBastion && parsedApp)
  assert.equal(parsedApp.jumpExportKey, parsedBastion.exportKey)

  // cycle in JSON is rejected
  const cyclePayload = {
    schemaVersion: 1,
    exportedAt: '',
    appVersion: 'test',
    sessions: [
      { ...payload.sessions[0], exportKey: 'A', jumpExportKey: 'B' },
      { ...payload.sessions[1], exportKey: 'B', jumpExportKey: 'A' }
    ]
  }
  assert.throws(
    () => parseSessionImportJson(JSON.stringify(cyclePayload)),
    /循环引用/
  )

  // size limit
  const huge = 'x'.repeat(5 * 1024 * 1024 + 10)
  assert.throws(() => parseSessionImportJson(huge), /导入文件过大/)

  // invalid entries are skipped with warnings, not aborting the batch
  const mixed = {
    schemaVersion: 1,
    exportedAt: '',
    appVersion: 'test',
    sessions: [
      { exportKey: 'ok', name: 'ok', type: 'ssh', host: '1.2.3.4', port: 22, username: 'u', authType: 'password', keyPath: null },
      { exportKey: 'bad', name: '', type: 'ssh', host: '1.2.3.4', port: 22, username: 'u', authType: 'password', keyPath: null },
      { exportKey: 'bad-port', name: 'bad-port', type: 'ssh', host: '1.2.3.4', port: 99999, username: 'u', authType: 'password', keyPath: null }
    ]
  }
  const mixedPreview = parseSessionImportJson(JSON.stringify(mixed))
  assert.equal(mixedPreview.candidates.length, 1)
  assert.equal(mixedPreview.candidates[0].name, 'ok')
  assert.equal(mixedPreview.warnings.length, 2)

  const existing = makeSessionRecord('existing-bastion', 'bastion', '127.0.0.1', 22, {
    proxyType: 'socks5',
    proxyHost: '127.0.0.1',
    proxyPort: 1080,
    proxyUsername: 'pu',
    hasSecret: true,
    hasProxySecret: true
  })
  const matched = parseSessionImportJson(json, { existingSessions: [existing] })
  const selectedKeys = preview.candidates.map((c) => c.exportKey)

  // skip: conflicts are skipped, downstream jump reuses existing id
  let store = createTransferStore([existing])
  let result = await commitSessionImport(
    { candidates: matched.candidates, selectedKeys, conflictMode: 'skip' },
    store.deps
  )
  assert.equal(result.skipped, 1)
  assert.equal(result.created, 1)
  assert.equal(result.portForwardsCreated, 1)
  const createdApp = store.getSessions().find((session) => session.name === 'app')
  assert.equal(createdApp.jumpSessionId, 'existing-bastion')
  assert.equal(store.getSecrets().get('existing-bastion').password, 'SECRET-MARKER')

  // duplicate: creates suffixed copy and remaps downstream jump + forward rules
  store = createTransferStore([existing])
  result = await commitSessionImport(
    {
      candidates: [...matched.candidates].reverse(),
      selectedKeys,
      conflictMode: 'duplicate'
    },
    store.deps
  )
  assert.equal(result.created, 2)
  const names = store.getSessions().map((session) => session.name)
  assert.ok(names.includes('bastion (2)'))
  const dupApp = store.getSessions().find((session) => session.name === 'app')
  const dupBastion = store.getSessions().find((session) => session.name === 'bastion (2)')
  assert.equal(dupApp.jumpSessionId, dupBastion.id)
  assert.equal(store.getForwards().length, 1)
  assert.equal(store.getForwards()[0].sessionId, dupApp.id)

  // overwrite: updates existing fields, keeps password/proxy ciphertext
  store = createTransferStore([existing])
  result = await commitSessionImport(
    { candidates: matched.candidates, selectedKeys, conflictMode: 'overwrite' },
    store.deps
  )
  assert.equal(result.updated, 1)
  assert.equal(result.created, 1)
  const updatedBastion = store.getSessions().find((session) => session.id === 'existing-bastion')
  assert.equal(updatedBastion.proxyType, 'socks5')
  assert.equal(updatedBastion.proxyHost, '127.0.0.1')
  assert.equal(updatedBastion.proxyPort, 1080)
  assert.equal(updatedBastion.hasSecret, true)
  assert.equal(updatedBastion.hasProxySecret, true)
  assert.equal(store.getSecrets().get('existing-bastion').password, 'SECRET-MARKER')
  assert.equal(store.getSecrets().get('existing-bastion').proxy, 'PROXY-MARKER')
  const overwriteInput = store.recordedInputs.find((input) => input.id === 'existing-bastion')
  assert.equal(overwriteInput.password, null)
  assert.equal(overwriteInput.proxyPassword, undefined)
  assert.equal(overwriteInput.clearProxySecret, undefined)
})

test('~/.ssh/config 解析：Host * 继承、多别名、ProxyJump、转发、通配符跳过与危险指令忽略', () => {
  const homeDir = path.join(os.tmpdir(), 'rt-home')
  const markerPath = path.join(os.tmpdir(), `rt-proxycmd-${Date.now()}.txt`)
  const configText = [
    '# global defaults',
    'Host *',
    '  User admin',
    '  Port 2200',
    '  IdentityFile ~/.ssh/default_key',
    `  ProxyCommand touch ${markerPath.replace(/\\/g, '/')}`,
    '',
    'Host web1 web2',
    '  HostName 10.0.0.1',
    '  ProxyJump bastion',
    '  LocalForward 13306 10.0.0.5:3306',
    '  RemoteForward 9000 127.0.0.1:9001',
    '  DynamicForward 1080',
    '',
    'Host bastion',
    '  HostName 203.0.113.10',
    '  Port 2222',
    '  User ops',
    '',
    'Host *.example.com',
    '  User wildcard',
    '',
    'Host multi',
    '  HostName 10.0.0.9',
    '  ProxyJump user@jump1:2222,jump2',
    '',
    'Match exec "echo nope"',
    '  HostName ignored.example'
  ].join('\n')

  const preview = parseSshConfigText(configText, {
    filePath: '/home/user/.ssh/config',
    homeDir,
    defaultUser: 'fallback',
    existingSessions: [makeSessionRecord('existing-web', 'web1', '10.0.0.1', 2200)]
  })
  assert.equal(preview.source, 'ssh-config')
  assert.ok(!fs.existsSync(markerPath), 'ProxyCommand 不应被执行')
  assert.ok(!preview.candidates.some((c) => c.name === '*.example.com'))
  assert.ok(!preview.candidates.some((c) => c.host === 'ignored.example'))
  assert.ok(preview.warnings.some((w) => w.includes('ProxyCommand')))
  assert.ok(preview.warnings.some((w) => w.includes('通配符')))
  assert.ok(preview.warnings.some((w) => w.includes('Match')))

  const web1 = preview.candidates.find((c) => c.name === 'web1')
  const web2 = preview.candidates.find((c) => c.name === 'web2')
  const bastion = preview.candidates.find((c) => c.name === 'bastion')
  assert.ok(web1 && web2 && bastion)
  assert.equal(web1.host, '10.0.0.1')
  assert.equal(web1.port, 2200)
  assert.equal(web1.username, 'admin')
  assert.equal(web1.authType, 'key')
  assert.equal(web1.keyPath, path.join(homeDir, '.ssh', 'default_key'))
  assert.equal(web1.jumpExportKey, bastion.exportKey)
  assert.equal(web1.conflictWithSessionId, 'existing-web')
  assert.equal(web2.host, '10.0.0.1')
  assert.equal(web2.jumpExportKey, bastion.exportKey)

  const local = web1.portForwards.find((f) => f.type === 'local')
  const remote = web1.portForwards.find((f) => f.type === 'remote')
  const dynamic = web1.portForwards.find((f) => f.type === 'dynamic')
  assert.deepEqual(local, {
    name: '',
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: 13306,
    targetHost: '10.0.0.5',
    targetPort: 3306,
    autoStart: false
  })
  assert.deepEqual(remote, {
    name: '',
    type: 'remote',
    bindHost: '127.0.0.1',
    bindPort: 9000,
    targetHost: '127.0.0.1',
    targetPort: 9001,
    autoStart: false
  })
  assert.deepEqual(dynamic, {
    name: '',
    type: 'dynamic',
    bindHost: '127.0.0.1',
    bindPort: 1080,
    targetHost: '',
    targetPort: 0,
    autoStart: false
  })

  const multi = preview.candidates.find((c) => c.name === 'multi')
  const jump2 = preview.candidates.find((c) => c.name === 'jump2')
  const jump1 = preview.candidates.find((c) => c.name === 'jump1')
  assert.ok(multi && jump2 && jump1)
  assert.equal(multi.jumpExportKey, jump2.exportKey)
  assert.equal(jump2.jumpExportKey, jump1.exportKey)
  assert.equal(jump1.host, 'jump1')
  assert.equal(jump1.port, 2222)
  assert.equal(jump1.username, 'user')
  assert.equal(jump2.host, 'jump2')
  assert.equal(jump2.port, 22)
  assert.equal(jump2.username, 'fallback')
})

test('SshPool 通过 HTTP CONNECT / SOCKS5 代理直连真实 SSH 服务器', async () => {
  const targetMock = await createMockSshServer({ execPrefix: 'proxied:' })
  const httpProxy = await startHttpProxy({
    auth: { username: 'pu', password: 'pp' },
    tunnelPort: targetMock.port
  })
  const fixture = createPoolFixture()
  const httpSession = fixture.addSession(
    'http-proxy-session',
    targetMock.port,
    {
      proxyType: 'http',
      proxyHost: '127.0.0.1',
      proxyPort: httpProxy.port,
      proxyUsername: 'pu',
      hasProxySecret: true
    },
    { proxyPassword: 'pp' }
  )
  autoConfirmHostkeys(fixture.pool)
  try {
    await fixture.pool.connect(httpSession.id)
    const result = await fixture.pool.exec({ sessionId: httpSession.id, command: 'echo via-http' })
    assert.equal(result.stdout, 'proxied:echo via-http')
  } finally {
    fixture.pool.disconnectAll()
    await closeServer(httpProxy.server)
  }

  const socksProxy = await startSocks5Proxy({
    requireAuth: true,
    username: 'su',
    password: 'sp',
    tunnelPort: targetMock.port
  })
  const fixture2 = createPoolFixture()
  const socksSession = fixture2.addSession(
    'socks-proxy-session',
    targetMock.port,
    {
      proxyType: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: socksProxy.port,
      proxyUsername: 'su',
      hasProxySecret: true
    },
    { proxyPassword: 'sp' }
  )
  autoConfirmHostkeys(fixture2.pool)
  try {
    await fixture2.pool.connect(socksSession.id)
    const result = await fixture2.pool.exec({ sessionId: socksSession.id, command: 'echo via-socks' })
    assert.equal(result.stdout, 'proxied:echo via-socks')
  } finally {
    fixture2.pool.disconnectAll()
    await closeServer(socksProxy.server)
    await closeServer(targetMock.server)
  }
})

test('PortForwardManager 并发上限（Local）与远程转发 start/stop 竞态回滚', async () => {
  const db = createForwardDb(['sess-race'])

  const unforwardCalls = []
  let resolveForwardIn = null
  const fakeClient = {
    forwardOut(_srcIp, _srcPort, _dstHost, _dstPort, cb) {
      // Hold stream open until destroyed.
      const stream = new (class extends net.Socket {})()
      cb(null, stream)
    },
    forwardIn(_host, _port, cb) {
      resolveForwardIn = () => cb(null)
    },
    unforwardIn(host, port, cb) {
      unforwardCalls.push(`${host}:${port}`)
      if (cb) cb(null)
    },
    on() {},
    removeListener() {}
  }

  const fakePool = new (class extends (await import('node:events')).EventEmitter {
    status() {
      return 'connected'
    }
    connectionId() {
      return 1
    }
    getConnectedClient() {
      return fakeClient
    }
  })()

  const manager = new PortForwardManager({
    pool: fakePool,
    db,
    maxConnectionsPerRule: 1,
    throttleMs: 0
  })

  try {
    // 1. Remote forward start() raced with stop() rolls back remote bind without hanging.
    const remoteRule = savePortForward(
      {
        sessionId: 'sess-race',
        name: 'race-remote',
        type: 'remote',
        bindHost: '127.0.0.1',
        bindPort: 19001,
        targetHost: '127.0.0.1',
        targetPort: 8001
      },
      db
    )
    const startPromise = manager.start(remoteRule.id)
    await waitFor(() => Boolean(resolveForwardIn))
    await manager.stop(remoteRule.id)
    resolveForwardIn()
    const finalState = await startPromise
    assert.equal(finalState.status, 'stopped')
    assert.ok(unforwardCalls.includes('127.0.0.1:19001'))

    // 2. Local forward enforces maxConnectionsPerRule = 1.
    const freePort = await getFreePort()
    const localRule = savePortForward(
      {
        sessionId: 'sess-race',
        name: 'limit-local',
        type: 'local',
        bindHost: '127.0.0.1',
        bindPort: freePort,
        targetHost: '127.0.0.1',
        targetPort: 9999
      },
      db
    )
    await manager.start(localRule.id)
    const first = net.createConnection({ host: '127.0.0.1', port: freePort })
    const firstConnected = Promise.withResolvers()
    first.once('connect', () => firstConnected.resolve())
    await firstConnected.promise
    await waitFor(() => manager.getState(localRule.id).activeConnections === 1)

    const secondDone = Promise.withResolvers()
    const second = net.createConnection({ host: '127.0.0.1', port: freePort })
    second.once('close', () => secondDone.resolve(true))
    second.once('error', () => secondDone.resolve(true))
    const secondClosed = await secondDone.promise
    assert.equal(secondClosed, true)
    assert.equal(manager.getState(localRule.id).activeConnections, 1)
    first.destroy()
    await manager.stop(localRule.id)
  } finally {
    manager.dispose()
    db.close()
  }
})

test('会话导入冲突预览与提交口径一致，且多跳共享跳板不静默覆写', async () => {
  const existing = [
    {
      id: 'existing-1',
      name: 'prod-a',
      type: 'ssh',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
      authType: 'password',
      keyPath: null,
      hasSecret: true,
      jumpSessionId: null,
      proxyType: 'none',
      proxyHost: '',
      proxyPort: 0,
      proxyUsername: '',
      hasProxySecret: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  ]

  const preview = parseSshConfigText(
    `
Host prod-alias
  HostName 10.0.0.10
  User root

Host jumpA
  HostName 10.0.0.1
  User ops

Host jumpC
  HostName 10.0.0.3
  User ops

Host jumpB
  HostName 10.0.0.2
  User ops

Host app1
  HostName 10.0.1.1
  ProxyJump jumpA,jumpB

Host app2
  HostName 10.0.1.2
  ProxyJump jumpC,jumpB
`,
    { existingSessions: existing, defaultUser: 'ops' }
  )

  const alias = preview.candidates.find((c) => c.name === 'prod-alias')
  assert.ok(alias)
  // Different name with same host:port:username must NOT be marked conflicting, matching commitSessionImport.
  assert.equal(alias.conflictWithSessionId, null)

  const jumpA = preview.candidates.find((c) => c.name === 'jumpA')
  const jumpB = preview.candidates.find((c) => c.name === 'jumpB')
  assert.ok(jumpA && jumpB)
  // First ProxyJump wiring (jumpA -> jumpB) is preserved; second conflicting chain emits warning.
  assert.equal(jumpB.jumpExportKey, jumpA.exportKey)
  assert.ok(preview.warnings.some((w) => w.includes('冲突的上级跳板声明')))
})

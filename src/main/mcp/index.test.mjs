import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import {
  isSessionMcpAuthorized,
  listMcpGrants,
  revokeAllMcpGrants,
  setMcpGrant
} from './grants.ts'
import {
  ensureMcpToken,
  generateMcpToken,
  hasMcpToken,
  regenerateMcpToken,
  verifyBearerToken
} from './token.ts'
import { MCP_MAX_OUTPUT_BYTES } from './tools.ts'
import { createMcpController } from './index.ts'

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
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

function httpRequest(port, options = {}) {
  const method = options.method ?? 'POST'
  const path = options.path ?? '/mcp'
  const headers = { ...(options.headers ?? {}) }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = text ? JSON.parse(text) : null
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      }
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function postMcp(port, token, payload, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {})
  }
  if (
    token !== null &&
    headers.Authorization === undefined &&
    headers.authorization === undefined
  ) {
    headers.Authorization = `Bearer ${token}`
  }
  const body =
    typeof options.body === 'string'
      ? options.body
      : payload === undefined
        ? undefined
        : JSON.stringify(payload)
  return httpRequest(port, {
    method: options.method ?? 'POST',
    path: options.path ?? '/mcp',
    headers,
    body
  })
}

function rpcResult(response) {
  assert.equal(response.status, 200, `expected HTTP 200, got ${response.status}: ${response.text}`)
  assert.ok(response.json, `expected JSON body: ${response.text}`)
  return response.json
}

function toolText(response) {
  const msg = rpcResult(response)
  assert.ok(msg.result, `expected result, got ${response.text}`)
  return msg.result.content?.[0]?.text ?? ''
}

const mockTokenCrypto = {
  encrypt(plain) {
    return Buffer.from(`enc:${plain}`, 'utf8')
  },
  decrypt(ciphertext) {
    const text = Buffer.from(ciphertext).toString('utf8')
    if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
    return text.slice(4)
  }
}

function createTestDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT,
      host TEXT,
      port INTEGER,
      username TEXT
    );
    CREATE TABLE mcp_session_grants (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE ai_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      command TEXT NOT NULL DEFAULT '',
      risk_level TEXT NOT NULL DEFAULT 'low',
      approval TEXT NOT NULL DEFAULT '',
      result_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `)
  return db
}

function addSession(db, id, type = 'ssh') {
  db.prepare('INSERT INTO sessions (id, type, name, host, port, username) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    type,
    id,
    '10.0.0.5',
    22,
    'deploy'
  )
}

function makeSessionRecord(id, overrides = {}) {
  return {
    id,
    name: id === 's1' ? 'app-01' : id,
    type: 'ssh',
    host: '10.0.0.5',
    port: 22,
    username: 'deploy',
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
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function makeNetworkContext(sessionId, overrides = {}) {
  return {
    sessionId,
    sessionName: sessionId === 's1' ? 'app-01' : sessionId,
    host: '10.0.0.5',
    port: 22,
    username: 'deploy',
    jumpChain: sessionId === 's1' ? ['bastion', 'app-01'] : [sessionId],
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 0,
    portForwards: [],
    ...overrides
  }
}

function createFakePool(options = {}) {
  const connected = new Set(options.connected ?? ['s1'])
  const execCalls = []
  return {
    connected,
    execCalls,
    connectionId(sessionId) {
      return connected.has(sessionId) ? 1 : null
    },
    async execIfConnected(input) {
      execCalls.push(input)
      if (options.execDelayMs) await delay(options.execDelayMs)
      if (!connected.has(input.sessionId)) return null
      if (options.onExec) return options.onExec(input)
      return {
        connectionId: 1,
        result: {
          exitCode: 0,
          stdout: options.stdout ?? 'Linux test 6.0\ntoken=SUPERSECRETVALUE\n',
          stderr: '',
          truncated: false,
          timedOut: false,
          cancelled: false,
          signal: null
        }
      }
    },
    cancelExec() {
      return true
    }
  }
}

async function setupMcpEnv(options = {}) {
  const port = await getFreePort()
  const db = createTestDb()
  const sessionIds = ['s1', 's2', 's-off', 's-exp', 's-rdp']
  for (const id of sessionIds) addSession(db, id, id === 's-rdp' ? 'rdp' : 'ssh')
  if (options.grants !== false) {
    setMcpGrant({ sessionId: 's1', enabled: true }, db)
    setMcpGrant({ sessionId: 's-off', enabled: true }, db)
    setMcpGrant({ sessionId: 's-exp', enabled: true, ttlMinutes: 1 }, db, Date.now() - 120_000)
  }

  const settings = {
    language: 'zh',
    closeAction: 'ask',
    autoCheckUpdates: false,
    autoDownloadUpdates: false,
    ignoredUpdateVersion: null,
    terminalLogEnabled: false,
    terminalLogDir: '',
    terminalLogStripAnsi: true,
    aiSaveHistory: false,
    mcpEnabled: false,
    mcpPort: port
  }
  const updateSettings = (patch) => {
    Object.assign(settings, patch)
    return settings
  }

  const sessions = [
    makeSessionRecord('s1', {
      jumpSessionId: 'bastion',
      password: 'LEAK_PASSWORD',
      proxyPassword: 'LEAK_PROXY_PASSWORD'
    }),
    makeSessionRecord('s2'),
    makeSessionRecord('s-off'),
    makeSessionRecord('s-exp'),
    makeSessionRecord('s-rdp', { type: 'rdp', port: 3389 })
  ]

  const contexts = new Map([
    [
      's1',
      makeNetworkContext('s1', {
        jumpChain: ['bastion', 'app-01'],
        portForwards: [
          {
            name: 'web',
            type: 'local',
            bindHost: '127.0.0.1',
            bindPort: 8080,
            targetHost: '127.0.0.1',
            targetPort: 80,
            status: 'active',
            activeConnections: 2,
            bytesIn: 2048,
            bytesOut: 1024
          },
          {
            name: '',
            type: 'dynamic',
            bindHost: '127.0.0.1',
            bindPort: 1080,
            targetHost: '',
            targetPort: 0,
            status: 'stopped',
            activeConnections: 0,
            bytesIn: 0,
            bytesOut: 0
          }
        ]
      })
    ],
    ['s-off', makeNetworkContext('s-off')]
  ])

  const pool = createFakePool({ connected: ['s1'], ...(options.poolOptions ?? {}) })
  const sftpFiles = new Map([
    ['/var/log/app.log', 'hello log\npassword=FILE_SECRET_VALUE\n'],
    ['/big.log', 'A'.repeat(30_000)]
  ])
  const sftpDirs = new Map([
    ['/var/log', [{ filename: 'app.log', isDirectory: false, isSymlink: false, size: 123 }]],
    [
      '/bigdir',
      Array.from({ length: 250 }, (_, i) => ({
        filename: `file-${i}.log`,
        isDirectory: false,
        isSymlink: false,
        size: i
      }))
    ]
  ])
  const sftpCalls = { read: [], list: [] }
  const terminalOutputs = new Map([
    ['s1', 'boot ok\nERROR token=TERMSECRET\nwarn line']
  ])
  const monitorCalls = []
  const monitorSnapshot = {
    sessionId: 's1',
    status: 'idle',
    intervalMs: 2000,
    osName: null,
    deltaReady: false,
    latest: null,
    history: [],
    lastSampledAt: null,
    staleSince: null,
    error: null
  }

  const toolDeps = {
    pool,
    getDb: () => db,
    listSessions: () => sessions,
    getNetworkContext: (sessionId) => contexts.get(sessionId) ?? null,
    readTerminalOutput: (sessionId) => terminalOutputs.get(sessionId) ?? '',
    sftp: {
      async readFile(sessionId, path, maxBytes, encoding) {
        sftpCalls.read.push({ sessionId, path, maxBytes, encoding })
        if (!sftpFiles.has(path)) throw new Error('文件不存在')
        const content = sftpFiles.get(path)
        if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error('文件超过上限')
        return { content, encoding: encoding ?? 'utf8' }
      },
      async listDir(sessionId, path) {
        sftpCalls.list.push({ sessionId, path })
        if (!sftpDirs.has(path)) throw new Error('目录不存在')
        return sftpDirs.get(path)
      }
    },
    getMonitorSnapshot: async (sessionId, refresh) => {
      monitorCalls.push({ sessionId, refresh })
      return { ...monitorSnapshot, sessionId }
    }
  }

  const controller = createMcpController({
    getSettings: () => settings,
    updateSettings,
    toolDeps,
    serverInfo: { name: 'remote-terminal', version: '0.1.0' },
    tokenDb: db,
    grantsDb: db,
    tokenCrypto: mockTokenCrypto
  })
  const startStatus = options.start === false
    ? controller.getStatus()
    : await controller.setConfig({ enabled: true, port })
  const tokenInfo = options.start === false ? null : await controller.getToken()
  return {
    port,
    db,
    settings,
    sessions,
    contexts,
    pool,
    sftpFiles,
    sftpDirs,
    sftpCalls,
    terminalOutputs,
    monitorCalls,
    controller,
    startStatus,
    token: tokenInfo?.token ?? '',
    endpoint: tokenInfo?.endpoint ?? ''
  }
}

async function teardown(env) {
  try {
    await env.controller.stop()
  } finally {
    env.db.close()
  }
}

function auditRows(db) {
  return db
    .prepare(
      `SELECT run_id, session_id, tool_name, command, risk_level, approval, result_summary
       FROM ai_audit_log ORDER BY id ASC`
    )
    .all()
}

/* ------------------------------------------------------------------ */
/* 1. Grants & token storage                                           */
/* ------------------------------------------------------------------ */

test('MCP 授权存储：SSH 校验、有效期/过期、撤销与级联删除', () => {
  const db = createTestDb()
  try {
    addSession(db, 's1', 'ssh')
    addSession(db, 'rdp1', 'rdp')
    assert.throws(() => setMcpGrant({ sessionId: 'nope', enabled: true }, db), /会话不存在/)
    assert.throws(() => setMcpGrant({ sessionId: 'rdp1', enabled: true }, db), /只有 SSH 会话/)
    assert.throws(
      () => setMcpGrant({ sessionId: 's1', enabled: true, ttlMinutes: 0 }, db),
      /有效期必须在 1-525600 分钟之间/
    )
    assert.throws(
      () => setMcpGrant({ sessionId: 's1', enabled: true, ttlMinutes: 525601 }, db),
      /有效期必须在 1-525600 分钟之间/
    )
    assert.throws(
      () => setMcpGrant({ sessionId: 's1', enabled: true, ttlMinutes: 1.5 }, db),
      /有效期必须在 1-525600 分钟之间/
    )

    const now = 1_700_000_000_000
    const timed = setMcpGrant({ sessionId: 's1', enabled: true, ttlMinutes: 30 }, db, now)
    assert.ok(timed)
    assert.equal(timed.expiresAt, new Date(now + 30 * 60_000).toISOString())
    assert.deepEqual(listMcpGrants(db).map((g) => g.sessionId), ['s1'])
    assert.deepEqual(isSessionMcpAuthorized('s1', db, now + 29 * 60_000), { authorized: true })
    assert.deepEqual(isSessionMcpAuthorized('s1', db, now + 30 * 60_000), {
      authorized: false,
      reason: 'expired'
    })
    assert.deepEqual(isSessionMcpAuthorized('missing', db, now), {
      authorized: false,
      reason: 'not_granted'
    })

    const permanent = setMcpGrant({ sessionId: 's1', enabled: true }, db, now)
    assert.equal(permanent.expiresAt, null)
    assert.deepEqual(isSessionMcpAuthorized('s1', db, now + 10 ** 12), { authorized: true })

    assert.equal(setMcpGrant({ sessionId: 's1', enabled: false }, db, now), null)
    assert.equal(listMcpGrants(db).length, 0)
    assert.deepEqual(isSessionMcpAuthorized('s1', db, now), {
      authorized: false,
      reason: 'not_granted'
    })

    setMcpGrant({ sessionId: 's1', enabled: true }, db, now)
    revokeAllMcpGrants(db)
    assert.equal(listMcpGrants(db).length, 0)

    // Deleting a session cascades to its MCP grant.
    setMcpGrant({ sessionId: 's1', enabled: true }, db, now)
    db.prepare('DELETE FROM sessions WHERE id = ?').run('s1')
    assert.equal(listMcpGrants(db).length, 0)
  } finally {
    db.close()
  }
})

test('MCP Token：32 字节 hex、加密落库、复用/重置与常量时间 Bearer 校验', async () => {
  const db = createTestDb()
  try {
    const t1 = generateMcpToken()
    const t2 = generateMcpToken()
    assert.match(t1, /^[0-9a-f]{64}$/)
    assert.match(t2, /^[0-9a-f]{64}$/)
    assert.notEqual(t1, t2)

    assert.equal(hasMcpToken(db), false)
    const ensured = await ensureMcpToken(db, mockTokenCrypto)
    assert.match(ensured, /^[0-9a-f]{64}$/)
    assert.equal(hasMcpToken(db), true)
    assert.equal(await ensureMcpToken(db, mockTokenCrypto), ensured)

    const stored = db
      .prepare("SELECT value FROM settings WHERE key = 'mcpTokenCiphertext'")
      .get()
    assert.ok(stored)
    assert.ok(!stored.value.includes(ensured), 'plaintext token must not be stored')
    assert.equal(Buffer.from(stored.value, 'base64').toString('utf8'), `enc:${ensured}`)

    const regenerated = await regenerateMcpToken(db, mockTokenCrypto)
    assert.notEqual(regenerated, ensured)
    assert.equal(await ensureMcpToken(db, mockTokenCrypto), regenerated)

    assert.equal(verifyBearerToken(`Bearer ${regenerated}`, regenerated), true)
    assert.equal(verifyBearerToken(`Bearer ${regenerated}x`, regenerated), false)
    assert.equal(verifyBearerToken(`bearer ${regenerated}`, regenerated), false)
    assert.equal(verifyBearerToken(`Bearer  ${regenerated}`, regenerated), false)
    assert.equal(verifyBearerToken(`Bearer ${regenerated} extra`, regenerated), false)
    assert.equal(verifyBearerToken(undefined, regenerated), false)
    assert.equal(verifyBearerToken(`Bearer ${regenerated}`, ''), false)
  } finally {
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* 2. HTTP security intercepts                                         */
/* ------------------------------------------------------------------ */

test('MCP HTTP 安全拦截：路径/方法/Origin/Host/Bearer/Content-Type/大小/解析/批量', async () => {
  const env = await setupMcpEnv()
  try {
    const { port, token } = env

    // Path and method
    const wrongPath = await postMcp(port, token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { path: '/other' })
    assert.equal(wrongPath.status, 404)
    assert.ok(wrongPath.json?.error)
    assert.equal('id' in (wrongPath.json ?? {}), false)

    const getRes = await postMcp(port, token, undefined, { method: 'GET', body: '' })
    assert.equal(getRes.status, 405)
    assert.equal(getRes.headers.allow, 'POST')
    const deleteRes = await postMcp(port, token, undefined, { method: 'DELETE', body: '' })
    assert.equal(deleteRes.status, 405)
    assert.equal(deleteRes.headers.allow, 'POST')
    const putRes = await postMcp(port, token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { method: 'PUT' })
    assert.equal(putRes.status, 405)

    // Trailing slash is accepted.
    const slashOk = await postMcp(port, token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { path: '/mcp/' })
    assert.equal(slashOk.status, 200)
    assert.deepEqual(rpcResult(slashOk).result, {})

    // DNS rebinding protections
    const originRes = await postMcp(
      port,
      token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { headers: { Origin: 'http://evil.example' } }
    )
    assert.equal(originRes.status, 403)
    const hostRes = await postMcp(
      port,
      token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { headers: { Host: 'evil.example' } }
    )
    assert.equal(hostRes.status, 403)
    const hostSuffix = await postMcp(
      port,
      token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { headers: { Host: '127.0.0.1.evil.example' } }
    )
    assert.equal(hostSuffix.status, 403)
    const localhostOk = await postMcp(
      port,
      token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { headers: { Host: `localhost:${port}` } }
    )
    assert.equal(localhostOk.status, 200)

    // Bearer auth
    const noAuth = await postMcp(port, null, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(noAuth.status, 401)
    assert.match(String(noAuth.headers['www-authenticate'] ?? ''), /Bearer realm="remote-terminal-mcp"/)
    const badAuth = await postMcp(port, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(badAuth.status, 401)

    // Content type
    const badType = await postMcp(
      port,
      token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { headers: { 'Content-Type': 'text/plain' } }
    )
    assert.equal(badType.status, 415)

    // Malformed JSON
    const badJson = await postMcp(port, token, undefined, { body: '{bad json' })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json?.error?.code, -32700)
    assert.match(badJson.json?.error?.message ?? '', /Parse error/)

    // Batch arrays rejected with -32600
    const batch = await postMcp(port, token, undefined, { body: '[{"jsonrpc":"2.0","id":1,"method":"ping"}]' })
    assert.equal(batch.status, 200)
    assert.equal(batch.json?.error?.code, -32600)

    // Unknown method and invalid JSON-RPC envelope
    const unknown = await postMcp(port, token, { jsonrpc: '2.0', id: 7, method: 'nope' })
    assert.equal(rpcResult(unknown).error.code, -32601)
    const badEnvelope = await postMcp(port, token, { jsonrpc: '1.0', id: 7, method: 'ping' })
    assert.equal(rpcResult(badEnvelope).error.code, -32600)

    // Oversized body (>256 KB) returns 413
    const huge = 'x'.repeat(256 * 1024 + 1)
    const hugeRes = await postMcp(port, token, undefined, { body: huge }).catch((err) => ({
      status: 0,
      error: err
    }))
    assert.equal(hugeRes.status, 413, `oversized body should return 413, got ${hugeRes.status} ${hugeRes.error ?? ''}`)
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 3. Protocol compatibility                                           */
/* ------------------------------------------------------------------ */

test('MCP 协议兼容：直调 tools/list 与 tools/call，initialize/notification/ping 双版本', async () => {
  const env = await setupMcpEnv()
  try {
    const { port, token } = env

    // 2026-07-28 stateless mode: tools/list and tools/call work without initialize.
    const directList = rpcResult(
      await postMcp(port, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    )
    const tools = directList.result.tools
    assert.equal(tools.length, 7)
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'exec_readonly',
        'get_monitor_snapshot',
        'list_authorized_sessions',
        'list_dir',
        'list_port_forwards',
        'read_file',
        'read_terminal_output'
      ]
    )
    for (const tool of tools) {
      assert.equal(tool.inputSchema?.type, 'object')
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      })
    }

    const directCall = rpcResult(
      await postMcp(port, token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_authorized_sessions', arguments: {} }
      })
    )
    assert.ok(!directCall.result.isError)
    const directPayload = JSON.parse(directCall.result.content[0].text)
    assert.equal(directPayload.sessions.length, 2)

    // Handshake-based revisions.
    for (const version of ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']) {
      const init = rpcResult(
        await postMcp(port, token, {
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } }
        })
      )
      assert.equal(init.result.protocolVersion, version)
      assert.deepEqual(init.result.capabilities, { tools: {} })
      assert.deepEqual(init.result.serverInfo, { name: 'remote-terminal', version: '0.1.0' })
    }
    const fallbackInit = rpcResult(
      await postMcp(port, token, {
        jsonrpc: '2.0',
        id: 11,
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' }
      })
    )
    assert.equal(fallbackInit.result.protocolVersion, '2025-03-26')

    const initialized = await postMcp(port, token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
    assert.equal(initialized.status, 202)
    assert.equal(initialized.text, '')
    const cancelled = await postMcp(port, token, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 }
    })
    assert.equal(cancelled.status, 202)

    const ping = rpcResult(await postMcp(port, token, { jsonrpc: '2.0', id: 12, method: 'ping' }))
    assert.deepEqual(ping.result, {})
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 4. Authorization / connection boundaries                            */
/* ------------------------------------------------------------------ */

test('MCP 授权与连接边界：未授权/过期/未连接拦截，list_authorized_sessions 不含凭据', async () => {
  const env = await setupMcpEnv()
  try {
    const { port, token, pool } = env
    const call = (name, args) =>
      postMcp(port, token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })

    const ungranted = rpcResult(await call('exec_readonly', { sessionId: 's2', command: 'uname -a' }))
    assert.equal(ungranted.result.isError, true)
    assert.match(ungranted.result.content[0].text, /未获得 MCP 访问授权/)

    const expired = rpcResult(await call('exec_readonly', { sessionId: 's-exp', command: 'uname -a' }))
    assert.equal(expired.result.isError, true)
    assert.match(expired.result.content[0].text, /已过期/)

    const offline = rpcResult(await call('exec_readonly', { sessionId: 's-off', command: 'uname -a' }))
    assert.equal(offline.result.isError, true)
    assert.match(offline.result.content[0].text, /未连接/)
    assert.equal(pool.execCalls.length, 0)

    const listed = rpcResult(await call('list_authorized_sessions', {}))
    assert.ok(!listed.result.isError)
    const listText = listed.result.content[0].text
    assert.ok(!listText.includes('LEAK'))
    assert.ok(!listText.includes('password'))
    assert.ok(!listText.includes('secret'))
    const payload = JSON.parse(listText)
    assert.equal(payload.sessions.length, 2)
    const s1 = payload.sessions.find((s) => s.sessionId === 's1')
    const offlineRow = payload.sessions.find((s) => s.sessionId === 's-off')
    assert.ok(s1 && offlineRow)
    assert.equal(s1.name, 'app-01')
    assert.equal(s1.connected, true)
    assert.deepEqual(s1.jumpChain, ['bastion', 'app-01'])
    assert.equal(s1.activePortForwards, 1)
    assert.equal(offlineRow.connected, false)
    assert.equal(payload.sessions.some((s) => s.sessionId === 's2'), false)
    assert.equal(payload.sessions.some((s) => s.sessionId === 's-exp'), false)
    assert.equal(payload.sessions.some((s) => s.sessionId === 's-rdp'), false)

    // list_port_forwards only requires a valid grant, not an active connection.
    const forwards = rpcResult(await call('list_port_forwards', { sessionId: 's-off' }))
    assert.ok(!forwards.result.isError)
    assert.match(forwards.result.content[0].text, /未配置端口转发规则/)

    const forwardsDenied = rpcResult(await call('list_port_forwards', { sessionId: 's2' }))
    assert.equal(forwardsDenied.result.isError, true)

    const rows = auditRows(env.db)
    assert.ok(rows.length >= 6)
    for (const row of rows) {
      assert.ok(row.run_id.startsWith('mcp:'))
      assert.ok(row.approval === 'mcp-readonly' || row.approval === 'mcp-denied')
    }
    assert.ok(rows.some((r) => r.tool_name === 'list_authorized_sessions' && r.approval === 'mcp-readonly'))
    assert.ok(rows.some((r) => r.tool_name === 'exec_readonly' && r.approval === 'mcp-denied'))
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 5. Read-only tools, risk gating, redaction & audit                  */
/* ------------------------------------------------------------------ */

test('MCP 只读工具：exec/read/list/terminal/monitor/forwards 放行、风控拦截、脱敏、截断与审计', async () => {
  const env = await setupMcpEnv()
  try {
    const { port, token, pool, sftpCalls, monitorCalls, db } = env
    let nextId = 1
    const call = (name, args) =>
      postMcp(port, token, {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args }
      })

    // exec_readonly allowed (default 15s timeout), output redacted.
    const execOk = rpcResult(await call('exec_readonly', { sessionId: 's1', command: 'uname -a' }))
    assert.ok(!execOk.result.isError)
    const execText = execOk.result.content[0].text
    assert.match(execText, /exitCode=0/)
    assert.match(execText, /Linux test/)
    assert.ok(!execText.includes('SUPERSECRETVALUE'))
    assert.match(execText, /\[REDACTED\]/)
    assert.equal(pool.execCalls[0].command, 'uname -a')
    assert.equal(pool.execCalls[0].timeoutMs, 15_000)
    assert.equal(pool.execCalls[0].maxOutputBytes, 256 * 1024)

    // timeoutMs capped at 30s; cwd encoded safely.
    const execCapped = rpcResult(
      await call('exec_readonly', {
        sessionId: 's1',
        command: 'uname -a',
        cwd: '/tmp',
        timeoutMs: 999999
      })
    )
    assert.ok(!execCapped.result.isError)
    assert.equal(pool.execCalls[1].timeoutMs, 30_000)
    assert.equal(pool.execCalls[1].command, "cd '/tmp' && uname -a")

    // Redacted command is also redacted in the audit log.
    const execSecretCommand = rpcResult(
      await call('exec_readonly', { sessionId: 's1', command: 'echo token=LEAKCOMMAND' })
    )
    assert.ok(!execSecretCommand.result.isError)
    const execCountAfterAllowed = pool.execCalls.length

    // Medium/high-risk commands are hard-denied and never executed.
    for (const command of ['rm -rf /tmp/x', 'cat /etc/shadow', 'echo hi > a']) {
      const denied = rpcResult(await call('exec_readonly', { sessionId: 's1', command }))
      assert.equal(denied.result.isError, true, `command should be denied: ${command}`)
      assert.match(denied.result.content[0].text, /MCP 只读模式拒绝执行/)
    }
    assert.equal(pool.execCalls.length, execCountAfterAllowed)

    // read_file allowed and redacted.
    const fileOk = rpcResult(await call('read_file', { sessionId: 's1', path: '/var/log/app.log' }))
    assert.ok(!fileOk.result.isError)
    const fileText = fileOk.result.content[0].text
    assert.match(fileText, /# \/var\/log\/app\.log \(UTF8, 37 chars\)/)
    assert.ok(!fileText.includes('FILE_SECRET_VALUE'))
    assert.match(fileText, /\[REDACTED\]/)
    assert.ok(sftpCalls.read.some((c) => c.path === '/var/log/app.log' && c.maxBytes === 256 * 1024))

    // Sensitive / unexpanded paths are hard-denied without touching SFTP.
    const readCallsBefore = sftpCalls.read.length
    for (const path of ['~/.ssh/id_rsa', '/etc/shadow', '/root/.ssh/id_rsa']) {
      const denied = rpcResult(await call('read_file', { sessionId: 's1', path }))
      assert.equal(denied.result.isError, true, `path should be denied: ${path}`)
    }
    assert.equal(sftpCalls.read.length, readCallsBefore)

    // Output truncation <= 16 KB.
    const bigFile = rpcResult(await call('read_file', { sessionId: 's1', path: '/big.log' }))
    assert.ok(!bigFile.result.isError)
    const bigText = bigFile.result.content[0].text
    assert.ok(Buffer.byteLength(bigText, 'utf8') <= MCP_MAX_OUTPUT_BYTES)
    assert.match(bigText, /\[输出已截断\]/)

    // list_dir normal and capped at 200 entries.
    const dirOk = rpcResult(await call('list_dir', { sessionId: 's1', path: '/var/log' }))
    assert.ok(!dirOk.result.isError)
    assert.match(dirOk.result.content[0].text, /FILE\s+123 app\.log/)
    const bigDir = rpcResult(await call('list_dir', { sessionId: 's1', path: '/bigdir' }))
    assert.ok(!bigDir.result.isError)
    const bigDirText = bigDir.result.content[0].text
    assert.match(bigDirText, /目录项超过 200 条，已截断，共 250 条/)
    assert.equal(
      bigDirText.split('\n').filter((line) => /^FILE\s/.test(line)).length,
      200
    )

    // read_terminal_output: redacted, filter and lines work.
    const termAll = rpcResult(await call('read_terminal_output', { sessionId: 's1' }))
    assert.ok(!termAll.result.isError)
    assert.match(termAll.result.content[0].text, /boot ok/)
    assert.ok(!termAll.result.content[0].text.includes('TERMSECRET'))
    const termFilter = rpcResult(
      await call('read_terminal_output', { sessionId: 's1', filter: 'ERROR' })
    )
    assert.match(termFilter.result.content[0].text, /ERROR/)
    assert.doesNotMatch(termFilter.result.content[0].text, /boot ok/)
    const termLines = rpcResult(await call('read_terminal_output', { sessionId: 's1', lines: 1 }))
    assert.equal(termLines.result.content[0].text, 'warn line')

    // get_monitor_snapshot reuses injected provider and formats output.
    const monitor = rpcResult(
      await call('get_monitor_snapshot', { sessionId: 's1', refresh: true })
    )
    assert.ok(!monitor.result.isError)
    assert.match(monitor.result.content[0].text, /采样状态: idle/)
    assert.match(monitor.result.content[0].text, /暂无采样数据/)
    assert.equal(monitorCalls.at(-1).refresh, true)

    // list_port_forwards returns configured rules and live state.
    const forwards = rpcResult(await call('list_port_forwards', { sessionId: 's1' }))
    assert.ok(!forwards.result.isError)
    const fwdText = forwards.result.content[0].text
    assert.match(fwdText, /当前会话“app-01”端口转发规则（2 条）/)
    assert.match(fwdText, /\[local\]（web） 127\.0\.0\.1:8080 → 127\.0\.0\.1:80 \| 状态：active/)
    assert.match(fwdText, /流量：入 2\.0KB \/ 出 1\.0KB/)

    // Audit rows: every call recorded, run_id prefix mcp:, approvals and risks set.
    const rows = auditRows(db)
    assert.ok(rows.length >= 15)
    for (const row of rows) {
      assert.ok(row.run_id.startsWith('mcp:'))
      assert.ok(['mcp-readonly', 'mcp-denied'].includes(row.approval))
      assert.ok(!row.command.includes('LEAKCOMMAND'))
      assert.ok(!row.result_summary.includes('SUPERSECRETVALUE'))
      assert.ok(!row.result_summary.includes('FILE_SECRET_VALUE'))
      assert.ok(!row.result_summary.includes('TERMSECRET'))
    }
    const rmAudit = rows.find(
      (r) => r.tool_name === 'exec_readonly' && r.approval === 'mcp-denied' && r.risk_level === 'high'
    )
    assert.ok(rmAudit)
    assert.ok(
      rows.some(
        (r) => r.tool_name === 'exec_readonly' && r.approval === 'mcp-denied' && r.risk_level === 'medium'
      )
    )
    assert.ok(
      rows.some(
        (r) =>
          r.tool_name === 'exec_readonly' &&
          r.approval === 'mcp-readonly' &&
          r.command.includes('[REDACTED]')
      )
    )
    const stats = env.controller.getStatus()
    assert.equal(stats.activeCalls, 0)
    assert.ok(stats.totalCalls >= 15)
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 6. Concurrency limit                                                */
/* ------------------------------------------------------------------ */

test('MCP 并发上限：同时最多 4 个在途工具调用，超限返回明确错误并审计', async () => {
  const env = await setupMcpEnv({
    poolOptions: { execDelayMs: 250 }
  })
  try {
    const { port, token, pool, db, controller } = env
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postMcp(port, token, {
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: { name: 'exec_readonly', arguments: { sessionId: 's1', command: 'uname -a' } }
        })
      )
    )
    const results = responses.map((res) => rpcResult(res).result)
    const allowed = results.filter((r) => !r.isError)
    const denied = results.filter((r) => r.isError)
    assert.equal(allowed.length, 4)
    assert.equal(denied.length, 1)
    assert.match(denied[0].content[0].text, /MCP 并发调用达到上限，请稍后重试/)
    assert.equal(pool.execCalls.length, 4)
    const rows = auditRows(db)
    assert.equal(rows.length, 5)
    assert.equal(rows.filter((r) => r.approval === 'mcp-denied').length, 1)
    const status = controller.getStatus()
    assert.equal(status.activeCalls, 0)
    assert.equal(status.totalCalls, 5)
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 7. Token reset & server stop / port release                         */
/* ------------------------------------------------------------------ */

test('MCP Token 重置立即生效、启停配置与 stop 释放端口', async () => {
  const env = await setupMcpEnv()
  try {
    const { port, token, controller, db } = env
    const regen = await controller.regenerateToken()
    assert.notEqual(regen.token, token)
    assert.match(regen.token, /^[0-9a-f]{64}$/)
    const adminHeaders = { 'Content-Type': 'application/json' }

    const oldRes = await httpRequest(port, {
      headers: { ...adminHeaders, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    assert.equal(oldRes.status, 401)
    const newRes = await httpRequest(port, {
      headers: { ...adminHeaders, Authorization: `Bearer ${regen.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    assert.equal(newRes.status, 200)
    assert.deepEqual(rpcResult(newRes).result, {})

    // Disabling via setConfig stops the server and releases the port.
    const disabled = await controller.setConfig({ enabled: false })
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.running, false)
    assert.equal(await isPortOpen(port), false)

    // Re-enabling restarts on the configured port with the current token.
    const enabled = await controller.setConfig({ enabled: true })
    assert.equal(enabled.enabled, true)
    assert.equal(enabled.running, true)
    const afterReenable = await httpRequest(port, {
      headers: { ...adminHeaders, Authorization: `Bearer ${regen.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    assert.equal(afterReenable.status, 200)

    await controller.stop()
    assert.equal(controller.getStatus().running, false)
    assert.equal(await isPortOpen(port), false)

    // The port can be bound again immediately after stop().
    const reuse = net.createServer()
    const rebound = await new Promise((resolve, reject) => {
      reuse.once('error', reject)
      reuse.listen(port, '127.0.0.1', () => resolve(true))
    })
    assert.equal(rebound, true)
    await closeServer(reuse)
    assert.ok(hasMcpToken(db))
  } finally {
    await teardown(env)
  }
})

/* ------------------------------------------------------------------ */
/* 8. Controller grants / status events                                */
/* ------------------------------------------------------------------ */

test('McpController 授权增删、状态统计与 status 事件', async () => {
  const env = await setupMcpEnv({ grants: false })
  try {
    const { controller, db } = env
    const statuses = []
    controller.on('status', (status) => statuses.push(status))
    await assert.rejects(() => controller.setConfig({ enabled: true, port: 80 }), /1024-65535/)
    await assert.rejects(
      () => controller.setConfig({ enabled: 'yes' }),
      /无效的 MCP 服务开关设置/
    )
    const initial = controller.getStatus()
    assert.equal(initial.enabled, true)
    assert.equal(initial.running, true)
    assert.equal(initial.host, '127.0.0.1')
    assert.equal(initial.endpoint, `http://127.0.0.1:${env.port}/mcp`)
    assert.equal(initial.hasToken, true)
    assert.equal(initial.lastError, null)
    assert.equal(initial.grants.length, 0)

    const granted = controller.setGrant({ sessionId: 's1', enabled: true, ttlMinutes: 30 })
    assert.equal(granted.grants.length, 1)
    assert.equal(granted.grants[0].sessionId, 's1')
    assert.ok(granted.grants[0].expiresAt)
    assert.throws(() => controller.setGrant({ sessionId: 's-rdp', enabled: true }), /只有 SSH 会话/)
    const revoked = controller.revokeAllGrants()
    assert.equal(revoked.grants.length, 0)
    assert.ok(statuses.length >= 2)
    const stored = db.prepare('SELECT COUNT(*) AS c FROM mcp_session_grants').get()
    assert.equal(stored.c, 0)

    // Port conflict sets lastError, and disabling MCP clears the stale error.
    const blocker = net.createServer()
    const busyPort = await listen(blocker)
    try {
      const failed = await controller.setConfig({ enabled: true, port: busyPort })
      assert.equal(failed.running, false)
      assert.ok(failed.lastError)
      const cleared = await controller.setConfig({ enabled: false })
      assert.equal(cleared.enabled, false)
      assert.equal(cleared.running, false)
      assert.equal(cleared.lastError, null)
    } finally {
      await closeServer(blocker)
    }
  } finally {
    await teardown(env)
  }
})

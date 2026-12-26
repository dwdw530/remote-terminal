import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, migrateDatabase } from '../store/migrations.ts'
import {
  listSessions,
  saveSession,
  validateSessionInput,
  deleteSession,
  moveSession,
  setSessionFavorite,
  touchSessionLastUsed,
  assignImportedSessionOrder,
  sessionHasMcpGrant,
  setSessionDbProvider,
  setSessionSecretCryptoProvider,
  setSessionActivityProvider
} from '../store/sessions.ts'
import {
  listSessionGroups,
  saveSessionGroup,
  moveSessionGroup,
  deleteSessionGroup,
  pruneEmptyImportedGroups,
  setSessionGroupDbProvider
} from '../store/sessionGroups.ts'
import { savePortForward, listPortForwards, setPortForwardDbProvider } from '../store/portForwards.ts'
import { RdpLauncherService } from '../rdp/launcher.ts'
import {
  buildSessionExportPayload,
  commitSessionImport,
  parseSessionImportJson,
  parseSshConfigText
} from '../store/sessionTransfer.ts'
import {
  DEFAULT_RDP_OPTIONS,
  buildRdpFileContent,
  cloneDefaultRdpOptions,
  formatRdpTarget,
  normalizeRdpOptions,
  parseStoredRdpOptions,
  validateRdpHost,
  validateRdpUsername
} from '../../shared/rdp.ts'
import {
  buildCopySessionInput,
  buildSessionTree,
  filterSessionTree,
  getFavoriteSessions,
  getRecentSessions,
  resolveSshTarget,
  suggestCopyName
} from '../../shared/sessionOrg.ts'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await delay(intervalMs)
  }
}

function createDb(version = 6) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  if (version >= 6) migrateDatabase(db)
  else migrateDatabase(db, MIGRATIONS.filter((m) => m.version <= version))
  return db
}

function fakeCrypto() {
  return {
    async encrypt(plain) {
      return Buffer.from(`enc:${plain}`, 'utf8')
    },
    async decrypt(ciphertext) {
      const text = Buffer.from(ciphertext).toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return text.slice(4)
    }
  }
}

function configureStores(db, activity) {
  setSessionDbProvider(() => db)
  setSessionSecretCryptoProvider(fakeCrypto())
  setSessionActivityProvider(activity ?? (() => false))
  setSessionGroupDbProvider(() => db)
  setPortForwardDbProvider(() => db)
}

function resetStores() {
  setSessionDbProvider(null)
  setSessionSecretCryptoProvider(null)
  setSessionActivityProvider(null)
  setSessionGroupDbProvider(null)
  setPortForwardDbProvider(null)
}

function insertV5Session(db, row) {
  db.prepare(
    `INSERT INTO sessions
      (id, name, type, host, port, username, auth_type, key_path,
       created_at, updated_at, jump_session_id, proxy_type, proxy_host, proxy_port,
       proxy_username, proxy_secret_ciphertext)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.name,
    row.type,
    row.host,
    row.port,
    row.username ?? '',
    row.authType ?? 'password',
    row.keyPath ?? null,
    row.createdAt,
    row.createdAt,
    row.jumpSessionId ?? null,
    row.proxyType ?? 'none',
    row.proxyHost ?? '',
    row.proxyPort ?? 0,
    row.proxyUsername ?? '',
    row.proxyCipher ?? null
  )
}

function rdpRecord(overrides = {}) {
  return {
    id: 'rdp-1',
    name: 'win-box',
    type: 'rdp',
    host: '10.0.0.9',
    port: 3389,
    username: 'DOMAIN\\运维',
    authType: 'password',
    keyPath: null,
    hasSecret: false,
    jumpSessionId: null,
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    hasProxySecret: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    groupId: null,
    sortOrder: 0,
    isFavorite: false,
    lastUsedAt: null,
    note: '',
    tags: [],
    color: null,
    rdpOptions: cloneDefaultRdpOptions(),
    ...overrides
  }
}

/* ------------------------------------------------------------------ */
/* 1. SQLite v6 migration                                             */
/* ------------------------------------------------------------------ */

test('v5 旧库升级到 v6：保留身份/顺序/跳板/密文/转发/对话/授权/RDP 默认值，重开幂等', () => {
  const db = createDb(5)
  try {
    const t = '2026-01-01T00:00:00.000Z'
    const cipher = Buffer.from('SECRET-CIPHER')
    const proxyCipher = Buffer.from('PROXY-CIPHER')
    insertV5Session(db, {
      id: 's-a',
      name: 'jump',
      type: 'ssh',
      host: '10.0.0.1',
      port: 22,
      createdAt: t,
      proxyType: 'socks5',
      proxyHost: '127.0.0.1',
      proxyPort: 1080,
      proxyUsername: 'pu',
      proxyCipher
    })
    // Same timestamp: backfill must keep original physical row order.
    insertV5Session(db, {
      id: 's-b',
      name: 'app',
      type: 'ssh',
      host: '10.0.0.2',
      port: 22,
      jumpSessionId: 's-a',
      createdAt: t
    })
    insertV5Session(db, {
      id: 's-rdp',
      name: 'win',
      type: 'rdp',
      host: '10.0.0.9',
      port: 3389,
      createdAt: '2026-01-02T00:00:00.000Z'
    })
    db.prepare('INSERT INTO secrets (session_id, ciphertext, created_at) VALUES (?, ?, ?)').run(
      's-a',
      cipher,
      t
    )
    db.prepare(
      `INSERT INTO port_forwards
        (id, session_id, name, type, bind_host, bind_port, target_host, target_port, auto_start, created_at, updated_at)
       VALUES ('pf1', 's-b', 'db', 'local', '127.0.0.1', 13306, '10.0.0.2', 3306, 1, ?, ?)`
    ).run(t, t)
    db.prepare(
      'INSERT INTO ai_conversations (id, session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run('c1', 's-b', 'chat', t, t)
    db.prepare(
      'INSERT INTO ai_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)'
    ).run('c1', 'user', 'hello', t)
    db.prepare(
      'INSERT INTO mcp_session_grants (session_id, enabled, expires_at, updated_at) VALUES (?, ?, ?, ?)'
    ).run('s-b', 1, null, t)

    migrateDatabase(db)
    const version = db.prepare('SELECT version FROM schema_version').get().version
    assert.equal(version, 6)
    const rows = db
      .prepare('SELECT id, jump_session_id, sort_order, rdp_options_json, group_id FROM sessions ORDER BY rowid')
      .all()
    assert.deepEqual(
      rows.map((r) => r.id),
      ['s-a', 's-b', 's-rdp']
    )
    assert.deepEqual(
      rows.map((r) => r.sort_order),
      [0, 1, 2]
    )
    assert.equal(rows[1].jump_session_id, 's-a')
    assert.equal(rows[2].rdp_options_json, null)
    assert.equal(rows[0].group_id, null)
    assert.deepEqual(
      Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get('s-a').ciphertext),
      cipher
    )
    assert.deepEqual(
      Buffer.from(
        db.prepare('SELECT proxy_secret_ciphertext FROM sessions WHERE id = ?').get('s-a')
          .proxy_secret_ciphertext
      ),
      proxyCipher
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM port_forwards').get().c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_messages').get().c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM mcp_session_grants').get().c, 1)

    configureStores(db)
    const records = listSessions()
    assert.equal(records.length, 3)
    const rdp = records.find((r) => r.id === 's-rdp')
    assert.deepEqual(rdp.rdpOptions, DEFAULT_RDP_OPTIONS)
    assert.equal(rdp.rdpOptionsCorrupted, undefined)
    assert.equal(rdp.isFavorite, false)
    assert.equal(rdp.lastUsedAt, null)
    assert.deepEqual(rdp.tags, [])
    assert.equal(rdp.note, '')

    // Reopening does not migrate again or duplicate data.
    migrateDatabase(db)
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 6)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 3)
  } finally {
    resetStores()
    db.close()
  }
})

test('v6 迁移中途失败整体回滚并保留 v5 版本号；空库可从零初始化', () => {
  const db = createDb(5)
  try {
    // Pre-existing conflicting column makes the v6 ALTER fail midway.
    db.exec("ALTER TABLE sessions ADD COLUMN note TEXT NOT NULL DEFAULT ''")
    assert.throws(() => migrateDatabase(db), /duplicate column|already exists/i)
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 5)
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_groups'").get(),
      undefined
    )
    const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name)
    assert.ok(!cols.includes('group_id'))
    assert.ok(!cols.includes('sort_order'))
  } finally {
    db.close()
  }

  const fresh = new DatabaseSync(':memory:')
  try {
    fresh.exec('PRAGMA foreign_keys = ON;')
    migrateDatabase(fresh)
    assert.equal(fresh.prepare('SELECT version FROM schema_version').get().version, 6)
    assert.ok(
      fresh.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_groups'").get()
    )
    migrateDatabase(fresh)
    assert.equal(fresh.prepare('SELECT version FROM schema_version').get().version, 6)
  } finally {
    fresh.close()
  }
})

/* ------------------------------------------------------------------ */
/* 2. RDP validation & serialization                                  */
/* ------------------------------------------------------------------ */

test('RDP 选项规范化：默认值、全屏/多屏互斥、尺寸边界、音频/性能、盘符与主机校验', () => {
  assert.deepEqual(normalizeRdpOptions(undefined), DEFAULT_RDP_OPTIONS)
  assert.equal(DEFAULT_RDP_OPTIONS.displayMode, 'window')
  assert.equal(DEFAULT_RDP_OPTIONS.clipboard, false)
  assert.deepEqual(DEFAULT_RDP_OPTIONS.drives, [])
  assert.equal(DEFAULT_RDP_OPTIONS.audio, 'local')
  assert.equal(DEFAULT_RDP_OPTIONS.performance, 'auto')

  const full = normalizeRdpOptions({
    displayMode: 'fullscreen',
    multiMonitor: true,
    width: 1920,
    height: 1080,
    clipboard: true,
    drives: ['e', 'D', 'd'],
    audio: 'remote',
    performance: 'lowBandwidth'
  })
  assert.equal(full.displayMode, 'fullscreen')
  assert.equal(full.multiMonitor, true)
  assert.equal(full.width, null)
  assert.equal(full.height, null)
  assert.equal(full.clipboard, true)
  assert.deepEqual(full.drives, ['D', 'E'])
  assert.equal(full.audio, 'remote')
  assert.equal(full.performance, 'lowBandwidth')

  // Switching back to window turns multi-monitor off and ignores hidden size.
  const win = normalizeRdpOptions({ displayMode: 'window', multiMonitor: true, width: null, height: null })
  assert.equal(win.multiMonitor, false)
  assert.equal(win.width, null)
  assert.equal(win.height, null)

  assert.equal(normalizeRdpOptions({ width: 640, height: 480 }).width, 640)
  assert.equal(normalizeRdpOptions({ width: 4096, height: 2048 }).height, 2048)
  assert.throws(() => normalizeRdpOptions({ width: 639, height: 480 }), /分辨率宽度必须在 640-4096/)
  assert.throws(() => normalizeRdpOptions({ width: 1920, height: 2049 }), /分辨率高度必须在 480-2048/)
  assert.throws(() => normalizeRdpOptions({ width: 1920, height: null }), /同时设置或同时留空/)
  assert.throws(() => normalizeRdpOptions({ displayMode: 'bogus' }), /显示模式/)
  assert.throws(() => normalizeRdpOptions({ audio: 'mic' }), /声音设置/)
  assert.throws(() => normalizeRdpOptions({ performance: 'fast' }), /性能设置/)
  assert.throws(() => normalizeRdpOptions({ drives: ['C:\\'] }), /单个盘符/)
  assert.throws(() => normalizeRdpOptions({ drives: ['D', 'D:'] }), /单个盘符/)
  assert.throws(() => normalizeRdpOptions({ drives: 'D' }), /本地驱动器/)
  assert.throws(() => normalizeRdpOptions({ clipboard: 'yes' }), /剪贴板/)

  const parsed = parseStoredRdpOptions('{bad')
  assert.equal(parsed.corrupted, true)
  assert.deepEqual(parsed.options, DEFAULT_RDP_OPTIONS)
  assert.equal(parseStoredRdpOptions(null).corrupted, false)
  assert.equal(parseStoredRdpOptions('{"displayMode":"bogus"}').corrupted, true)

  assert.equal(validateRdpHost('server.example.com'), 'server.example.com')
  assert.equal(validateRdpHost('10.0.0.5'), '10.0.0.5')
  assert.equal(validateRdpHost('[::1]'), '::1')
  assert.equal(validateRdpHost('fe80::1'), 'fe80::1')
  assert.equal(formatRdpTarget('::ffff:192.0.2.2', 3389), '[::ffff:192.0.2.2]:3389')
  for (const invalid of ['[name]', '::1%bad:22', '::1%3]', 'host\r', 'a:::1', '::ffff:999.0.0.1']) {
    assert.throws(() => validateRdpHost(invalid), /RDP/)
  }
  assert.throws(() => validateRdpUsername('ops\n'), /控制字符/)
  assert.equal(parseStoredRdpOptions('').corrupted, true)
  for (const bad of ['', '10.0.0.5:3389', 'rdp://host', 'host/path', 'host name', 'host\nline', '999.1.1.1', 'a@b']) {
    assert.throws(() => validateRdpHost(bad), /RDP/)
  }
  assert.equal(validateRdpUsername('DOMAIN\\ops'), 'DOMAIN\\ops')
  assert.equal(validateRdpUsername('ops@example.com'), 'ops@example.com')
  assert.equal(validateRdpUsername('运维'), '运维')
  assert.equal(validateRdpUsername(''), '')
  assert.throws(() => validateRdpUsername('a\nb'), /控制字符/)
  assert.throws(() => validateRdpUsername('x'.repeat(256)), /过长/)
})

test('RDP 文件投影：固定属性、UTF-16 内容结构、盘符/剪贴板/音频/低带宽与 IPv6 目标', () => {
  assert.equal(formatRdpTarget('10.0.0.5', 3389), '10.0.0.5:3389')
  assert.equal(formatRdpTarget('::1', 3390), '[::1]:3390')
  assert.equal(formatRdpTarget('win.example.com', 3389), 'win.example.com:3389')

  const content = buildRdpFileContent({
    host: '::1',
    port: 3390,
    username: 'DOMAIN\\运维',
    options: {
      displayMode: 'window',
      multiMonitor: false,
      width: 1920,
      height: 1080,
      clipboard: true,
      drives: ['D', 'E'],
      audio: 'off',
      performance: 'lowBandwidth'
    }
  })
  const lines = content.split('\r\n').filter(Boolean)
  assert.ok(lines.includes('full address:s:[::1]:3390'))
  assert.ok(lines.includes('screen mode id:i:1'))
  assert.ok(lines.includes('use multimon:i:0'))
  assert.ok(lines.includes('desktopwidth:i:1920'))
  assert.ok(lines.includes('desktopheight:i:1080'))
  assert.ok(lines.includes('redirectclipboard:i:1'))
  assert.ok(lines.includes('drivestoredirect:s:D:\\;E:\\;'))
  assert.ok(lines.includes('audiomode:i:2'))
  assert.ok(lines.includes('connection type:i:2'))
  assert.ok(lines.includes('networkautodetect:i:0'))
  assert.ok(lines.includes('disable menu anims:i:1'))
  assert.ok(lines.includes('disable full window drag:i:1'))
  assert.ok(lines.includes('username:s:DOMAIN\\运维'))
  assert.ok(content.endsWith('\r\n'))

  const fullscreen = buildRdpFileContent({
    host: 'win.example.com',
    port: 3389,
    username: '',
    options: {
      displayMode: 'fullscreen',
      multiMonitor: true,
      width: 1920,
      height: 1080,
      clipboard: false,
      drives: [],
      audio: 'local',
      performance: 'auto'
    }
  })
  assert.ok(fullscreen.includes('screen mode id:i:2'))
  assert.ok(fullscreen.includes('use multimon:i:1'))
  assert.ok(!fullscreen.includes('desktopwidth'))
  assert.ok(!fullscreen.includes('desktopheight'))
  assert.ok(fullscreen.includes('redirectclipboard:i:0'))
  assert.ok(fullscreen.includes('drivestoredirect:s:\r\n'))
  assert.ok(fullscreen.includes('audiomode:i:0'))
  assert.ok(fullscreen.includes('networkautodetect:i:1'))
  assert.ok(!fullscreen.includes('username:s:'))
  assert.ok(!fullscreen.includes('connection type:i:2'))
})

/* ------------------------------------------------------------------ */
/* 3. RDP launcher service with injected spawner & temp dir            */
/* ------------------------------------------------------------------ */

function createFakeChild() {
  const child = new EventEmitter()
  child.unrefCalled = false
  child.killCalled = false
  child.unref = () => {
    child.unrefCalled = true
  }
  child.kill = () => {
    child.killCalled = true
  }
  return child
}

function createLauncherFixture(overrides = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-m5-rdp-'))
  const sessions = new Map([['rdp-1', rdpRecord()]])
  const spawned = []
  const touched = []
  let clientPath = 'C:\\Windows\\System32\\mstsc.exe'
  const children = []
  let nextChildFactory = () => {
    const child = createFakeChild()
    setImmediate(() => child.emit('spawn'))
    return child
  }
  const prompts = []
  let choice = 'cancel'
  const launcher = new RdpLauncherService({
    getSession: (id) => sessions.get(id) ?? null,
    confirmDrives: async (target, drives) => {
      prompts.push({ target, drives: [...drives] })
      return choice
    },
    baseDir: () => baseDir,
    findClient: () => clientPath,
    spawnProcess: (file, args, options) => {
      const child = nextChildFactory()
      spawned.push({ file, args, options, child })
      children.push(child)
      return child
    },
    touchLastUsed: (id) => touched.push(id),
    readGraceMs: 60,
    startTimeoutMs: 40,
    staleMs: 1000,
    ...overrides
  })
  return {
    baseDir,
    sessions,
    spawned,
    touched,
    children,
    launcher,
    prompts,
    choose: (next) => { choice = next },
    setClient: (value) => {
      clientPath = value
    },
    setChildFactory: (fn) => {
      nextChildFactory = fn
    },
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true })
  }
}

test('RDP 启动：共享确认、本次不共享、配置文件内容/命名/BOM、最近使用与进程关闭提前清理', async () => {
  const fx = createLauncherFixture()
  try {
    const session = fx.sessions.get('rdp-1')
    session.username = 'DOMAIN\\运维'
    session.host = '::1'
    session.port = 3390
    session.rdpOptions = {
      displayMode: 'window',
      multiMonitor: false,
      width: 1600,
      height: 900,
      clipboard: true,
      drives: ['D', 'E'],
      audio: 'remote',
      performance: 'auto'
    }
    // Native cancellation creates neither a process nor a file.
    const first = await fx.launcher.launch({ sessionId: 'rdp-1' })
    assert.equal(first.status, 'cancelled')
    assert.deepEqual(fx.prompts, [{ target: '[::1]:3390', drives: ['D', 'E'] }])
    assert.deepEqual(fs.readdirSync(fx.baseDir), [])
    assert.equal(fx.spawned.length, 0)
    assert.equal(fx.touched.length, 0)

    // Confirm sharing -> spawns with independent args, no shell.
    fx.choose('share')
    const second = await fx.launcher.launch({ sessionId: 'rdp-1' })
    assert.deepEqual(second, { status: 'launched', target: '[::1]:3390' })
    assert.equal(fx.spawned.length, 1)
    assert.equal(fx.spawned[0].file, 'C:\\Windows\\System32\\mstsc.exe')
    assert.equal(fx.spawned[0].options.detached, true)
    assert.equal(fx.spawned[0].options.shell, false)
    const [filePath, targetArg] = fx.spawned[0].args
    assert.equal(targetArg, '/v:[::1]:3390')
    const fileName = path.basename(filePath)
    assert.match(fileName, /^rt-[0-9a-f]{32}\.rdp$/)
    assert.ok(!fileName.includes('rdp-1') && !fileName.includes('10.0.0') && !fileName.includes('运维'))
    assert.ok(fs.existsSync(filePath))
    const buffer = fs.readFileSync(filePath)
    assert.equal(buffer[0], 0xff)
    assert.equal(buffer[1], 0xfe)
    const text = buffer.subarray(2).toString('utf16le')
    assert.ok(text.includes('drivestoredirect:s:D:\\;E:\\;'))
    assert.ok(text.includes('redirectclipboard:i:1'))
    assert.ok(text.includes('desktopwidth:i:1600'))
    assert.ok(text.includes('username:s:DOMAIN\\运维'))
    assert.ok(text.includes('full address:s:[::1]:3390'))
    assert.ok(!text.includes('rdp-1'))
    assert.ok(text.includes('\r\n'))
    assert.equal(fx.touched.at(-1), 'rdp-1')

    // Closing the child cleans the temp file early.
    fx.children[0].emit('close')
    await waitFor(() => !fs.existsSync(filePath))

    // "No-share this time" keeps saved drives but writes empty drive mapping.
    fx.choose('no-share')
    const noShare = await fx.launcher.launch({ sessionId: 'rdp-1' })
    assert.equal(noShare.status, 'launched')
    const noSharePath = fx.spawned[1].args[0]
    const noShareText = fs.readFileSync(noSharePath).subarray(2).toString('utf16le')
    assert.ok(noShareText.includes('drivestoredirect:s:\r\n'))
    assert.ok(!noShareText.includes('D:\\;'))
    assert.equal(fx.sessions.get('rdp-1').rdpOptions.drives.length, 2)
    assert.ok(noShareText.includes('redirectclipboard:i:0'))
    assert.equal(fx.sessions.get('rdp-1').rdpOptions.clipboard, true)
    // Grace timer removes the file even if the child stays open.
    await waitFor(() => !fs.existsSync(noSharePath), 500)
  } finally {
    fx.cleanup()
  }
})

test('RDP 启动失败路径：配置变化、非法参数、缺失客户端、写入失败、异步失败、超时、并发与残留清理', async () => {
  const fx = createLauncherFixture()
  try {
    // Extra fields such as paths/args/raw rdp text are rejected.
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1', exe: 'calc.exe' }), /无效的 RDP 启动参数/)
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'missing' }), /会话不存在/)

    // Non-RDP and corrupted options are blocked.
    fx.sessions.set('ssh-1', { ...rdpRecord({ id: 'ssh-1', type: 'ssh', rdpOptions: null }) })
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'ssh-1' }), /不是 RDP 会话/)
    fx.sessions.get('rdp-1').rdpOptionsCorrupted = true
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /配置已损坏/)
    delete fx.sessions.get('rdp-1').rdpOptionsCorrupted
    fx.sessions.get('rdp-1').rdpOptions = {
      ...cloneDefaultRdpOptions(),
      drives: ['D']
    }

    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1', confirm: 'share' }), /无效的 RDP 启动参数/)
    fx.choose('share')
    const pending = fx.launcher.launch({ sessionId: 'rdp-1' })
    fx.sessions.get('rdp-1').rdpOptions.drives = []
    await assert.rejects(pending, /会话配置已变化/)
    fx.sessions.get('rdp-1').rdpOptions.drives = ['D']
    const retargeted = fx.launcher.launch({ sessionId: 'rdp-1' })
    fx.sessions.get('rdp-1').host = 'other.example'
    await assert.rejects(retargeted, /会话配置已变化/)
    assert.equal(fx.spawned.length, 0)

    fx.setClient(null)
    fx.choose('no-share')
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /mstsc\.exe/)
    assert.equal(fx.spawned.length, 0)
    fx.setClient('C:\\Windows\\System32\\mstsc.exe')

    // Write failure: baseDir points to an existing regular file.
    const fileAsDir = path.join(fx.baseDir, 'not-a-dir')
    fs.writeFileSync(fileAsDir, 'x')
    const writeFailLauncher = new RdpLauncherService({
      getSession: (id) => fx.sessions.get(id) ?? null,
      baseDir: () => fileAsDir,
      findClient: () => 'C:\\Windows\\System32\\mstsc.exe',
      spawnProcess: () => {
        throw new Error('should not spawn')
      }
    })
    fx.sessions.get('rdp-1').rdpOptions = cloneDefaultRdpOptions()
    await assert.rejects(() => writeFailLauncher.launch({ sessionId: 'rdp-1' }), /临时目录/)

    // Async spawn error: no success, temp file cleaned, no lastUsed.
    fx.setChildFactory(() => {
      const child = createFakeChild()
      setImmediate(() => child.emit('error', new Error('boom')))
      return child
    })
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /启动远程桌面失败/)
    const remainingAfterError = fs.readdirSync(fx.baseDir).filter((n) => n.endsWith('.rdp'))
    assert.equal(remainingAfterError.length, 0)
    assert.equal(fx.touched.length, 0)

    fx.setChildFactory(() => {
      const child = createFakeChild()
      setImmediate(() => child.emit('close'))
      return child
    })
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /启动远程桌面失败/)
    assert.equal(fx.touched.length, 0)
    assert.equal(fs.readdirSync(fx.baseDir).some((n) => n.endsWith('.rdp')), false)

    // Timeout: spawn event never arrives; cleanup + kill.
    fx.setChildFactory(() => createFakeChild())
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /超时/)
    assert.equal(fs.readdirSync(fx.baseDir).filter((n) => n.endsWith('.rdp')).length, 0)
    assert.equal(fx.children.at(-1).killCalled, true)

    // Concurrent duplicate submission is rejected; first completes.
    let releaseChild
    fx.setChildFactory(() => {
      const child = createFakeChild()
      releaseChild = () => child.emit('spawn')
      return child
    })
    const p1 = fx.launcher.launch({ sessionId: 'rdp-1' })
    await waitFor(() => typeof releaseChild === 'function')
    await assert.rejects(() => fx.launcher.launch({ sessionId: 'rdp-1' }), /正在启动远程桌面/)
    releaseChild()
    assert.equal((await p1).status, 'launched')
    fx.children.at(-1).emit('close')
    await waitFor(() => fs.readdirSync(fx.baseDir).filter((n) => n.endsWith('.rdp')).length === 0)

    // Stale cleanup: only old matching regular files are removed, other .rdp files untouched.
    const oldMatch = path.join(fx.baseDir, 'rt-0123456789abcdef0123456789abcdef.rdp')
    const freshMatch = path.join(fx.baseDir, 'rt-abcdef0123456789abcdef0123456789.rdp')
    const userRdp = path.join(fx.baseDir, 'user.rdp')
    for (const file of [oldMatch, freshMatch, userRdp]) fs.writeFileSync(file, 'x')
    const oldTime = new Date(Date.now() - 5000)
    fs.utimesSync(oldMatch, oldTime, oldTime)
    fx.setChildFactory(() => {
      const child = createFakeChild()
      setImmediate(() => child.emit('spawn'))
      return child
    })
    await fx.launcher.launch({ sessionId: 'rdp-1' })
    assert.equal(fs.existsSync(oldMatch), false)
    assert.equal(fs.existsSync(freshMatch), true)
    assert.equal(fs.existsSync(userRdp), true)
    const spawnedPath = fx.spawned.at(-1).args[0]
    fx.children.at(-1).emit('close')
    await waitFor(() => !fs.existsSync(spawnedPath))
  } finally {
    fx.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 4. Session store: metadata, moves, groups, dependencies            */
/* ------------------------------------------------------------------ */

test('会话元数据保存/保留/清除、窄接口收藏与最近使用、分组移动与排序不改凭据', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const g1 = saveSessionGroup({ name: 'Prod' })
    const g2 = saveSessionGroup({ name: 'Web', parentId: g1.id })
    assert.throws(() => saveSessionGroup({ name: 'Prod' }), /同名/)
    assert.throws(() => saveSessionGroup({ name: 'Prod', parentId: null }), /同名/)
    assert.throws(() => saveSessionGroup({ name: 'Web', parentId: g1.id }), /同名/)
    // Same name in a different parent is allowed.
    const g3 = saveSessionGroup({ name: 'Web' })
    assert.ok(g3.id !== g2.id)

    const base = {
      name: 'app',
      type: 'ssh',
      host: '10.0.0.5',
      port: 22,
      username: 'root',
      authType: 'password',
      keyPath: null,
      password: 'pw1',
      proxyType: 'none',
      proxyHost: '',
      proxyPort: 0,
      proxyUsername: '',
      clearProxySecret: false,
      groupId: g2.id,
      isFavorite: true,
      note: 'line1\nline2',
      tags: [' prod ', 'db', 'prod'],
      color: 'blue'
    }
    const saved = await saveSession(validateSessionInput(base, db), db)
    assert.equal(saved.groupId, g2.id)
    assert.equal(saved.isFavorite, true)
    assert.equal(saved.note, 'line1\nline2')
    assert.deepEqual(saved.tags, ['prod', 'db'])
    assert.equal(saved.color, 'blue')
    assert.equal(saved.sortOrder, 0)
    assert.equal(saved.hasSecret, true)

    // Editing without optional metadata keeps existing values; explicit clear resets.
    const keep = await saveSession(
      validateSessionInput(
        {
          id: saved.id,
          name: 'app2',
          type: 'ssh',
          host: '10.0.0.5',
          port: 22,
          username: 'root',
          authType: 'password',
          keyPath: null
        },
        db
      ),
      db
    )
    assert.equal(keep.groupId, g2.id)
    assert.equal(keep.isFavorite, true)
    assert.equal(keep.note, 'line1\nline2')
    assert.deepEqual(keep.tags, ['prod', 'db'])
    assert.equal(keep.color, 'blue')
    assert.equal(keep.hasSecret, true)
    const cipherBefore = Buffer.from(
      db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(saved.id).ciphertext
    )

    const cleared = await saveSession(
      validateSessionInput(
        {
          id: saved.id,
          name: 'app2',
          type: 'ssh',
          host: '10.0.0.5',
          port: 22,
          username: 'root',
          authType: 'password',
          keyPath: null,
          groupId: null,
          isFavorite: false,
          note: '',
          tags: [],
          color: null
        },
        db
      ),
      db
    )
    assert.equal(cleared.groupId, null)
    assert.equal(cleared.isFavorite, false)
    assert.equal(cleared.note, '')
    assert.deepEqual(cleared.tags, [])
    assert.equal(cleared.color, null)
    assert.deepEqual(
      Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(saved.id).ciphertext),
      cipherBefore
    )

    // Invalid metadata is rejected.
    assert.throws(
      () => validateSessionInput({ ...base, tags: Array.from({ length: 13 }, (_, i) => `t${i}`) }, db),
      /标签数量/
    )
    assert.throws(() => validateSessionInput({ ...base, tags: ['x'.repeat(33)] }, db), /标签长度/)
    assert.throws(() => validateSessionInput({ ...base, note: 'x'.repeat(2001) }, db), /备注长度/)
    assert.throws(() => validateSessionInput({ ...base, color: 'red; background:url(x)' }, db), /颜色/)
    assert.throws(() => validateSessionInput({ ...base, groupId: 'missing' }, db), /目标分组不存在/)
    assert.throws(() => validateSessionInput({ ...base, isFavorite: 'yes' }, db), /收藏设置/)

    // Narrow favorite and last-used endpoints only touch their columns.
    const fav = setSessionFavorite(saved.id, true, db)
    assert.equal(fav.isFavorite, true)
    assert.equal(touchSessionLastUsed(saved.id, '2026-02-01T00:00:00.000Z', db), true)
    assert.equal(touchSessionLastUsed(saved.id, 'not-a-date', db), false)
    const afterFav = listSessions(db).find((s) => s.id === saved.id)
    assert.equal(afterFav.isFavorite, true)
    assert.equal(afterFav.lastUsedAt, '2026-02-01T00:00:00.000Z')
    assert.equal(afterFav.name, 'app2')
    // saveSession cannot overwrite main-only sortOrder/lastUsedAt via extra payload fields.
    const sneaky = await saveSession(
      validateSessionInput(
        {
          id: saved.id,
          name: 'app2',
          type: 'ssh',
          host: '10.0.0.5',
          port: 22,
          username: 'root',
          authType: 'password',
          keyPath: null,
          sortOrder: 999,
          lastUsedAt: '2030-01-01T00:00:00.000Z'
        },
        db
      ),
      db
    )
    assert.equal(sneaky.lastUsedAt, '2026-02-01T00:00:00.000Z')
    assert.notEqual(sneaky.sortOrder, 999)

    // Moves use object IDs, validate targets and only update group_id/sort_order.
    const other = await saveSession(
      validateSessionInput({ ...base, name: 'other', groupId: g2.id, isFavorite: false, tags: [], note: '' }, db),
      db
    )
    const third = await saveSession(
      validateSessionInput({ ...base, name: 'third', groupId: g2.id, isFavorite: false, tags: [], note: '' }, db),
      db
    )
    moveSession({ id: saved.id, targetGroupId: g2.id, beforeId: other.id }, db)
    assert.deepEqual(
      listSessions(db).filter((s) => s.groupId === g2.id).map((s) => s.name),
      ['app2', 'other', 'third']
    )
    // Move third before app2 within the same group.
    moveSession({ id: third.id, targetGroupId: g2.id, beforeId: saved.id }, db)
    assert.deepEqual(
      listSessions(db).filter((s) => s.groupId === g2.id).map((s) => s.name),
      ['third', 'app2', 'other']
    )
    // Move other to g1 at end.
    moveSession({ id: other.id, targetGroupId: g1.id, beforeId: null }, db)
    assert.deepEqual(
      listSessions(db).filter((s) => s.groupId === g1.id).map((s) => s.name),
      ['other']
    )
    assert.equal(
      Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(other.id).ciphertext).toString(),
      'enc:pw1'
    )
    // Invalid insertion points / targets are rejected without partial changes.
    assert.throws(() => moveSession({ id: saved.id, targetGroupId: g2.id, beforeId: other.id }, db), /不在目标分组/)
    assert.throws(() => moveSession({ id: saved.id, targetGroupId: 'missing' }, db), /目标分组不存在/)
    assert.throws(() => moveSession({ id: saved.id, targetGroupId: g2.id, beforeId: saved.id }, db), /插入位置无效/)
    assert.throws(() => moveSession({ id: saved.id, targetGroupId: g2.id, beforeId: 'nope' }, db), /插入位置不存在/)
    assert.deepEqual(
      listSessions(db).filter((s) => s.groupId === g2.id).map((s) => s.name),
      ['third', 'app2']
    )
  } finally {
    resetStores()
    db.close()
  }
})

test('分组层级边界、移动防环与深度、同级重名、删除上移/冲突回滚且不删除会话', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const chain = []
    let parentId = null
    for (let i = 1; i <= 8; i += 1) {
      const g = saveSessionGroup({ parentId, name: `L${i}` })
      chain.push(g)
      parentId = g.id
    }
    assert.throws(() => saveSessionGroup({ parentId: chain[7].id, name: 'L9' }), /最多嵌套 8 层/)
    // Moving a subtree deeper than 8 levels is rejected.
    const otherRoot = saveSessionGroup({ name: 'OtherRoot' })
    assert.throws(
      () => moveSessionGroup({ id: chain[0].id, targetParentId: otherRoot.id, beforeId: null }),
      /最多嵌套 8 层/
    )
    // Moving into self/descendant is rejected.
    assert.throws(
      () => moveSessionGroup({ id: chain[0].id, targetParentId: chain[0].id, beforeId: null }),
      /自身/
    )
    assert.throws(
      () => moveSessionGroup({ id: chain[0].id, targetParentId: chain[2].id, beforeId: null }),
      /子分组内/
    )
    // Sibling reorder via beforeId.
    const sibA = saveSessionGroup({ name: 'SibA' })
    const sibB = saveSessionGroup({ name: 'SibB' })
    moveSessionGroup({ id: sibB.id, targetParentId: null, beforeId: sibA.id })
    const roots = listSessionGroups(db).filter((g) => g.parentId === null).map((g) => g.name)
    assert.ok(roots.indexOf('SibB') < roots.indexOf('SibA'))
    // Sibling name conflict on move.
    const parentA = saveSessionGroup({ name: 'ParentA' })
    const childX = saveSessionGroup({ name: 'DupName', parentId: parentA.id })
    const parentB = saveSessionGroup({ name: 'ParentB' })
    saveSessionGroup({ name: 'DupName', parentId: parentB.id })
    assert.throws(
      () => moveSessionGroup({ id: childX.id, targetParentId: parentB.id, beforeId: null }),
      /同名/
    )

    // Deletion: direct sessions append to ungrouped in order; direct child groups lift one level.
    const delParent = saveSessionGroup({ name: 'DeleteMe' })
    const grand = saveSessionGroup({ name: 'Grand', parentId: delParent.id })
    const childKeep = saveSessionGroup({ name: 'ChildKeep', parentId: delParent.id })
    const childChild = saveSessionGroup({ name: 'ChildChild', parentId: childKeep.id })
    const mk = async (name, groupId) => {
      const rec = await saveSession(
        validateSessionInput(
          {
            name,
            type: 'ssh',
            host: '10.0.0.5',
            port: 22,
            username: 'u',
            authType: 'password',
            keyPath: null,
            password: 'pw',
            groupId
          },
          db
        ),
        db
      )
      return rec
    }
    const u1 = await mk('u1', null)
    const d1 = await mk('d1', delParent.id)
    const d2 = await mk('d2', delParent.id)
    // Reverse sort order explicitly to verify original order preservation.
    moveSession({ id: d2.id, targetGroupId: delParent.id, beforeId: d1.id }, db)
    savePortForward(
      { sessionId: d1.id, type: 'dynamic', bindPort: 1080, bindHost: '127.0.0.1' },
      db
    )
    db.prepare(
      'INSERT INTO mcp_session_grants (session_id, enabled, expires_at, updated_at) VALUES (?, 1, NULL, ?)'
    ).run(d1.id, '2026-01-01T00:00:00.000Z')

    const result = deleteSessionGroup(delParent.id, db)
    assert.equal(result.movedSessions, 2)
    assert.equal(result.movedGroups, 2)
    assert.equal(listSessionGroups(db).some((g) => g.id === delParent.id), false)
    const ungroupedNames = listSessions(db).filter((s) => s.groupId === null).map((s) => s.name)
    assert.deepEqual(ungroupedNames, ['u1', 'd2', 'd1'])
    const lifted = listSessionGroups(db).find((g) => g.id === grand.id)
    assert.equal(lifted.parentId, null)
    const keep = listSessionGroups(db).find((g) => g.id === childKeep.id)
    assert.equal(keep.parentId, null)
    const stillNested = listSessionGroups(db).find((g) => g.id === childChild.id)
    assert.equal(stillNested.parentId, childKeep.id)
    assert.equal(listSessions(db).length, 3)
    assert.equal(listPortForwards(d1.id, db).length, 1)
    assert.equal(sessionHasMcpGrant(d1.id, db), true)
    assert.ok(Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(d1.id).ciphertext).length > 0)
    assert.equal(u1.id.length > 0, true)

    // Conflict rollback: lifting a child with a same-name sibling fails atomically.
    const rootP = saveSessionGroup({ name: 'ConflictParent' })
    const del2 = saveSessionGroup({ name: 'Del2', parentId: rootP.id })
    const clash = saveSessionGroup({ name: 'Clash', parentId: del2.id })
    saveSessionGroup({ name: 'Clash', parentId: rootP.id })
    const victim = await mk('victim', del2.id)
    assert.throws(() => deleteSessionGroup(del2.id, db), /重名/)
    assert.ok(listSessionGroups(db).some((g) => g.id === del2.id))
    assert.equal(listSessionGroups(db).find((g) => g.id === clash.id).parentId, del2.id)
    assert.equal(listSessions(db).find((s) => s.id === victim.id).groupId, del2.id)
  } finally {
    resetStores()
    db.close()
  }
})

test('跨协议切换依赖保护与 RDP 配置读取/损坏标记', async () => {
  const db = createDb()
  let active = false
  configureStores(db, () => active)
  try {
    const rdpInput = (overrides = {}) => ({
      name: 'win',
      type: 'rdp',
      host: '10.0.0.9',
      port: 3389,
      username: 'ops',
      authType: 'password',
      keyPath: null,
      ...overrides
    })
    const valid = validateSessionInput(
      { ...rdpInput(), rdpOptions: { displayMode: 'fullscreen', multiMonitor: true, width: 1920, height: 1080, clipboard: false, drives: ['d'], audio: 'off', performance: 'lowBandwidth' } },
      db
    )
    assert.equal(valid.rdpOptions.width, null)
    assert.deepEqual(valid.rdpOptions.drives, ['D'])
    assert.throws(() => validateSessionInput(rdpInput({ host: '10.0.0.9:3389' }), db), /RDP/)
    assert.throws(() => validateSessionInput(rdpInput({ username: 'a\nb' }), db), /控制字符/)
    assert.throws(() => validateSessionInput(rdpInput({ port: 70000 }), db), /端口/)
    const rdpSaved = await saveSession(valid, db)
    assert.equal(rdpSaved.rdpOptions.displayMode, 'fullscreen')
    assert.equal(rdpSaved.rdpOptions.multiMonitor, true)
    assert.equal(rdpSaved.rdpOptions.width, null)
    assert.equal(rdpSaved.hasSecret, false)

    // Corrupted stored options read as safe defaults with a flag.
    db.prepare('UPDATE sessions SET rdp_options_json = ? WHERE id = ?').run('{broken', rdpSaved.id)
    const corrupted = listSessions(db).find((s) => s.id === rdpSaved.id)
    assert.equal(corrupted.rdpOptionsCorrupted, true)
    assert.deepEqual(corrupted.rdpOptions, DEFAULT_RDP_OPTIONS)

    // SSH -> RDP blocked when active, used as jump, has forward or grant.
    const ssh = await saveSession(
      validateSessionInput(
        {
          name: 'ssh-dep',
          type: 'ssh',
          host: '10.0.0.5',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          password: 'pw'
        },
        db
      ),
      db
    )
    const switchToRdp = () =>
      saveSession(
        validateSessionInput(
          {
            id: ssh.id,
            name: 'ssh-dep',
            type: 'rdp',
            host: '10.0.0.5',
            port: 3389,
            username: '',
            authType: 'password',
            keyPath: null,
            rdpOptions: cloneDefaultRdpOptions()
          },
          db
        ),
        db
      )
    active = true
    await assert.rejects(switchToRdp, /无法切换为 RDP/)
    active = false
    // Used as jump host.
    const dependent = await saveSession(
      validateSessionInput(
        {
          name: 'dependent',
          type: 'ssh',
          host: '10.0.0.6',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          jumpSessionId: ssh.id
        },
        db
      ),
      db
    )
    await assert.rejects(switchToRdp, /无法切换为 RDP/)
    deleteSession(dependent.id, db)
    // Port forward dependency.
    const pf = savePortForward(
      { sessionId: ssh.id, type: 'dynamic', bindPort: 1080, bindHost: '127.0.0.1' },
      db
    )
    await assert.rejects(switchToRdp, /无法切换为 RDP/)
    db.prepare('DELETE FROM port_forwards WHERE id = ?').run(pf.id)
    // MCP grant dependency.
    db.prepare(
      'INSERT INTO mcp_session_grants (session_id, enabled, expires_at, updated_at) VALUES (?, 1, NULL, ?)'
    ).run(ssh.id, '2026-01-01T00:00:00.000Z')
    await assert.rejects(switchToRdp, /无法切换为 RDP/)
    db.prepare('DELETE FROM mcp_session_grants WHERE session_id = ?').run(ssh.id)
    // With no dependencies the switch is allowed.
    const switched = await switchToRdp()
    assert.equal(switched.type, 'rdp')
    assert.equal(switched.rdpOptions.displayMode, 'window')
  } finally {
    resetStores()
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* 5. Tree, filters, recents, copy helper                             */
/* ------------------------------------------------------------------ */

test('Exec 与 Agent 只在激活新 SSH 会话时跟随，刷新列表保留手选主机', () => {
  const a = { id: 'a', type: 'ssh' }
  const b = { id: 'b', type: 'ssh' }
  const desktop = { id: 'desk', type: 'rdp' }
  const sessions = [desktop, a, b]
  assert.equal(resolveSshTarget([], null, null), null)
  assert.equal(resolveSshTarget(sessions, null, null), 'a')
  assert.equal(resolveSshTarget(sessions, null, 'b'), 'b')
  assert.equal(resolveSshTarget([b, desktop, a], 'a', null), 'a')
  assert.equal(resolveSshTarget(sessions, 'a', 'desk'), 'a')
  assert.equal(resolveSshTarget(sessions, 'a', 'b'), 'b')
})

test('Exec 与 Agent 的目标被删除或改为 RDP 时不把待发操作交给其他主机', () => {
  const b = { id: 'b', type: 'ssh' }
  assert.equal(resolveSshTarget([b], 'a', null), '')
  assert.equal(resolveSshTarget([{ id: 'a', type: 'rdp' }, b], 'a', null), '')
  assert.equal(resolveSshTarget([b], '', null), '')
  assert.equal(resolveSshTarget([b], '', 'b'), 'b')
})

test('会话树、过滤搜索、最近使用、收藏与复制配置', () => {
  const groups = [
    { id: 'g1', parentId: null, name: 'Prod', sortOrder: 0 },
    { id: 'g2', parentId: 'g1', name: 'Web', sortOrder: 1 },
    { id: 'g3', parentId: 'g1', name: 'DB', sortOrder: 0 },
    { id: 'g4', parentId: null, name: 'Lab', sortOrder: 1 }
  ]
  const mk = (id, name, groupId, sortOrder, extra = {}) => ({
    id,
    name,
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
    groupId,
    sortOrder,
    isFavorite: false,
    lastUsedAt: null,
    note: '',
    tags: [],
    color: null,
    rdpOptions: null,
    ...extra
  })
  const sessions = [
    mk('s1', 'app', 'g2', 1, { isFavorite: true, lastUsedAt: '2026-02-01T00:00:00.000Z', tags: ['ProdTag'] }),
    mk('s2', 'db', 'g3', 0, { note: 'Primary database', lastUsedAt: '2026-02-03T00:00:00.000Z' }),
    mk('s3', 'jump', 'g1', 0, { lastUsedAt: '2026-02-02T00:00:00.000Z' }),
    mk('s4', 'rdp-win', null, 0, { type: 'rdp', host: '10.0.0.9', rdpOptions: { ...cloneDefaultRdpOptions(), drives: ['C'], clipboard: true } }),
    mk('s5', 'lab', 'g4', 0, { isFavorite: true }),
    mk('s6', 'alpha', null, 1, { lastUsedAt: '2026-02-03T00:00:00.000Z' })
  ]
  const tree = buildSessionTree(groups, sessions)
  assert.deepEqual(tree.roots.map((r) => r.group.name), ['Prod', 'Lab'])
  // Subgroups come before direct sessions; siblings sort by sortOrder then id.
  const prod = tree.roots[0]
  assert.deepEqual(prod.children.map((c) => c.group.name), ['DB', 'Web'])
  assert.deepEqual(prod.sessions.map((s) => s.name), ['jump'])
  assert.deepEqual(tree.ungrouped.map((s) => s.name), ['rdp-win', 'alpha'])

  const baseFilter = { query: '', protocol: 'all', connectedOnly: false, connectionStates: {} }
  assert.equal(filterSessionTree(tree, groups, baseFilter).matched.length, 6)
  // Search covers name, address, username, group path, note and tags case-insensitively.
  assert.deepEqual(
    filterSessionTree(tree, groups, { ...baseFilter, query: 'prod / web' }).matched.map((s) => s.id),
    ['s1']
  )
  assert.deepEqual(
    filterSessionTree(tree, groups, { ...baseFilter, query: 'prodtag' }).matched.map((s) => s.id),
    ['s1']
  )
  assert.deepEqual(
    filterSessionTree(tree, groups, { ...baseFilter, query: 'primary DATABASE' }).matched.map((s) => s.id),
    ['s2']
  )
  assert.deepEqual(
    filterSessionTree(tree, groups, { ...baseFilter, query: '10.0.0.5' }).matched.length,
    5
  )
  const pruned = filterSessionTree(tree, groups, { ...baseFilter, query: 'app' })
  assert.equal(pruned.tree.roots.length, 1)
  assert.equal(pruned.tree.roots[0].group.name, 'Prod')
  assert.deepEqual(pruned.tree.roots[0].children.map((c) => c.group.name), ['Web'])
  assert.equal(pruned.tree.ungrouped.length, 0)
  // Protocol and connected filters: RDP never counts as connected.
  assert.deepEqual(
    filterSessionTree(tree, groups, { ...baseFilter, protocol: 'rdp' }).matched.map((s) => s.id),
    ['s4']
  )
  assert.deepEqual(
    filterSessionTree(tree, groups, {
      ...baseFilter,
      connectedOnly: true,
      connectionStates: { s1: 'connected', s4: 'connected', s5: 'connected' }
    }).matched.map((s) => s.id).sort(),
    ['s1', 's5']
  )
  assert.equal(
    filterSessionTree(tree, groups, {
      ...baseFilter,
      protocol: 'rdp',
      connectedOnly: true,
      connectionStates: { s4: 'connected' }
    }).matched.length,
    0
  )
  // Tree object used by UI is untouched after filtering (restoring collapse state).
  assert.equal(tree.roots.length, 2)

  assert.deepEqual(getFavoriteSessions(sessions).map((s) => s.id), ['s1', 's5'])
  const recent = getRecentSessions(
    [
      ...sessions,
      mk('s7', 'invalid-time', null, 2, { lastUsedAt: 'not-a-date' }),
      ...Array.from({ length: 12 }, (_, i) =>
        mk(`extra-${i}`, `extra-${i}`, null, i + 10, {
          lastUsedAt: new Date(Date.parse('2025-01-01T00:00:00.000Z') + i * 1000).toISOString()
        })
      )
    ],
    10
  )
  assert.equal(recent.length, 10)
  assert.deepEqual(recent.slice(0, 3).map((s) => s.id), ['s2', 's6', 's3'])
  assert.ok(!recent.some((s) => s.id === 's7'))

  const rdp = sessions.find((s) => s.id === 's4')
  const copy = buildCopySessionInput(rdp, suggestCopyName(rdp.name, sessions.map((s) => s.name)))
  assert.equal(copy.id, undefined)
  assert.equal(copy.name, 'rdp-win (副本)')
  assert.deepEqual(copy.rdpOptions.drives, [])
  assert.equal(copy.rdpOptions.clipboard, false)
  assert.equal(copy.password, '')
  assert.equal(copy.proxyPassword, '')
  assert.equal(copy.clearProxySecret, false)
  assert.equal(copy.lastUsedAt, undefined)
  assert.equal(copy.sortOrder, undefined)
  assert.equal(copy.isFavorite, false)
  const sshCopy = buildCopySessionInput(
    { ...sessions[0], proxyType: 'socks5', proxyHost: '127.0.0.1', proxyPort: 1080, proxyUsername: 'pu' },
    suggestCopyName('app', ['app', 'app (副本)'])
  )
  assert.equal(sshCopy.name, 'app (副本 2)')
  assert.equal(sshCopy.password, '')
  assert.equal(sshCopy.proxyPassword, '')
  assert.equal(sshCopy.proxyUsername, 'pu')
  assert.equal(sshCopy.hasSecret, undefined)
  assert.equal(sshCopy.hasProxySecret, undefined)
})

/* ------------------------------------------------------------------ */
/* 6. Export / import v1 extended schema with real stores              */
/* ------------------------------------------------------------------ */

function makeTransferDeps(db) {
  return {
    listSessions: () => listSessions(db),
    saveSession: (input) => saveSession(validateSessionInput(input, db), db),
    savePortForward: (input) => savePortForward(input, db),
    listSessionGroups: () => listSessionGroups(db),
    saveSessionGroup: (input) => saveSessionGroup(input, db),
    pruneEmptyImportedGroups: (ids) => pruneEmptyImportedGroups(ids, db),
    hasMcpGrant: (sessionId) => sessionHasMcpGrant(sessionId, db),
    arrangeSessionOrder: (entries) => assignImportedSessionOrder(entries, db)
  }
}

async function seedExportDb(db) {
  const prod = saveSessionGroup({ name: 'Prod' }, db)
  const web = saveSessionGroup({ name: 'Web', parentId: prod.id }, db)
  const lab = saveSessionGroup({ name: 'Lab' }, db)
  const mk = async (input) => saveSession(validateSessionInput(input, db), db)
  const jump = await mk({
    name: 'bastion',
    type: 'ssh',
    host: '10.0.0.1',
    port: 22,
    username: 'ops',
    authType: 'password',
    keyPath: null,
    password: 'JUMP-SECRET',
    groupId: web.id,
    isFavorite: true,
    note: 'jump note',
    tags: ['edge'],
    color: 'amber'
  })
  // Insert directly into secrets to simulate encrypted ciphertext without exporting it.
  db.prepare('UPDATE secrets SET ciphertext = ? WHERE session_id = ?').run(
    Buffer.from('LEAK-SECRET-MARKER'),
    jump.id
  )
  const app = await mk({
    name: 'app',
    type: 'ssh',
    host: '10.0.0.2',
    port: 22,
    username: 'ops',
    authType: 'password',
    keyPath: null,
    password: 'APP-SECRET',
    jumpSessionId: jump.id,
    groupId: web.id,
    isFavorite: false,
    note: 'app note',
    tags: ['web', 'prod'],
    color: 'green'
  })
  const win = await mk({
    name: 'win',
    type: 'rdp',
    host: '10.0.0.9',
    port: 3389,
    username: 'DOMAIN\\ops',
    authType: 'password',
    keyPath: null,
    groupId: lab.id,
    isFavorite: true,
    note: 'rdp note',
    tags: ['desktop'],
    color: 'purple',
    rdpOptions: {
      displayMode: 'window',
      multiMonitor: false,
      width: 1600,
      height: 900,
      clipboard: true,
      drives: ['D', 'E'],
      audio: 'remote',
      performance: 'lowBandwidth'
    }
  })
  const labSession = await mk({
    name: 'lab-ssh',
    type: 'ssh',
    host: '10.0.0.3',
    port: 22,
    username: 'ops',
    authType: 'key',
    keyPath: 'C:\\keys\\lab.pem',
    groupId: lab.id,
    tags: [],
    note: ''
  })
  savePortForward(
    { sessionId: app.id, name: 'db', type: 'local', bindHost: '127.0.0.1', bindPort: 13306, targetHost: '10.0.0.2', targetPort: 3306, autoStart: true },
    db
  )
  db.prepare(
    'INSERT INTO mcp_session_grants (session_id, enabled, expires_at, updated_at) VALUES (?, 1, NULL, ?)'
  ).run(app.id, '2026-01-01T00:00:00.000Z')
  db.prepare('UPDATE sessions SET last_used_at = ? WHERE id = ?').run('2026-02-01T00:00:00.000Z', app.id)
  return { prod, web, lab, jump, app, win, labSession }
}

test('新版 v1 导出：分组路径/相对顺序/元数据/可移植 RDP 选项与脱敏，备注默认不导出', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const seeded = await seedExportDb(db)
    const sessions = listSessions(db)
    const groups = listSessionGroups(db)
    const forwards = listPortForwards(undefined, db)
    const { payload } = buildSessionExportPayload({
      sessions,
      groups,
      portForwards: forwards,
      appVersion: '0.1.0'
    })
    const json = JSON.stringify(payload)
    assert.equal(payload.schemaVersion, 1)
    assert.ok(!json.includes('LEAK'))
    assert.ok(!json.includes('SECRET'))
    assert.ok(!json.includes('ciphertext'))
    assert.ok(!json.includes('lastUsedAt'))
    assert.ok(!json.includes('MCP'))
    assert.ok(!json.includes('jump note'))
    assert.ok(!json.includes('app note'))
    assert.ok(!json.includes('rdp note'))
    const allowedKeys = new Set([
      'exportKey', 'name', 'type', 'host', 'port', 'username', 'authType', 'keyPath',
      'jumpExportKey', 'proxyType', 'proxyHost', 'proxyPort', 'proxyUsername', 'portForwards',
      'groupPath', 'groupOrder', 'isFavorite', 'tags', 'color', 'rdpOptions'
    ])
    for (const exported of payload.sessions) {
      for (const key of Object.keys(exported)) {
        assert.ok(allowedKeys.has(key), `unexpected export field ${key}`)
      }
    }
    const jumpExport = payload.sessions.find((s) => s.name === 'bastion')
    const appExport = payload.sessions.find((s) => s.name === 'app')
    const winExport = payload.sessions.find((s) => s.name === 'win')
    const labExport = payload.sessions.find((s) => s.name === 'lab-ssh')
    assert.deepEqual(jumpExport.groupPath, ['Prod', 'Web'])
    assert.deepEqual(appExport.groupPath, ['Prod', 'Web'])
    assert.equal(appExport.jumpExportKey, jumpExport.exportKey)
    assert.equal(appExport.isFavorite, false)
    assert.deepEqual(appExport.tags, ['web', 'prod'])
    assert.equal(appExport.color, 'green')
    assert.equal(jumpExport.isFavorite, true)
    assert.equal(jumpExport.color, 'amber')
    assert.equal(labExport.color, null)
    assert.equal(labExport.authType, 'key')
    assert.equal(labExport.keyPath, 'C:\\keys\\lab.pem')
    assert.deepEqual(winExport.groupPath, ['Lab'])
    assert.deepEqual(winExport.rdpOptions.drives, [])
    assert.equal(winExport.rdpOptions.clipboard, false)
    assert.equal(winExport.rdpOptions.width, 1600)
    assert.equal(winExport.rdpOptions.audio, 'remote')
    assert.equal(winExport.rdpOptions.performance, 'lowBandwidth')
    // groupOrder is relative at each path depth.
    assert.ok(Array.isArray(appExport.groupOrder))
    assert.equal(appExport.groupOrder.length, 2)
    // Notes are opt-in.
    const withNotes = buildSessionExportPayload({
      sessions,
      groups,
      portForwards: forwards,
      appVersion: '0.1.0',
      includeNotes: true
    })
    assert.equal(withNotes.payload.sessions.find((s) => s.name === 'bastion').note, 'jump note')
    // Selected subset keeps ancestor paths and relative session order.
    const partial = buildSessionExportPayload({
      sessions,
      groups,
      portForwards: forwards,
      selectedIds: [seeded.app.id],
      appVersion: '0.1.0'
    })
    assert.equal(partial.payload.sessions.length, 1)
    assert.deepEqual(partial.payload.sessions[0].groupPath, ['Prod', 'Web'])
    assert.ok(partial.warnings.some((w) => w.includes('跳板机不在导出范围')))
  } finally {
    resetStores()
    db.close()
  }
})

test('新版 v1 导入：分组路径创建/复用、跳板依赖下的相对顺序、可移植选项与不启用本地共享', async () => {
  const source = createDb()
  const target = createDb()
  configureStores(source)
  try {
    const seeded = await seedExportDb(source)
    const { payload } = buildSessionExportPayload({
      sessions: listSessions(source),
      groups: listSessionGroups(source),
      portForwards: listPortForwards(undefined, source),
      includeNotes: true,
      appVersion: '0.1.0'
    })
    // Ensure app appears before bastion in export order to verify ordering after topo create.
    const appIdx = payload.sessions.findIndex((s) => s.name === 'app')
    const jumpIdx = payload.sessions.findIndex((s) => s.name === 'bastion')
    if (appIdx > jumpIdx) {
      const [item] = payload.sessions.splice(appIdx, 1)
      payload.sessions.splice(jumpIdx, 0, item)
    }
    // Verify drives/clipboard are not present even if tampered into file.
    const win = payload.sessions.find((s) => s.name === 'win')
    win.rdpOptions = { ...win.rdpOptions, drives: ['C', 'D'], clipboard: true }

    configureStores(target)
    const preview = parseSessionImportJson(JSON.stringify(payload), {
      filePath: 'm5.json',
      existingSessions: listSessions(target),
      groups: listSessionGroups(target)
    })
    assert.equal(preview.candidates.length, payload.sessions.length)
    assert.ok(preview.candidates.every((c) => c.conflictWithSessionId === null))
    const result = await commitSessionImport(
      {
        candidates: preview.candidates,
        selectedKeys: preview.candidates.map((c) => c.exportKey),
        conflictMode: 'skip'
      },
      makeTransferDeps(target)
    )
    assert.equal(result.created, payload.sessions.length)
    assert.equal(result.failed, 0)
    assert.ok(result.groupsCreated >= 3)

    const groups = listSessionGroups(target)
    const prod = groups.find((g) => g.parentId === null && g.name === 'Prod')
    const web = groups.find((g) => g.parentId === prod?.id && g.name === 'Web')
    const lab = groups.find((g) => g.parentId === null && g.name === 'Lab')
    assert.ok(prod && web && lab)
    const sessions = listSessions(target)
    const jump = sessions.find((s) => s.name === 'bastion')
    const app = sessions.find((s) => s.name === 'app')
    const winRec = sessions.find((s) => s.name === 'win')
    assert.equal(app.jumpSessionId, jump.id)
    assert.equal(app.groupId, web.id)
    assert.equal(jump.groupId, web.id)
    assert.equal(winRec.groupId, lab.id)
    // App exported before bastion but jump dependency is created first; relative display order preserved.
    const sameGroupOrder = sessions
      .filter((s) => s.groupId === web.id)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((s) => s.name)
    assert.ok(sameGroupOrder.indexOf('app') < sameGroupOrder.indexOf('bastion'))
    // Imported RDP options never enable local sharing.
    assert.deepEqual(winRec.rdpOptions.drives, [])
    assert.equal(winRec.rdpOptions.clipboard, false)
    assert.equal(winRec.rdpOptions.width, 1600)
    assert.equal(winRec.rdpOptions.performance, 'lowBandwidth')
    // Notes/tags/color/favorite imported from new file.
    assert.equal(jump.note, 'jump note')
    assert.equal(jump.isFavorite, true)
    assert.equal(jump.color, 'amber')
    assert.deepEqual(app.tags, ['web', 'prod'])
    assert.equal(app.lastUsedAt, null)
    assert.equal(app.hasSecret, false)
    assert.equal(sessionHasMcpGrant(app.id, target), false)

    // Importing into a DB with existing groups reuses paths and leaves unrelated order intact.
    const target2 = createDb()
    configureStores(target2)
    const existingGroup = saveSessionGroup({ name: 'Prod' }, target2)
    const unrelated = await saveSession(
      validateSessionInput(
        {
          name: 'existing-prod',
          type: 'ssh',
          host: '10.0.0.50',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          groupId: existingGroup.id
        },
        target2
      ),
      target2
    )
    const preview2 = parseSessionImportJson(JSON.stringify(payload), {
      filePath: 'm5.json',
      existingSessions: listSessions(target2),
      groups: listSessionGroups(target2)
    })
    const res2 = await commitSessionImport(
      {
        candidates: preview2.candidates,
        selectedKeys: preview2.candidates.map((c) => c.exportKey),
        conflictMode: 'skip'
      },
      makeTransferDeps(target2)
    )
    assert.equal(res2.created, payload.sessions.length)
    const groups2 = listSessionGroups(target2)
    assert.equal(groups2.filter((g) => g.parentId === null && g.name === 'Prod').length, 1)
    const prod2 = groups2.find((g) => g.parentId === null && g.name === 'Prod')
    const web2 = groups2.find((g) => g.parentId === prod2.id && g.name === 'Web')
    assert.ok(web2)
    const sessions2 = listSessions(target2).filter((s) => s.groupId === prod2.id)
    assert.equal(sessions2.length, 1)
    assert.equal(sessions2[0].id, unrelated.id)
    assert.equal(sessions2[0].sortOrder, 0)
    assert.ok(listSessions(target2).filter((s) => s.groupId === web2.id).some((s) => s.name === 'bastion'))
    target2.close()
  } finally {
    resetStores()
    source.close()
    target.close()
  }
})

test('导入冲突：同名歧义不自动选中、跨协议不覆盖、身份变化继承保护、旧文件覆盖保留缺省字段', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const groupA = saveSessionGroup({ name: 'A' }, db)
    const groupB = saveSessionGroup({ name: 'B' }, db)
    const mkExisting = async (input) => saveSession(validateSessionInput(input, db), db)
    const dupA = await mkExisting({
      name: 'dup',
      type: 'ssh',
      host: '10.0.0.1',
      port: 22,
      username: 'u',
      authType: 'password',
      keyPath: null,
      password: 'PW-A',
      groupId: groupA.id,
      isFavorite: true,
      note: 'keep note',
      tags: ['keep'],
      color: 'red'
    })
    const dupB = await mkExisting({
      name: 'dup',
      type: 'ssh',
      host: '10.0.0.2',
      port: 22,
      username: 'u',
      authType: 'password',
      keyPath: null,
      groupId: groupB.id
    })

    // Old-format file (no groupPath) matching multiple existing names -> ambiguous.
    const oldPayload = {
      schemaVersion: 1,
      exportedAt: '',
      appVersion: 'test',
      sessions: [
        {
          exportKey: 'k-dup',
          name: 'dup',
          type: 'ssh',
          host: '10.0.0.1',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          jumpExportKey: null,
          proxyType: 'none',
          proxyHost: '',
          proxyPort: 0,
          proxyUsername: '',
          portForwards: []
        },
        {
          exportKey: 'k-app',
          name: 'app-child',
          type: 'ssh',
          host: '10.0.0.3',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          jumpExportKey: 'k-dup',
          proxyType: 'none',
          proxyHost: '',
          proxyPort: 0,
          proxyUsername: '',
          portForwards: []
        }
      ]
    }
    const preview = parseSessionImportJson(JSON.stringify(oldPayload), {
      filePath: 'old.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    const dupCandidate = preview.candidates.find((c) => c.name === 'dup')
    assert.equal(dupCandidate.conflictWithSessionId, null)
    assert.equal(dupCandidate.conflictAmbiguous, true)
    assert.deepEqual(dupCandidate.conflictCandidateIds.sort(), [dupA.id, dupB.id].sort())
    assert.ok(dupCandidate.warnings.some((w) => w.includes('多个同名会话')))

    // Skip mode: ambiguous item skipped, downstream jump not silently mapped to either host.
    const skipRes = await commitSessionImport(
      {
        candidates: preview.candidates,
        selectedKeys: preview.candidates.map((c) => c.exportKey),
        conflictMode: 'skip'
      },
      makeTransferDeps(db)
    )
    assert.equal(skipRes.skipped, 1)
    assert.equal(skipRes.created, 0)
    assert.equal(skipRes.failed, 1)
    assert.ok(!listSessions(db).some((s) => s.name === 'app-child'))
    assert.ok(skipRes.warnings.some((w) => w.includes('跳板机会话未能导入')))
    // Existing records untouched.
    assert.equal(listSessions(db).find((s) => s.id === dupA.id).groupId, groupA.id)
    assert.equal(listSessions(db).find((s) => s.id === dupB.id).groupId, groupB.id)

    // Duplicate mode creates a new copy without touching originals.
    const dupRes = await commitSessionImport(
      {
        candidates: preview.candidates,
        selectedKeys: [dupCandidate.exportKey],
        conflictMode: 'duplicate'
      },
      makeTransferDeps(db)
    )
    assert.equal(dupRes.created, 1)
    assert.ok(listSessions(db).some((s) => s.name === 'dup (2)'))
    // Overwrite mode rejects ambiguous targets without modifying originals.
    const owRes = await commitSessionImport(
      {
        candidates: preview.candidates,
        selectedKeys: [dupCandidate.exportKey],
        conflictMode: 'overwrite'
      },
      makeTransferDeps(db)
    )
    assert.equal(owRes.failed, 1)
    assert.equal(owRes.updated, 0)
    assert.equal(listSessions(db).find((s) => s.id === dupA.id).host, '10.0.0.1')

    // New file with groupPath disambiguates by full path + name.
    const pathPayload = {
      schemaVersion: 1,
      exportedAt: '',
      appVersion: 'test',
      sessions: [
        {
          ...oldPayload.sessions[0],
          exportKey: 'path-dup',
          host: '10.0.0.9',
          groupPath: ['B']
        }
      ]
    }
    const pathPreview = parseSessionImportJson(JSON.stringify(pathPayload), {
      filePath: 'new.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    assert.equal(pathPreview.candidates[0].conflictWithSessionId, dupB.id)
    assert.equal(pathPreview.candidates[0].conflictAmbiguous, undefined)

    // Cross-protocol overwrite is rejected (existing SSH vs imported RDP with same name).
    const rdpPayload = {
      schemaVersion: 1,
      exportedAt: '',
      appVersion: 'test',
      sessions: [
        {
          ...oldPayload.sessions[0],
          exportKey: 'rdp-dup',
          type: 'rdp',
          host: '10.0.0.1',
          port: 3389,
          rdpOptions: cloneDefaultRdpOptions()
        }
      ]
    }
    const rdpPreview = parseSessionImportJson(JSON.stringify(rdpPayload), {
      filePath: 'rdp.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    // Preview is ambiguous by name; add groupPath A to target dupA uniquely.
    rdpPayload.sessions[0].groupPath = ['A']
    const rdpPreview2 = parseSessionImportJson(JSON.stringify(rdpPayload), {
      filePath: 'rdp.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    assert.equal(rdpPreview2.candidates[0].conflictWithSessionId, dupA.id)
    const crossRes = await commitSessionImport(
      {
        candidates: rdpPreview2.candidates,
        selectedKeys: rdpPreview2.candidates.map((c) => c.exportKey),
        conflictMode: 'overwrite'
      },
      makeTransferDeps(db)
    )
    assert.equal(crossRes.failed, 1)
    assert.ok(crossRes.warnings.some((w) => w.includes('协议不同')))
    assert.equal(listSessions(db).find((s) => s.id === dupA.id).type, 'ssh')

    // Identity change with stored credential is rejected; original secret stays.
    const identPayload = {
      schemaVersion: 1,
      exportedAt: '',
      appVersion: 'test',
      sessions: [
        {
          ...oldPayload.sessions[0],
          exportKey: 'ident',
          name: 'dup',
          host: '10.0.0.99',
          groupPath: ['A']
        }
      ]
    }
    const identPreview = parseSessionImportJson(JSON.stringify(identPayload), {
      filePath: 'ident.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    const identRes = await commitSessionImport(
      {
        candidates: identPreview.candidates,
        selectedKeys: identPreview.candidates.map((c) => c.exportKey),
        conflictMode: 'overwrite'
      },
      makeTransferDeps(db)
    )
    assert.equal(identRes.failed, 1)
    assert.ok(identRes.warnings.some((w) => w.includes('可能继承凭据或授权')))
    assert.equal(listSessions(db).find((s) => s.id === dupA.id).host, '10.0.0.1')
    assert.equal(
      Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(dupA.id).ciphertext).toString(),
      'enc:PW-A'
    )

    // Preview target changed between preview and commit -> abort requiring re-preview.
    const stalePreview = parseSessionImportJson(
      JSON.stringify({
        ...identPayload,
        sessions: [{ ...identPayload.sessions[0], host: '10.0.0.1' }]
      }),
      { filePath: 'same.json', existingSessions: listSessions(db), groups: listSessionGroups(db) }
    )
    // Add another candidate/session state change: preview points at dupA, then commit target is deleted.
    const previewTarget = stalePreview.candidates[0]
    // Remove dupA after preview to force target disappearance.
    deleteSession(dupA.id, db)
    const staleRes = await commitSessionImport(
      {
        candidates: [previewTarget],
        selectedKeys: [previewTarget.exportKey],
        conflictMode: 'overwrite'
      },
      makeTransferDeps(db)
    )
    assert.equal(staleRes.failed, 1)
    assert.ok(staleRes.warnings.some((w) => w.includes('重新预览')))

    // Old v1 overwrite preserves missing metadata/group/note/favorite/color/RDP options.
    const preserveSession = await mkExisting({
      name: 'preserve',
      type: 'ssh',
      host: '10.0.0.7',
      port: 22,
      username: 'u',
      authType: 'password',
      keyPath: null,
      password: 'KEEP',
      groupId: groupA.id,
      isFavorite: true,
      note: 'keep note',
      tags: ['keep'],
      color: 'red'
    })
    const oldFile = {
      schemaVersion: 1,
      exportedAt: '',
      appVersion: 'old',
      sessions: [
        {
          exportKey: 'preserve',
          name: 'preserve',
          type: 'ssh',
          host: '10.0.0.7',
          port: 22,
          username: 'u',
          authType: 'password',
          keyPath: null,
          jumpExportKey: null,
          proxyType: 'none',
          proxyHost: '',
          proxyPort: 0,
          proxyUsername: '',
          portForwards: []
        }
      ]
    }
    const oldPreview = parseSessionImportJson(JSON.stringify(oldFile), {
      filePath: 'old.json',
      existingSessions: listSessions(db),
      groups: listSessionGroups(db)
    })
    const oldRes = await commitSessionImport(
      {
        candidates: oldPreview.candidates,
        selectedKeys: ['preserve'],
        conflictMode: 'overwrite'
      },
      makeTransferDeps(db)
    )
    assert.equal(oldRes.updated, 1)
    const preserved = listSessions(db).find((s) => s.id === preserveSession.id)
    assert.equal(preserved.groupId, groupA.id)
    assert.equal(preserved.isFavorite, true)
    assert.equal(preserved.note, 'keep note')
    assert.deepEqual(preserved.tags, ['keep'])
    assert.equal(preserved.color, 'red')
    assert.equal(
      Buffer.from(db.prepare('SELECT ciphertext FROM secrets WHERE session_id = ?').get(preserved.id).ciphertext).toString(),
      'enc:KEEP'
    )
  } finally {
    resetStores()
    db.close()
  }
})

test('RDP 临时目录：启动清理仅处理自有文件，拒绝目录链接与同步启动失败', async () => {
  const fx = createLauncherFixture()
  try {
    const name = `rt-${'a'.repeat(32)}.rdp`
    const owned = path.join(fx.baseDir, name)
    const other = path.join(fx.baseDir, `rt-${'b'.repeat(16)}.rdp`)
    const old = new Date(Date.now() - 600000)
    for (const file of [owned, other]) {
      fs.writeFileSync(file, 'old')
      fs.utimesSync(file, old, old)
    }
    const makeLauncher = (dir) => new RdpLauncherService({
      getSession: () => rdpRecord(), baseDir: () => dir,
      findClient: () => 'mstsc.exe', spawnProcess: () => { throw new Error('spawn') }
    })
    const linked = path.join(fx.baseDir, 'link')
    const target = path.join(fx.baseDir, 'target')
    fs.mkdirSync(target)
    const sentinel = path.join(target, name)
    fs.writeFileSync(sentinel, 'keep')
    fs.utimesSync(sentinel, old, old)
    fs.symlinkSync(target, linked, 'junction')
    await assert.rejects(makeLauncher(linked).launch({ sessionId: 'rdp-1' }), /临时目录/)
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep')
    const launcher = makeLauncher(fx.baseDir)
    assert.equal(fs.existsSync(owned), false)
    assert.equal(fs.readFileSync(other, 'utf8'), 'old')
    await assert.rejects(launcher.launch({ sessionId: 'rdp-1' }), /启动远程桌面失败/)
    assert.deepEqual(fs.readdirSync(fx.baseDir).filter((n) => n.endsWith('.rdp')), [path.basename(other)])
  } finally {
    fx.cleanup()
  }
})

test('旧 v1 改变 RDP 目标时不继承共享，同一目标保留缺省选项，SSH 专属字段不进入 RDP', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const input = { name: 'win', host: 'desk.example', port: 3389, type: 'rdp', username: 'ops', authType: 'password' }
    const saved = await saveSession(validateSessionInput({ ...input, authType: 'key', keyPath: 'unused', password: 'unused',
      rdpOptions: { width: 1700, height: 900, drives: ['E'], clipboard: true } }))
    assert.equal(saved.keyPath, null)
    assert.equal(saved.authType, 'password')
    assert.equal(saved.hasSecret, false)
    const overwrite = (port) => {
      const { candidates } = parseSessionImportJson(JSON.stringify({ schemaVersion: 1,
        sessions: [{ ...input, exportKey: 'win', port }] }), { existingSessions: listSessions(db) })
      return commitSessionImport({ candidates, selectedKeys: ['win'], conflictMode: 'overwrite' }, makeTransferDeps(db))
    }
    assert.equal((await overwrite(3389)).updated, 1)
    assert.deepEqual(listSessions(db)[0].rdpOptions.drives, ['E'])
    assert.equal((await overwrite(3391)).updated, 1)
    assert.deepEqual(listSessions(db)[0].rdpOptions, { ...saved.rdpOptions, drives: [], clipboard: false })
    const edited = await saveSession(validateSessionInput({ ...input, id: saved.id, host: 'other.example', rdpOptions: saved.rdpOptions }))
    assert.equal(edited.rdpOptions.clipboard, false)
    assert.deepEqual(edited.rdpOptions.drives, [])
  } finally {
    resetStores()
    db.close()
  }
})

test('预览后新出现同名、原 ID 换目标和代理身份变化均不覆盖；显式未分组不匹配其他组', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const base = { exportKey: 'one', name: 'one', type: 'ssh', host: 'one.example', port: 22, username: 'ops', authType: 'password' }
    const parse = (extra = {}) => parseSessionImportJson(JSON.stringify({ schemaVersion: 1, sessions: [{ ...base, ...extra }] }), {
      existingSessions: listSessions(), groups: listSessionGroups()
    })
    const overwrite = ({ candidates }) => commitSessionImport({ candidates, selectedKeys: ['one'], conflictMode: 'overwrite' }, makeTransferDeps(db))
    const none = parse({ note: 'imported' })
    const group = saveSessionGroup({ name: 'lab' })
    const original = await saveSession(validateSessionInput({ ...base, groupId: group.id, note: 'keep' }))
    const stale = await overwrite(none)
    assert.equal(stale.failed, 1)
    assert.ok(stale.warnings.some((msg) => msg.includes('重新预览')))
    assert.equal(listSessions()[0].note, 'keep')
    assert.equal(parse({ groupPath: [] }).candidates[0].conflictWithSessionId, null)
    assert.equal(parse({ groupPath: 'lab' }).candidates.length, 0)
    const beforeEdit = parse()
    const proxy = { proxyHost: 'gateway.example', proxyPort: 8080, proxyType: 'http', proxyUsername: 'ops' }
    await saveSession(validateSessionInput({ ...base, ...proxy, id: original.id, host: 'different.example', proxyPassword: 'local-only' }))
    assert.equal((await overwrite(beforeEdit)).failed, 1)
    const movedProxy = await overwrite(parse({ ...proxy, proxyHost: 'different-proxy.example', host: 'different.example' }))
    assert.equal(movedProxy.failed, 1)
    assert.equal(listSessions()[0].proxyHost, proxy.proxyHost)
    assert.equal(listSessions()[0].hasProxySecret, true)
    assert.equal((await overwrite(parse({ groupPath: [] }))).created, 1)
    const ungrouped = listSessions().find((s) => !s.groupId)
    const { payload } = buildSessionExportPayload({ sessions: listSessions(), groups: listSessionGroups(), portForwards: [], appVersion: 'test' })
    assert.deepEqual(payload.sessions.find((s) => s.exportKey === ungrouped.id).groupPath, [])
    assert.equal(parse({ groupPath: [] }).candidates[0].conflictWithSessionId, ungrouped.id)
    const invalid = parse({ groupPath: [] })
    invalid.candidates[0].port = 0
    assert.equal((await overwrite(invalid)).failed, 1)
  } finally {
    resetStores()
    db.close()
  }
})

test('编辑已授权 SSH 不转移目标或身份；只改整理字段保留授权', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const input = { name: 'ops', type: 'ssh', host: 'host.example', port: 22, username: 'ops', authType: 'password' }
    const { id } = await saveSession(validateSessionInput({ ...input, password: 'local-only' }))
    const edit = (extra) => saveSession(validateSessionInput({ ...input, id, ...extra }))
    db.prepare('INSERT INTO mcp_session_grants (session_id, enabled, updated_at) VALUES (?, 1, ?)').run(id, new Date().toISOString())
    await assert.rejects(edit({ host: 'new.example', password: 'new' }), /撤销 MCP/)
    await assert.rejects(edit({ username: 'new' }), /撤销 MCP/)
    assert.equal((await edit({ note: 'changed' })).note, 'changed')
    assert.equal(sessionHasMcpGrant(id), true)
    db.prepare('DELETE FROM mcp_session_grants WHERE session_id = ?').run(id)
    await assert.rejects(edit({ host: 'new.example' }), /重新输入 SSH 密码/)
    assert.equal((await edit({ host: 'new.example', password: 'new' })).host, 'new.example')
  } finally {
    resetStores()
    db.close()
  }
})

test('导入失败只清理本批新建的空分组，保留共用路径、原空组和成功条目', async () => {
  const db = createDb()
  configureStores(db)
  try {
    const original = saveSessionGroup({ name: 'Keep' })
    const base = { type: 'ssh', host: 'one.example', port: 22, username: 'ops', authType: 'password' }
    const { candidates } = parseSessionImportJson(JSON.stringify({ schemaVersion: 1, sessions: [
      { ...base, exportKey: 'one', name: 'one', groupPath: ['Shared', 'Unused', 'Nested'] },
      { ...base, exportKey: 'two', name: 'two', groupPath: ['Shared', 'Used'] },
      { ...base, exportKey: 'three', name: 'three', groupPath: ['Keep', 'Unused'] }
    ] }))
    const deps = makeTransferDeps(db)
    const save = deps.saveSession
    deps.saveSession = (input) => {
      if (input.name !== 'two') throw new Error('simulated storage failure')
      return save(input)
    }
    const result = await commitSessionImport({ candidates, selectedKeys: ['one', 'two', 'three'], conflictMode: 'skip' }, deps)
    assert.equal(result.failed, 2)
    assert.equal(result.created, 1)
    assert.equal(result.groupsCreated, 2)
    const groups = listSessionGroups()
    assert.deepEqual(groups.map((g) => g.name), ['Keep', 'Shared', 'Used'])
    assert.equal(groups[0].id, original.id)
    assert.equal(listSessions()[0].groupId, groups[2].id)
  } finally {
    resetStores()
    db.close()
  }
})

test('SSH Config 解析仍可导入并按名称匹配；新文件分组路径超过 8 层被跳过', () => {
  const preview = parseSshConfigText(
    `Host prod\n  HostName 10.0.0.10\n  User root\n`,
    { existingSessions: [], defaultUser: 'ops' }
  )
  assert.equal(preview.candidates.length, 1)
  assert.equal(preview.candidates[0].name, 'prod')

  const deep = {
    schemaVersion: 1,
    exportedAt: '',
    appVersion: 'test',
    sessions: [
      {
        exportKey: 'deep',
        name: 'deep',
        type: 'ssh',
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'password',
        keyPath: null,
        jumpExportKey: null,
        proxyType: 'none',
        proxyHost: '',
        proxyPort: 0,
        proxyUsername: '',
        portForwards: [],
        groupPath: ['1', '2', '3', '4', '5', '6', '7', '8', '9']
      }
    ]
  }
  const deepPreview = parseSessionImportJson(JSON.stringify(deep), { filePath: 'deep.json' })
  assert.equal(deepPreview.candidates.length, 0)
  assert.ok(deepPreview.warnings.some((w) => w.includes('分组路径超过 8 层')))
})

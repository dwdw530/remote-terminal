import { randomUUID } from 'crypto'
import { resolveJumpChain } from '../ssh/jump.ts'
import type {
  RdpOptions,
  SessionColor,
  SessionInput,
  SessionMoveInput,
  SessionRecord,
  SshProxyType
} from '@shared/types'
import {
  SESSION_COLORS,
  normalizeNote,
  normalizeTags,
  validateSessionColor
} from '../../shared/sessionOrg.ts'
import {
  cloneDefaultRdpOptions,
  normalizeRdpOptions,
  parseStoredRdpOptions,
  validateRdpHost,
  validateRdpUsername
} from '../../shared/rdp.ts'

export interface SessionDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
  exec?(sql: string): void
}

export interface SessionSecretCrypto {
  encrypt(plain: string): Promise<Buffer>
  decrypt(cipher: Buffer): Promise<string>
}

let dbProvider: (() => SessionDb) | null = null
let cryptoProvider: SessionSecretCrypto | null = null
let activityProvider: ((sessionId: string) => boolean) | null = null

/** Production wiring supplies getDb/safeStorage; tests inject temp DB + fake crypto. */
export function setSessionDbProvider(next: (() => SessionDb) | null): void {
  dbProvider = next
}

export function setSessionSecretCryptoProvider(next: SessionSecretCrypto | null): void {
  cryptoProvider = next
}

/** Returns true when the SSH session currently has an active connection/terminal. */
export function setSessionActivityProvider(next: ((sessionId: string) => boolean) | null): void {
  activityProvider = next
}

export function resolveSessionDb(db?: SessionDb): SessionDb {
  if (db) return db
  if (!dbProvider) throw new Error('Database not initialized')
  return dbProvider()
}

function resolveCrypto(): SessionSecretCrypto {
  if (!cryptoProvider) throw new Error('系统加密不可用，无法保存密码')
  return cryptoProvider
}
const INVALIDATED_BOOKMARK_BINDING = '!!stale-binding!!'

function bookmarkTableAvailable(conn: SessionDb): boolean {
  try {
    return Boolean(
      conn
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sftp_bookmarks'")
        .get()
    )
  } catch {
    return false
  }
}

function collectJumpDependents(conn: SessionDb, rootId: string): string[] {
  const seen = new Set<string>()
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift() as string
    const rows = conn
      .prepare('SELECT id FROM sessions WHERE jump_session_id = ?')
      .all(current) as Array<{ id: string }>
    for (const row of rows) {
      if (row.id === rootId || seen.has(row.id)) continue
      seen.add(row.id)
      queue.push(row.id)
    }
  }
  return [...seen]
}

/**
 * Permanently invalidates bookmarks bound to a changed session identity and to
 * every session whose jump chain uses it, even if the old values are restored.
 */
function invalidateBookmarksForSessionChange(conn: SessionDb, sessionId: string): void {
  if (!bookmarkTableAvailable(conn)) return
  const affected = [sessionId, ...collectJumpDependents(conn, sessionId)]
  const update = conn.prepare('UPDATE sftp_bookmarks SET target_fingerprint = ? WHERE session_id = ?')
  for (const id of affected) update.run(INVALIDATED_BOOKMARK_BINDING, id)
}

interface SessionRow {
  id: string
  name: string
  type: 'ssh' | 'rdp'
  host: string
  port: number
  username: string
  auth_type: 'password' | 'key'
  key_path: string | null
  jump_session_id: string | null
  proxy_type: SshProxyType
  proxy_host: string
  proxy_port: number
  proxy_username: string
  has_proxy_secret: number
  created_at: string
  updated_at: string
  has_secret: number
  group_id: string | null
  sort_order: number
  is_favorite: number
  last_used_at: string | null
  note: string
  tags_json: string
  color: string | null
  rdp_options_json: string | null
}

const SESSION_COLUMNS = `s.id, s.name, s.type, s.host, s.port, s.username, s.auth_type, s.key_path,
  s.jump_session_id, s.proxy_type, s.proxy_host, s.proxy_port, s.proxy_username,
  (s.proxy_secret_ciphertext IS NOT NULL) AS has_proxy_secret,
  s.created_at, s.updated_at,
  s.group_id, s.sort_order, s.is_favorite, s.last_used_at, s.note, s.tags_json, s.color,
  s.rdp_options_json`

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function parseColor(raw: string | null | undefined): SessionColor | null {
  if (!raw) return null
  return (SESSION_COLORS as readonly string[]).includes(raw) ? (raw as SessionColor) : null
}

function rowToRecord(row: SessionRow): SessionRecord {
  let rdpOptions: RdpOptions | null = null
  let rdpOptionsCorrupted = false
  if (row.type === 'rdp') {
    const parsed = parseStoredRdpOptions(row.rdp_options_json)
    rdpOptions = parsed.options
    rdpOptionsCorrupted = parsed.corrupted
  }
  const record: SessionRecord = {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    username: row.username,
    authType: row.auth_type,
    keyPath: row.key_path,
    hasSecret: row.has_secret === 1,
    jumpSessionId: row.jump_session_id ?? null,
    proxyType: row.proxy_type ?? 'none',
    proxyHost: row.proxy_host ?? '',
    proxyPort: Number(row.proxy_port) || 0,
    proxyUsername: row.proxy_username ?? '',
    hasProxySecret: row.has_proxy_secret === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    groupId: row.group_id ?? null,
    sortOrder: Number(row.sort_order) || 0,
    isFavorite: row.is_favorite === 1,
    lastUsedAt: row.last_used_at ?? null,
    note: row.note ?? '',
    tags: parseTags(row.tags_json),
    color: parseColor(row.color),
    rdpOptions
  }
  if (row.type === 'rdp' && rdpOptionsCorrupted) record.rdpOptionsCorrupted = true
  return record
}

export function listSessions(db?: SessionDb): SessionRecord[] {
  const rows = resolveSessionDb(db)
    .prepare(
      `SELECT ${SESSION_COLUMNS}, (SELECT COUNT(*) FROM secrets k WHERE k.session_id = s.id) AS has_secret
       FROM sessions s ORDER BY s.sort_order ASC, s.created_at ASC, s.id ASC`
    )
    .all() as unknown as SessionRow[]
  return rows.map(rowToRecord)
}

function validateProxyHost(value: unknown): string {
  if (typeof value !== 'string') throw new Error('代理主机不能为空')
  const host = value.trim()
  if (!host) throw new Error('代理主机不能为空')
  if (host.length > 255) throw new Error('代理主机过长')
  if (/[\s\u0000-\u001f\u007f]/.test(host)) {
    throw new Error('代理主机不能包含空白或控制字符')
  }
  return host
}

function validateProxyUsername(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('无效的代理用户名')
  const username = value.trim()
  if (username.length > 255) throw new Error('代理用户名过长')
  if (/[\u0000-\u001f\u007f]/.test(username)) {
    throw new Error('代理用户名不能包含控制字符')
  }
  return username
}

function parseOptionalTags(o: Record<string, unknown>): string[] | undefined {
  if (o.tags === undefined) return undefined
  return normalizeTags(o.tags)
}

function parseOptionalGroupId(value: unknown, db: SessionDb): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value !== 'string' || value.trim().length > 128) throw new Error('无效的分组')
  const groupId = value.trim()
  const row = db.prepare('SELECT id FROM session_groups WHERE id = ?').get(groupId) as
    | { id: string }
    | undefined
  if (!row) throw new Error('目标分组不存在')
  return groupId
}

export function validateSessionInput(input: unknown, db?: SessionDb): SessionInput {
  if (!input || typeof input !== 'object') throw new Error('无效的会话参数')
  const o = input as Record<string, unknown>
  const conn = resolveSessionDb(db)
  const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  if (!name) throw new Error('名称不能为空')
  const type = o.type === 'rdp' ? 'rdp' : 'ssh'
  const host = type === 'rdp' ? validateRdpHost(o.host) : typeof o.host === 'string' ? o.host.trim() : ''
  if (!host) throw new Error('主机不能为空')
  const port = Number(o.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间')
  const username = type === 'rdp'
    ? validateRdpUsername(o.username)
    : typeof o.username === 'string' ? o.username.trim() : ''
  const authType = type === 'ssh' && o.authType === 'key' ? 'key' : 'password'
  const keyPath = authType === 'key' && typeof o.keyPath === 'string' ? o.keyPath.trim() || null : null
  // RDP never stores a password; only SSH password auth keeps one.
  const password =
    type === 'ssh' && authType === 'password' && typeof o.password === 'string' && o.password
      ? (o.password as string)
      : null
  if (type === 'ssh' && authType === 'key' && !keyPath) throw new Error('私钥认证需要提供密钥路径')

  // Jump host validation.
  let jumpSessionId: string | null = null
  if (o.jumpSessionId !== undefined && o.jumpSessionId !== null && o.jumpSessionId !== '') {
    if (typeof o.jumpSessionId !== 'string') throw new Error('无效的跳板机会话')
    const trimmed = o.jumpSessionId.trim()
    if (trimmed) {
      if (type !== 'ssh') throw new Error('只有 SSH 会话可以设置跳板机')
      jumpSessionId = trimmed
    }
  }
  if (jumpSessionId) {
    const rows = conn.prepare('SELECT id, name, type, jump_session_id FROM sessions').all() as unknown as Array<{
      id: string
      name: string
      type: 'ssh' | 'rdp'
      jump_session_id: string | null
    }>
    const lookup = new Map<
      string,
      { id: string; name: string; type: 'ssh' | 'rdp'; jumpSessionId: string | null }
    >()
    for (const row of rows) {
      lookup.set(row.id, {
        id: row.id,
        name: row.name,
        type: row.type,
        jumpSessionId: row.jump_session_id ?? null
      })
    }
    const selfId = id ?? '__new_session__'
    lookup.set(selfId, { id: selfId, name, type, jumpSessionId })
    resolveJumpChain(selfId, (key) => lookup.get(key))
  }

  // SSH proxy validation.
  let proxyType: SshProxyType = 'none'
  if (o.proxyType !== undefined && o.proxyType !== null && o.proxyType !== '') {
    if (o.proxyType !== 'none' && o.proxyType !== 'http' && o.proxyType !== 'socks5') {
      throw new Error('无效的代理类型')
    }
    proxyType = o.proxyType
  }
  if (type !== 'ssh' && proxyType !== 'none') {
    throw new Error('只有 SSH 会话可以配置代理')
  }
  let proxyHost = ''
  let proxyPort = 0
  let proxyUsername = ''
  let proxyPassword: string | null = null
  let clearProxySecret = o.clearProxySecret === true
  if (proxyType !== 'none') {
    proxyHost = validateProxyHost(o.proxyHost)
    proxyPort = Number(o.proxyPort)
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
      throw new Error('代理端口必须在 1-65535 之间')
    }
    proxyUsername = validateProxyUsername(o.proxyUsername)
    if (typeof o.proxyPassword === 'string' && o.proxyPassword.length > 0) {
      if (o.proxyPassword.length > 1024) throw new Error('代理密码过长')
      proxyPassword = o.proxyPassword
    }
    if (clearProxySecret) proxyPassword = null
  } else {
    clearProxySecret = true
  }

  // M5-B organization metadata: omitted fields keep existing values on update.
  const groupId = parseOptionalGroupId(o.groupId, conn)
  let isFavorite: boolean | undefined
  if (o.isFavorite !== undefined) {
    if (typeof o.isFavorite !== 'boolean') throw new Error('无效的收藏设置')
    isFavorite = o.isFavorite
  }
  let note: string | undefined
  if (o.note !== undefined) note = normalizeNote(o.note)
  const tags = parseOptionalTags(o)
  let color: SessionColor | null | undefined
  if (o.color !== undefined) color = validateSessionColor(o.color)

  let rdpOptions: RdpOptions | null | undefined
  if (type === 'ssh') {
    rdpOptions = null
  } else if (o.rdpOptions !== undefined) {
    rdpOptions = normalizeRdpOptions(o.rdpOptions)
  }

  return {
    id,
    name,
    type,
    host,
    port,
    username,
    authType,
    keyPath,
    password,
    jumpSessionId,
    proxyType,
    proxyHost,
    proxyPort,
    proxyUsername,
    proxyPassword,
    clearProxySecret,
    groupId,
    isFavorite,
    note,
    tags,
    color,
    rdpOptions
  }
}

function getSessionRow(id: string, db?: SessionDb): SessionRow | undefined {
  return resolveSessionDb(db)
    .prepare(
      `SELECT ${SESSION_COLUMNS}, (SELECT COUNT(*) FROM secrets k WHERE k.session_id = s.id) AS has_secret
       FROM sessions s WHERE s.id = ?`
    )
    .get(id) as unknown as SessionRow | undefined
}

export function getSession(id: string, db?: SessionDb): SessionRecord | null {
  const row = getSessionRow(id, db)
  return row ? rowToRecord(row) : null
}

function nextSessionSortOrder(conn: SessionDb, groupId: string | null): number {
  const clause = groupId === null ? 'group_id IS NULL' : 'group_id = ?'
  const params = groupId === null ? [] : [groupId]
  const row = conn
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM sessions WHERE ${clause}`)
    .get(...params) as { max_order: number } | undefined
  return Number(row?.max_order ?? -1) + 1
}

export async function saveSession(input: SessionInput, db?: SessionDb): Promise<SessionRecord> {
  const conn = resolveSessionDb(db)
  const dropSecret = input.type === 'rdp' || input.authType === 'key'
  const cipher = !dropSecret && input.password ? await resolveCrypto().encrypt(input.password) : null

  const jumpSessionId = input.jumpSessionId ?? null
  const proxyType: SshProxyType = input.proxyType ?? 'none'
  const proxyHost = proxyType === 'none' ? '' : (input.proxyHost ?? '').trim()
  const proxyPort = proxyType === 'none' ? 0 : Number(input.proxyPort) || 0
  const proxyUsername = proxyType === 'none' ? '' : (input.proxyUsername ?? '').trim()

  let proxyCipher: Buffer | null | undefined
  if (input.type !== 'ssh' || proxyType === 'none' || input.clearProxySecret) {
    proxyCipher = null
  } else if (input.proxyPassword) {
    proxyCipher = await resolveCrypto().encrypt(input.proxyPassword)
  } else {
    // Editing without a new proxy password keeps the stored ciphertext.
    proxyCipher = undefined
  }

  // Read the current row and dependencies after any asynchronous encryption.
  const existing = input.id ? getSessionRow(input.id, conn) : undefined
  if (input.id && !existing) throw new Error('会话不存在')
  const now = new Date().toISOString()
  const id = existing ? existing.id : randomUUID()
  const targetChanged = existing && (existing.host !== input.host || existing.port !== input.port)
  const bookmarkIdentityChanged = Boolean(
    existing &&
      (existing.type !== input.type ||
        existing.host !== input.host ||
        existing.port !== input.port ||
        existing.username !== input.username ||
        (existing.jump_session_id ?? null) !== jumpSessionId)
  )

  if (existing?.type === 'ssh' && input.type === 'rdp') {
    if (activityProvider?.(id) || sessionHasMcpGrant(id, conn) ||
        conn.prepare('SELECT 1 FROM sessions WHERE jump_session_id = ? LIMIT 1').get(id) ||
        conn.prepare('SELECT 1 FROM port_forwards WHERE session_id = ? LIMIT 1').get(id)) {
      throw new Error('该 SSH 会话正在使用或存在跳板/转发/授权依赖，无法切换为 RDP，请处理依赖或另建会话')
    }
  } else if (existing?.type === 'ssh') {
    const loginChanged = targetChanged || existing.username !== input.username
    const identityChanged = loginChanged || existing.auth_type !== input.authType ||
      existing.key_path !== (input.keyPath ?? null) || existing.jump_session_id !== jumpSessionId
    if (identityChanged && (activityProvider?.(id) || sessionHasMcpGrant(id, conn))) {
      throw new Error('请先断开连接并撤销 MCP 授权，再修改目标或登录身份')
    }
    if (loginChanged && existing.has_secret && !dropSecret && !cipher) {
      throw new Error('目标或用户名已变化，请重新输入 SSH 密码或另建会话')
    }
    if (existing.has_proxy_secret && proxyCipher === undefined &&
        (existing.proxy_type !== proxyType || existing.proxy_host !== proxyHost ||
         existing.proxy_port !== proxyPort || existing.proxy_username !== proxyUsername)) {
      throw new Error('代理目标或用户名已变化，请清除或重新输入代理密码')
    }
  }

  // Resolve organization metadata, keeping existing values when omitted.
  const finalGroupId =
    input.groupId !== undefined ? input.groupId : existing ? existing.group_id ?? null : null
  const sortOrder = existing && existing.group_id === finalGroupId
    ? existing.sort_order
    : nextSessionSortOrder(conn, finalGroupId)
  const isFavorite =
    input.isFavorite !== undefined ? (input.isFavorite ? 1 : 0) : existing ? existing.is_favorite : 0
  const note = input.note !== undefined ? input.note : existing ? existing.note : ''
  const tagsJson =
    input.tags !== undefined ? JSON.stringify(input.tags) : existing ? existing.tags_json : '[]'
  const color = input.color !== undefined ? input.color : existing ? existing.color : null

  let rdpOptionsJson: string | null
  if (input.type === 'ssh') {
    rdpOptionsJson = null
  } else if (existing?.type === 'rdp' && targetChanged) {
    const options = input.rdpOptions === undefined
      ? parseStoredRdpOptions(existing.rdp_options_json).options
      : normalizeRdpOptions(input.rdpOptions)
    rdpOptionsJson = JSON.stringify({ ...options, drives: [], clipboard: false })
  } else if (input.rdpOptions !== undefined) {
    rdpOptionsJson = JSON.stringify(normalizeRdpOptions(input.rdpOptions))
  } else if (existing) {
    rdpOptionsJson = existing.rdp_options_json
  } else {
    rdpOptionsJson = JSON.stringify(cloneDefaultRdpOptions())
  }

  conn.exec?.('BEGIN')
  try {
    if (existing) {
      const keepProxy = proxyCipher === undefined ? 1 : 0
      const proxyValue = proxyCipher === undefined ? null : proxyCipher
      conn
        .prepare(
          `UPDATE sessions
           SET name = ?, type = ?, host = ?, port = ?, username = ?, auth_type = ?, key_path = ?,
               jump_session_id = ?, proxy_type = ?, proxy_host = ?, proxy_port = ?, proxy_username = ?,
               proxy_secret_ciphertext = CASE WHEN ? = 1 THEN proxy_secret_ciphertext ELSE ? END,
               group_id = ?, sort_order = ?, is_favorite = ?, note = ?, tags_json = ?, color = ?,
               rdp_options_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.name,
          input.type,
          input.host,
          input.port,
          input.username,
          input.authType,
          input.keyPath ?? null,
          jumpSessionId,
          proxyType,
          proxyHost,
          proxyPort,
          proxyUsername,
          keepProxy,
          proxyValue,
          finalGroupId,
          sortOrder,
          isFavorite,
          note,
          tagsJson,
          color,
          rdpOptionsJson,
          now,
          id
        )
    } else {
      conn
        .prepare(
          `INSERT INTO sessions
             (id, name, type, host, port, username, auth_type, key_path,
              jump_session_id, proxy_type, proxy_host, proxy_port, proxy_username, proxy_secret_ciphertext,
              group_id, sort_order, is_favorite, note, tags_json, color, rdp_options_json,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.name,
          input.type,
          input.host,
          input.port,
          input.username,
          input.authType,
          input.keyPath ?? null,
          jumpSessionId,
          proxyType,
          proxyHost,
          proxyPort,
          proxyUsername,
          proxyCipher ?? null,
          finalGroupId,
          sortOrder,
          isFavorite,
          note,
          tagsJson,
          color,
          rdpOptionsJson,
          now,
          now
        )
    }

    if (cipher) {
      conn
        .prepare(
          `INSERT INTO secrets (session_id, ciphertext, created_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET ciphertext = excluded.ciphertext, created_at = excluded.created_at`
        )
        .run(id, cipher, now)
    } else if (dropSecret) {
      conn.prepare('DELETE FROM secrets WHERE session_id = ?').run(id)
    }
    if (existing && bookmarkIdentityChanged) {
      invalidateBookmarksForSessionChange(conn, id)
    }
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }

  const saved = getSessionRow(id, conn)
  if (!saved) throw new Error('保存会话失败')
  return rowToRecord(saved)
}

export function deleteSession(id: unknown, db?: SessionDb): void {
  if (typeof id !== 'string' || !id) throw new Error('无效的会话 ID')
  const conn = resolveSessionDb(db)
  // Deleting a jump host leaves downstream rows alive with jump_session_id
  // set to NULL. Invalidate every dependent bookmark first so the old jump
  // chain's paths stay rejected, and delete as one transaction.
  conn.exec?.('BEGIN')
  try {
    invalidateBookmarksForSessionChange(conn, id)
    conn.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }
}

export interface SessionWithSecret {
  record: SessionRecord
  password: string | null
  proxyPassword: string | null
}

/** Loads a session plus its decrypted secrets for the SSH layer (main process only). */
export async function getSessionWithSecret(id: string, db?: SessionDb): Promise<SessionWithSecret> {
  const conn = resolveSessionDb(db)
  const row = getSessionRow(id, conn)
  if (!row) throw new Error('会话不存在')
  const secret = conn
    .prepare('SELECT ciphertext FROM secrets WHERE session_id = ?')
    .get(id) as { ciphertext: Buffer | Uint8Array } | undefined
  const password = secret ? await resolveCrypto().decrypt(Buffer.from(secret.ciphertext)) : null
  const proxySecret = conn
    .prepare('SELECT proxy_secret_ciphertext FROM sessions WHERE id = ?')
    .get(id) as { proxy_secret_ciphertext: Buffer | Uint8Array | null } | undefined
  const proxyPassword = proxySecret?.proxy_secret_ciphertext
    ? await resolveCrypto().decrypt(Buffer.from(proxySecret.proxy_secret_ciphertext))
    : null
  return { record: rowToRecord(row), password, proxyPassword }
}

/** Narrow favorite toggle that never touches credentials or connection fields. */
export function setSessionFavorite(
  id: unknown,
  isFavorite: unknown,
  db?: SessionDb
): { id: string; isFavorite: boolean } {
  if (typeof id !== 'string' || !id.trim()) throw new Error('无效的会话 ID')
  if (typeof isFavorite !== 'boolean') throw new Error('无效的收藏设置')
  const conn = resolveSessionDb(db)
  const result = conn
    .prepare('UPDATE sessions SET is_favorite = ? WHERE id = ?')
    .run(isFavorite ? 1 : 0, id.trim()) as { changes?: number | bigint } | undefined
  if (Number(result?.changes ?? 0) === 0) throw new Error('会话不存在')
  return { id: id.trim(), isFavorite }
}

/**
 * Records last-used time. Only called on main-process success paths; callers
 * must treat timestamp persistence failures as non-fatal.
 */
export function touchSessionLastUsed(
  id: string,
  nowIso: string = new Date().toISOString(),
  db?: SessionDb
): boolean {
  if (typeof id !== 'string' || !id.trim()) return false
  if (!Number.isFinite(Date.parse(nowIso))) return false
  const conn = resolveSessionDb(db)
  const result = conn
    .prepare('UPDATE sessions SET last_used_at = ? WHERE id = ?')
    .run(nowIso, id.trim()) as { changes?: number | bigint } | undefined
  return Number(result?.changes ?? 0) > 0
}

function validateSessionId(value: unknown, label = '会话'): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error(`无效的${label} ID`)
  }
  return value.trim()
}

function targetGroupExists(conn: SessionDb, groupId: string | null): boolean {
  if (groupId === null) return true
  const row = conn.prepare('SELECT id FROM session_groups WHERE id = ?').get(groupId)
  return Boolean(row)
}

function orderedSessionIdsInGroup(conn: SessionDb, groupId: string | null): string[] {
  const clause = groupId === null ? 'group_id IS NULL' : 'group_id = ?'
  const params = groupId === null ? [] : [groupId]
  const rows = conn
    .prepare(`SELECT id FROM sessions WHERE ${clause} ORDER BY sort_order ASC, id ASC`)
    .all(...params) as unknown as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/**
 * Moves a session to a target group/position identified by object IDs.
 * Runs synchronously in one transaction and only touches group_id/sort_order.
 */
export function moveSession(
  input: SessionMoveInput | unknown,
  db?: SessionDb
): SessionRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的会话移动参数')
  }
  const o = input as Record<string, unknown>
  const conn = resolveSessionDb(db)
  const id = validateSessionId(o.id)
  const targetGroupId =
    o.targetGroupId === undefined || o.targetGroupId === null || o.targetGroupId === ''
      ? null
      : validateSessionId(o.targetGroupId, '分组')
  const beforeProvided = o.beforeId !== undefined && o.beforeId !== null && o.beforeId !== ''
  const beforeId = beforeProvided ? validateSessionId(o.beforeId) : null

  const existing = getSessionRow(id, conn)
  if (!existing) throw new Error('会话不存在')
  if (!targetGroupExists(conn, targetGroupId)) throw new Error('目标分组不存在')
  if (beforeId === id) throw new Error('目标插入位置无效')
  if (beforeId) {
    const beforeRow = conn
      .prepare('SELECT id, group_id FROM sessions WHERE id = ?')
      .get(beforeId) as { id: string; group_id: string | null } | undefined
    if (!beforeRow) throw new Error('目标插入位置不存在')
    if ((beforeRow.group_id ?? null) !== (targetGroupId ?? null)) {
      throw new Error('目标插入位置不在目标分组内')
    }
  }

  const oldGroupId = existing.group_id ?? null
  const sameGroup = oldGroupId === targetGroupId
  const targetSiblings = orderedSessionIdsInGroup(conn, targetGroupId).filter((sid) => sid !== id)
  let insertIndex = targetSiblings.length
  if (beforeId) {
    insertIndex = targetSiblings.indexOf(beforeId)
    if (insertIndex === -1) throw new Error('目标插入位置不存在')
  }
  const orderedTarget = [...targetSiblings]
  orderedTarget.splice(insertIndex, 0, id)

  const oldSiblings = sameGroup
    ? []
    : orderedSessionIdsInGroup(conn, oldGroupId).filter((sid) => sid !== id)

  conn.exec?.('BEGIN')
  try {
    const updateTarget = conn.prepare('UPDATE sessions SET sort_order = ? WHERE id = ?')
    const updateMoved = conn.prepare('UPDATE sessions SET group_id = ?, sort_order = ? WHERE id = ?')
    if (!sameGroup) {
      oldSiblings.forEach((sid, index) => updateTarget.run(index, sid))
      orderedTarget.forEach((sid, index) => {
        if (sid === id) updateMoved.run(targetGroupId, index, id)
        else updateTarget.run(index, sid)
      })
    } else {
      orderedTarget.forEach((sid, index) => updateTarget.run(index, sid))
    }
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }

  const moved = getSessionRow(id, conn)
  if (!moved) throw new Error('会话不存在')
  return rowToRecord(moved)
}

/**
 * Assigns relative order to newly imported sessions without modifying existing
 * unrelated rows. Entries are listed in export order.
 */
export function assignImportedSessionOrder(
  entries: Array<{ id: string; groupId: string | null }>,
  db?: SessionDb
): void {
  const conn = resolveSessionDb(db)
  if (!Array.isArray(entries) || entries.length === 0) return
  const byGroup = new Map<string | null, string[]>()
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string') continue
    const key = entry.groupId ?? null
    const list = byGroup.get(key) ?? []
    list.push(entry.id)
    byGroup.set(key, list)
  }
  conn.exec?.('BEGIN')
  try {
    for (const [groupId, ids] of byGroup) {
      const row = conn
        .prepare(
          groupId === null
            ? 'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM sessions WHERE group_id IS NULL'
            : 'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM sessions WHERE group_id = ?'
        )
        .get(...(groupId === null ? [] : [groupId])) as { max_order: number } | undefined
      const base = Number(row?.max_order ?? -1) + 1
      const update = conn.prepare('UPDATE sessions SET sort_order = ? WHERE id = ?')
      ids.forEach((id, index) => update.run(base + index, id))
    }
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }
}

/** True when the session has an MCP grant row (used to protect overwrite identity changes). */
export function sessionHasMcpGrant(id: string, db?: SessionDb): boolean {
  const conn = resolveSessionDb(db)
  return Boolean(conn.prepare('SELECT 1 FROM mcp_session_grants WHERE session_id = ?').get(id))
}

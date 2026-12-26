import type { McpGrantInput, McpSessionGrant } from '@shared/types'

/** Minimal DB surface needed by MCP grant/token modules (testable with node:sqlite). */
export interface McpDb {
  prepare(sql: string): {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: (...params: any[]) => any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    get: (...params: any[]) => any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    all: (...params: any[]) => any
  }
}

let dbProvider: (() => McpDb) | null = null

/** Injected by main/index.ts to avoid importing Electron-coupled db.ts at module load. */
export function setMcpDbProvider(provider: (() => McpDb) | null): void {
  dbProvider = provider
}

export function resolveMcpDb(db?: McpDb): McpDb {
  if (db) return db
  if (dbProvider) return dbProvider()
  throw new Error('MCP 数据库尚未初始化')
}

interface GrantRow {
  session_id: string
  enabled: number
  expires_at: string | null
  updated_at: string
}

interface SessionTypeRow {
  type: string
}

function rowToGrant(row: GrantRow): McpSessionGrant {
  return {
    sessionId: row.session_id,
    enabled: row.enabled === 1,
    expiresAt: row.expires_at ?? null,
    updatedAt: row.updated_at
  }
}

export function listMcpGrants(db?: McpDb): McpSessionGrant[] {
  const conn = resolveMcpDb(db)
  const rows = conn
    .prepare(
      `SELECT session_id, enabled, expires_at, updated_at
       FROM mcp_session_grants ORDER BY updated_at DESC, session_id ASC`
    )
    .all() as unknown as GrantRow[]
  return rows.map(rowToGrant)
}

export function setMcpGrant(
  input: McpGrantInput,
  db?: McpDb,
  now: number = Date.now()
): McpSessionGrant | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的 MCP 授权参数')
  }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  if (typeof input.enabled !== 'boolean') throw new Error('无效的 MCP 授权开关')

  const conn = resolveMcpDb(db)
  const session = conn.prepare('SELECT type FROM sessions WHERE id = ?').get(sessionId) as
    | SessionTypeRow
    | undefined
  if (!session) throw new Error('会话不存在')
  if (session.type !== 'ssh') throw new Error('只有 SSH 会话可以授权 MCP 访问')

  if (!input.enabled) {
    conn.prepare('DELETE FROM mcp_session_grants WHERE session_id = ?').run(sessionId)
    return null
  }

  let expiresAt: string | null = null
  if (input.ttlMinutes !== undefined && input.ttlMinutes !== null) {
    if (
      typeof input.ttlMinutes !== 'number' ||
      !Number.isInteger(input.ttlMinutes) ||
      input.ttlMinutes < 1 ||
      input.ttlMinutes > 525600
    ) {
      throw new Error('MCP 授权有效期必须在 1-525600 分钟之间')
    }
    expiresAt = new Date(now + input.ttlMinutes * 60_000).toISOString()
  }
  const updatedAt = new Date(now).toISOString()
  conn
    .prepare(
      `INSERT INTO mcp_session_grants (session_id, enabled, expires_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         enabled = 1,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`
    )
    .run(sessionId, expiresAt, updatedAt)
  const row = conn
    .prepare(
      `SELECT session_id, enabled, expires_at, updated_at
       FROM mcp_session_grants WHERE session_id = ?`
    )
    .get(sessionId) as GrantRow | undefined
  return row ? rowToGrant(row) : null
}

export function revokeAllMcpGrants(db?: McpDb): void {
  resolveMcpDb(db).prepare('DELETE FROM mcp_session_grants').run()
}

export type McpAuthorizationResult =
  | { authorized: true }
  | { authorized: false; reason: 'not_granted' | 'expired' }

export function isSessionMcpAuthorized(
  sessionId: string,
  db?: McpDb,
  now: number = Date.now()
): McpAuthorizationResult {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return { authorized: false, reason: 'not_granted' }
  }
  const row = resolveMcpDb(db)
    .prepare(
      `SELECT session_id, enabled, expires_at, updated_at
       FROM mcp_session_grants WHERE session_id = ?`
    )
    .get(sessionId.trim()) as GrantRow | undefined
  if (!row || row.enabled !== 1) return { authorized: false, reason: 'not_granted' }
  if (row.expires_at !== null && row.expires_at !== undefined) {
    const expiry = Date.parse(row.expires_at)
    if (!Number.isFinite(expiry) || expiry <= now) {
      return { authorized: false, reason: 'expired' }
    }
  }
  return { authorized: true }
}

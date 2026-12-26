import { randomUUID } from 'crypto'
import type {
  PortForwardInput,
  PortForwardRecord,
  PortForwardType
} from '@shared/types'

export interface PortForwardDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
}

let provider: (() => PortForwardDb) | null = null

/** Production wiring supplies getDb; tests always pass an explicit :memory: database. */
export function setPortForwardDbProvider(next: () => PortForwardDb): void {
  provider = next
}

export function resolvePortForwardDb(db?: PortForwardDb): PortForwardDb {
  if (db) return db
  if (!provider) throw new Error('Database not initialized')
  return provider()
}

interface PortForwardRow {
  id: string
  session_id: string
  name: string
  type: PortForwardType
  bind_host: string
  bind_port: number
  target_host: string
  target_port: number
  auto_start: number
  created_at: string
  updated_at: string
}

function rowToRecord(row: PortForwardRow): PortForwardRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    name: row.name ?? '',
    type: row.type,
    bindHost: row.bind_host,
    bindPort: Number(row.bind_port),
    targetHost: row.target_host ?? '',
    targetPort: Number(row.target_port) || 0,
    autoStart: Boolean(row.auto_start),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error('无效的端口转发规则 ID')
  }
  return value.trim()
}

function validateHost(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}不能为空`)
  const host = value.trim()
  if (!host) throw new Error(`${label}不能为空`)
  if (host.length > 255) throw new Error(`${label}过长`)
  if (/[\s\u0000-\u001f\u007f]/.test(host)) {
    throw new Error(`${label}不能包含空白或控制字符`)
  }
  if (!/^[A-Za-z0-9._:\-\[\]]+$/.test(host)) {
    throw new Error(`${label}格式无效`)
  }
  return host
}

function validatePort(value: unknown, label: string): number {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}必须在 1-65535 之间`)
  }
  return port
}

function normalizeInput(input: unknown): {
  id?: string
  sessionId: string
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的端口转发参数')
  }
  const o = input as Record<string, unknown>
  const id = o.id === undefined || o.id === null || o.id === '' ? undefined : validateId(o.id)
  if (typeof o.sessionId !== 'string' || !o.sessionId.trim()) {
    throw new Error('缺少会话 ID')
  }
  const sessionId = o.sessionId.trim()

  let name = ''
  if (o.name !== undefined && o.name !== null) {
    if (typeof o.name !== 'string') throw new Error('无效的转发名称')
    name = o.name.trim()
    if (name.length > 100) throw new Error('转发名称过长')
  }

  if (o.type !== 'local' && o.type !== 'remote' && o.type !== 'dynamic') {
    throw new Error('无效的端口转发类型')
  }
  const type: PortForwardType = o.type

  const rawBindHost =
    typeof o.bindHost === 'string' && o.bindHost.trim() ? o.bindHost.trim() : '127.0.0.1'
  const bindHost = validateHost(rawBindHost, '监听地址')
  const bindPort = validatePort(o.bindPort, '监听端口')

  let targetHost = ''
  let targetPort = 0
  if (type === 'local' || type === 'remote') {
    targetHost = validateHost(o.targetHost, '目标主机')
    targetPort = validatePort(o.targetPort, '目标端口')
  }

  let autoStart = false
  if (o.autoStart !== undefined) {
    if (typeof o.autoStart !== 'boolean') throw new Error('无效的自启设置')
    autoStart = o.autoStart
  }

  return { id, sessionId, name, type, bindHost, bindPort, targetHost, targetPort, autoStart }
}

export function listPortForwards(sessionId?: string, db?: PortForwardDb): PortForwardRecord[] {
  const conn = resolvePortForwardDb(db)
  if (sessionId !== undefined) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('无效的会话 ID')
    const rows = conn
      .prepare(
        `SELECT * FROM port_forwards WHERE session_id = ? ORDER BY created_at ASC, bind_port ASC`
      )
      .all(sessionId.trim()) as unknown as PortForwardRow[]
    return rows.map(rowToRecord)
  }
  const rows = conn
    .prepare(`SELECT * FROM port_forwards ORDER BY created_at ASC, bind_port ASC`)
    .all() as unknown as PortForwardRow[]
  return rows.map(rowToRecord)
}

export function getPortForward(id: string, db?: PortForwardDb): PortForwardRecord | null {
  const ruleId = validateId(id)
  const row = resolvePortForwardDb(db)
    .prepare('SELECT * FROM port_forwards WHERE id = ?')
    .get(ruleId) as unknown as PortForwardRow | undefined
  return row ? rowToRecord(row) : null
}

export function savePortForward(
  input: PortForwardInput | unknown,
  db?: PortForwardDb
): PortForwardRecord {
  const normalized = normalizeInput(input)
  const conn = resolvePortForwardDb(db)
  const now = new Date().toISOString()

  const session = conn
    .prepare('SELECT id, type FROM sessions WHERE id = ?')
    .get(normalized.sessionId) as { id: string; type: string } | undefined
  if (!session) throw new Error('所属会话不存在')
  if (session.type !== 'ssh') throw new Error('只有 SSH 会话可以配置端口转发')

  const id = normalized.id ?? randomUUID()
  if (normalized.id) {
    const existing = conn
      .prepare('SELECT id FROM port_forwards WHERE id = ?')
      .get(normalized.id) as { id: string } | undefined
    if (!existing) throw new Error('端口转发规则不存在')
    conn
      .prepare(
        `UPDATE port_forwards
         SET session_id = ?, name = ?, type = ?, bind_host = ?, bind_port = ?,
             target_host = ?, target_port = ?, auto_start = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        normalized.sessionId,
        normalized.name,
        normalized.type,
        normalized.bindHost,
        normalized.bindPort,
        normalized.targetHost,
        normalized.targetPort,
        normalized.autoStart ? 1 : 0,
        now,
        id
      )
  } else {
    conn
      .prepare(
        `INSERT INTO port_forwards
           (id, session_id, name, type, bind_host, bind_port, target_host, target_port, auto_start, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        normalized.sessionId,
        normalized.name,
        normalized.type,
        normalized.bindHost,
        normalized.bindPort,
        normalized.targetHost,
        normalized.targetPort,
        normalized.autoStart ? 1 : 0,
        now,
        now
      )
  }

  const saved = getPortForward(id, conn)
  if (!saved) throw new Error('保存端口转发规则失败')
  return saved
}

export function deletePortForward(id: unknown, db?: PortForwardDb): boolean {
  const ruleId = validateId(id)
  const result = resolvePortForwardDb(db)
    .prepare('DELETE FROM port_forwards WHERE id = ?')
    .run(ruleId) as { changes?: number | bigint } | undefined
  return Number(result?.changes ?? 0) > 0
}

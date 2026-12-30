import { randomUUID } from 'crypto'
import path from 'path'
import type {
  SessionRecord,
  SftpBookmark,
  SftpBookmarkInput,
  SftpBookmarkOpenInput,
  SftpListing
} from '@shared/types'
import { getSession, type SessionDb } from './sessions.ts'
import { bookmarkTargetFingerprint } from '../../shared/sftpTargets.ts'

export { bookmarkTargetFingerprint }

export const MAX_BOOKMARKS_PER_SESSION = 100
export const MAX_BOOKMARK_NAME_LENGTH = 64
const MAX_PATH_LENGTH = 1024

export type BookmarkDb = SessionDb

let dbProvider: (() => BookmarkDb) | null = null

export function setBookmarkDbProvider(next: (() => BookmarkDb) | null): void {
  dbProvider = next
}

function resolveDb(db?: BookmarkDb): BookmarkDb {
  if (db) return db
  if (!dbProvider) throw new Error('Database not initialized')
  return dbProvider()
}

export function normalizeBookmarkName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('书签名称不能为空')
  const name = value.trim()
  if (!name) throw new Error('书签名称不能为空')
  if (name.length > MAX_BOOKMARK_NAME_LENGTH) {
    throw new Error(`书签名称不能超过 ${MAX_BOOKMARK_NAME_LENGTH} 个字符`)
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('书签名称不能包含控制字符')
  return name
}

/** Remote bookmark paths must be absolute POSIX paths; keep case and inner spaces. */
export function validateBookmarkRemotePath(value: unknown): string {
  if (typeof value !== 'string') throw new Error('无效的远端路径')
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('远端路径不能包含控制字符')
  const raw = value.trim()
  if (!raw) throw new Error('远端路径不能为空')
  if (raw.length > MAX_PATH_LENGTH) throw new Error('远端路径过长')
  if (!raw.startsWith('/')) throw new Error('远端路径必须是绝对路径')
  const normalized = path.posix.normalize(raw)
  if (!normalized.startsWith('/')) throw new Error('远端路径必须是绝对路径')
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

/** Local pairing only accepts Windows drive-absolute paths. */
export function validateBookmarkLocalPath(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new Error('无效的本地路径')
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('本地路径不能包含控制字符')
  const raw = value.trim()
  if (!raw) return null
  if (raw.length > MAX_PATH_LENGTH) throw new Error('本地路径过长')
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new Error('本地配对暂只支持盘符绝对路径，不支持网络共享或设备路径')
  }
  if (!/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error('本地路径必须是带盘符的绝对路径，例如 D:\\work\\site')
  }
  const normalized = path.win32.normalize(raw)
  const drive = normalized.slice(0, 2).toUpperCase()
  const rest = normalized.slice(2)
  const result = `${drive}${rest}`
  return result.length > 3 && result.endsWith('\\') ? result.slice(0, -1) : result
}

function sameLocalPath(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b
  return a.toLowerCase() === b.toLowerCase()
}

interface BookmarkRow {
  id: string
  session_id: string
  name: string
  remote_path: string
  local_path: string | null
  target_fingerprint: string
  version: number
  created_at: string
  updated_at: string
}

function rowToBookmark(row: BookmarkRow): Omit<SftpBookmark, 'stale'> {
  return {
    id: row.id,
    sessionId: row.session_id,
    name: row.name,
    remotePath: row.remote_path,
    localPath: row.local_path,
    targetFingerprint: row.target_fingerprint,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function withStale(row: BookmarkRow, db: BookmarkDb): SftpBookmark {
  const base = rowToBookmark(row)
  const session = getSession(row.session_id, db)
  const stale =
    !session ||
    session.type !== 'ssh' ||
    bookmarkTargetFingerprint(session) !== row.target_fingerprint
  return { ...base, stale }
}

/** Lists bookmarks for one session sorted by name (stable id tie-breaker). */
export function listBookmarks(sessionId: string, db?: BookmarkDb): SftpBookmark[] {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('缺少会话 ID')
  const conn = resolveDb(db)
  const rows = conn
    .prepare('SELECT * FROM sftp_bookmarks WHERE session_id = ?')
    .all(sessionId.trim()) as unknown as BookmarkRow[]
  return rows
    .map((row) => withStale(row, conn))
    .sort((a, b) => {
      const cmp = a.name.localeCompare(b.name, 'zh-Hans-CN')
      if (cmp !== 0) return cmp
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
}

export function countBookmarks(sessionId: string): number {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('缺少会话 ID')
  const row = resolveDb()
    .prepare('SELECT COUNT(*) AS c FROM sftp_bookmarks WHERE session_id = ?')
    .get(sessionId.trim()) as { c: number } | undefined
  return Number(row?.c ?? 0)
}

/**
 * Creates or updates one bookmark. Saving never trusts a stale target: an
 * existing bookmark whose bound session identity changed requires `rebind`.
 */
export function saveBookmark(input: SftpBookmarkInput, db?: BookmarkDb): SftpBookmark {
  if (!input || typeof input !== 'object') throw new Error('无效的书签参数')
  const conn = resolveDb(db)
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const session = getSession(sessionId, conn)
  if (!session) throw new Error('会话不存在')
  if (session.type !== 'ssh') throw new Error('只有 SSH 会话可以保存目录书签')

  const name = normalizeBookmarkName(input.name)
  const remotePath = validateBookmarkRemotePath(input.remotePath)
  const localPath =
    input.localPath === undefined ? undefined : validateBookmarkLocalPath(input.localPath)
  const fingerprint = bookmarkTargetFingerprint(session)
  const now = new Date().toISOString()

  const existingRows = conn
    .prepare('SELECT * FROM sftp_bookmarks WHERE session_id = ?')
    .all(sessionId) as unknown as BookmarkRow[]

  let existing: BookmarkRow | undefined
  let keepOldBinding = false
  if (input.id !== undefined) {
    const id = input.id
    if (typeof id !== 'string' || !id.trim()) throw new Error('无效的书签 ID')
    existing = existingRows.find((row) => row.id === id.trim())
    if (!existing) throw new Error('书签不存在或不属于该会话')
    if (existing.target_fingerprint !== fingerprint && input.rebind !== true) {
      // A stale binding may still be renamed or have its local pairing changed,
      // but its remote path cannot be re-pointed at a different target without
      // an explicit rebind. Local pairing never grants access to a new target.
      const remoteChanged = remotePath !== existing.remote_path
      if (remoteChanged) {
        throw new Error('目标已变更，请重新选择目录并重新绑定')
      }
      keepOldBinding = true
    }
  } else if (existingRows.length >= MAX_BOOKMARKS_PER_SESSION) {
    throw new Error(`每个会话最多保存 ${MAX_BOOKMARKS_PER_SESSION} 条书签`)
  }

  const finalLocal = localPath === undefined ? (existing ? existing.local_path : null) : localPath

  for (const row of existingRows) {
    if (existing && row.id === existing.id) continue
    if (row.name === name) {
      throw new Error(`该会话已有同名书签“${name}”，请使用其他名称`)
    }
    if (
      row.remote_path === remotePath &&
      sameLocalPath(row.local_path, finalLocal)
    ) {
      throw new Error(`相同路径的书签已存在：“${row.name}”，可直接修改该条目`)
    }
  }

  if (existing) {
    conn
      .prepare(
        `UPDATE sftp_bookmarks
         SET name = ?, remote_path = ?, local_path = ?, target_fingerprint = ?,
             version = version + 1, updated_at = ?
         WHERE id = ?`
      )
      .run(
        name,
        remotePath,
        finalLocal,
        keepOldBinding ? existing.target_fingerprint : fingerprint,
        now,
        existing.id
      )
    const row = conn
      .prepare('SELECT * FROM sftp_bookmarks WHERE id = ?')
      .get(existing.id) as unknown as BookmarkRow
    return withStale(row, conn)
  }

  const id = randomUUID()
  conn
    .prepare(
      `INSERT INTO sftp_bookmarks
        (id, session_id, name, remote_path, local_path, target_fingerprint, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run(id, sessionId, name, remotePath, finalLocal, fingerprint, now, now)
  const row = conn.prepare('SELECT * FROM sftp_bookmarks WHERE id = ?').get(id) as unknown as BookmarkRow
  return withStale(row, conn)
}

export function deleteBookmark(id: unknown, db?: BookmarkDb): void {
  if (typeof id !== 'string' || !id.trim()) throw new Error('无效的书签 ID')
  resolveDb(db).prepare('DELETE FROM sftp_bookmarks WHERE id = ?').run(id.trim())
}

export interface OpenableBookmark {
  bookmark: Omit<SftpBookmark, 'stale'>
  session: SessionRecord
}

/**
 * Re-reads a bookmark for opening and verifies its version and bound target.
 * Paths are always taken from the verified record, never from renderer input.
 */
export function requireOpenableBookmark(
  input: SftpBookmarkOpenInput,
  db?: BookmarkDb
): OpenableBookmark {
  if (!input || typeof input !== 'object') throw new Error('无效的书签打开参数')
  if (typeof input.id !== 'string' || !input.id.trim()) throw new Error('无效的书签 ID')
  if (
    typeof input.version !== 'number' ||
    !Number.isInteger(input.version) ||
    input.version < 1
  ) {
    throw new Error('书签版本无效，请刷新列表后重试')
  }
  const conn = resolveDb(db)
  const row = conn
    .prepare('SELECT * FROM sftp_bookmarks WHERE id = ?')
    .get(input.id.trim()) as unknown as BookmarkRow | undefined
  if (!row) throw new Error('书签不存在或已移除')
  if (row.version !== input.version) throw new Error('书签已更新，请刷新列表后重试')
  const session = getSession(row.session_id, conn)
  if (!session) throw new Error('会话不存在或已删除')
  if (session.type !== 'ssh') throw new Error('该会话已不是 SSH 会话，无法打开书签')
  if (bookmarkTargetFingerprint(session) !== row.target_fingerprint) {
    throw new Error('目标已变更，请重新选择目录')
  }
  return { bookmark: rowToBookmark(row), session }
}

/** Compare a listed directory against the expected bookmark path. */
export function assertRemoteListingMatches(listing: SftpListing, expected: string): void {
  if (listing.path !== expected) {
    throw new Error(`远端目录已解析到其他位置：${listing.path}`)
  }
}

export function assertLocalListingMatches(listing: SftpListing, expected: string): void {
  if (listing.path.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`本地目录已解析到其他位置：${listing.path}`)
  }
}

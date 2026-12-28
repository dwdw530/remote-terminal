import { randomUUID } from 'crypto'
import type {
  AiConversationPage,
  AiConversationSearchPage,
  AiConversationSearchResult,
  AiConversationSummary,
  AiHistoryMessage,
  AiHistorySnapshot,
  AiMessagePage
} from '@shared/types'

/**
 * History persistence. Uses an injected DB provider so the module stays free of
 * Electron imports and can be unit tested with node:sqlite in-memory databases.
 */
export interface HistoryStatement {
  run(...params: unknown[]): { changes?: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface HistoryDb {
  prepare(sql: string): HistoryStatement
  exec(sql: string): void
}

let dbProvider: (() => HistoryDb) | null = null

export function setHistoryDbProvider(provider: (() => HistoryDb) | null): void {
  dbProvider = provider
}

function getHistoryDb(): HistoryDb {
  if (!dbProvider) throw new Error('Database not initialized')
  return dbProvider()
}

interface MessageRow {
  id: number
  role: string
  content: string
  reasoning_content: string | null
  created_at: string
}

interface ConversationRow {
  id: string
  session_id: string
  title: string
  created_at: string
  updated_at: string
  message_count: number
  latest_content?: string | null
  first_user?: string | null
  title_matched?: number
}

const HISTORY_LIMIT = 200
const MAX_TITLE_LENGTH = 80
const MAX_CONTENT_LENGTH = 100_000
const MAX_SNIPPET_LENGTH = 120
const MAX_SEARCH_QUERY_LENGTH = 128
const MAX_CURSOR_LENGTH = 512
const CONVERSATION_PAGE_DEFAULT = 30
const CONVERSATION_PAGE_MAX = 50
const MESSAGE_PAGE_DEFAULT = 30
const MESSAGE_PAGE_MAX = 100
const MAX_MATCH_IDS_PER_CONVERSATION = 2000
const MESSAGE_ROLES_SQL = "('user', 'assistant', 'tool')"
const SEARCH_ROLES_SQL = "('user', 'assistant')"

function requireSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('缺少会话 ID')
  }
  return sessionId.trim()
}

function requireConversationId(conversationId: unknown): string {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('缺少对话 ID')
  }
  const id = conversationId.trim()
  if (id.length > 128) throw new Error('无效的对话 ID')
  return id
}

function normalizeTitle(title: unknown): string {
  if (typeof title !== 'string') return ''
  return title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH)
}

function normalizeText(content: unknown): string {
  return typeof content === 'string' ? content.replace(/\s+/g, ' ').trim() : ''
}

function makeSnippet(content: unknown, maxLength = MAX_SNIPPET_LENGTH): string {
  const text = normalizeText(content)
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength)}…`
}

function makeMatchSnippet(content: unknown, query: string, maxLength = MAX_SNIPPET_LENGTH): string {
  const text = normalizeText(content)
  if (!text) return ''
  const idx = text.toLowerCase().indexOf(query.toLowerCase())
  if (idx < 0) return makeSnippet(text, maxLength)
  const contextBefore = Math.min(32, Math.floor(maxLength / 3))
  let start = Math.max(0, idx - contextBefore)
  let end = Math.min(text.length, start + maxLength)
  if (end - start < maxLength) start = Math.max(0, end - maxLength)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

function parseLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('无效的分页大小')
  return n
}

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeCursorObject(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || raw.length > MAX_CURSOR_LENGTH) {
    throw new Error('无效的分页游标')
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new Error('无效的分页游标')
  }
}

interface ConversationCursor {
  updatedAt: string
  id: string
}

function decodeConversationCursor(raw: unknown): ConversationCursor | null {
  const obj = decodeCursorObject(raw)
  if (!obj) return null
  if (
    typeof obj.u !== 'string' ||
    typeof obj.i !== 'string' ||
    !obj.u ||
    !obj.i ||
    obj.u.length > 64 ||
    obj.i.length > 128
  ) {
    throw new Error('无效的分页游标')
  }
  return { updatedAt: obj.u, id: obj.i }
}

function parseOptionalMessageId(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`无效的消息分页参数：${field}`)
  }
  return value
}

function getLatestConversation(sessionId: string): { id: string; title: string } | undefined {
  return getHistoryDb()
    .prepare(
      'SELECT id, title FROM ai_conversations WHERE session_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1'
    )
    .get(sessionId) as { id: string; title: string } | undefined
}

const CONVERSATION_SELECT = `
  SELECT c.id, c.session_id, c.title, c.created_at, c.updated_at,
         (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count,
         (SELECT m.content FROM ai_messages m
           WHERE m.conversation_id = c.id AND m.role IN ${SEARCH_ROLES_SQL} AND TRIM(m.content) <> ''
           ORDER BY m.id DESC LIMIT 1) AS latest_content,
         (SELECT m.content FROM ai_messages m
           WHERE m.conversation_id = c.id AND m.role = 'user' AND TRIM(m.content) <> ''
           ORDER BY m.id ASC LIMIT 1) AS first_user
  FROM ai_conversations c
`

function rowToSummary(r: ConversationRow): AiConversationSummary {
  return {
    id: r.id,
    sessionId: r.session_id,
    title: r.title || '',
    messageCount: Number(r.message_count ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    snippet: makeSnippet(r.latest_content),
    fallbackTitle: normalizeTitle(r.first_user)
  }
}

/** Lists conversations for a session, newest first (max 50). Kept for compatibility. */
export function listConversations(sessionId: unknown): AiConversationSummary[] {
  const sid = requireSessionId(sessionId)
  const rows = getHistoryDb()
    .prepare(
      `${CONVERSATION_SELECT}
       WHERE c.session_id = ?
       ORDER BY c.updated_at DESC, c.id DESC
       LIMIT 50`
    )
    .all(sid) as unknown as ConversationRow[]
  return rows.map(rowToSummary)
}

function countConversations(sid: string): number {
  const row = getHistoryDb()
    .prepare('SELECT COUNT(*) AS total FROM ai_conversations WHERE session_id = ?')
    .get(sid) as { total?: number } | undefined
  return Number(row?.total ?? 0)
}

function nextConversationCursor(rows: ConversationRow[], limit: number): string | null {
  if (rows.length <= limit) return null
  const last = rows[limit - 1]
  return last ? encodeCursor({ u: last.updated_at, i: last.id }) : null
}

/** Lists one page of conversations for a host, ordered by updated_at DESC, id DESC. */
export function listConversationsPage(input: unknown): AiConversationPage {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的对话分页参数')
  }
  const o = input as Record<string, unknown>
  const sid = requireSessionId(o.sessionId)
  const limit = parseLimit(o.limit, CONVERSATION_PAGE_DEFAULT, CONVERSATION_PAGE_MAX)
  const cursor = decodeConversationCursor(o.cursor)
  const db = getHistoryDb()
  const rows = cursor
    ? (db
        .prepare(
          `${CONVERSATION_SELECT}
           WHERE c.session_id = ? AND (c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))
           ORDER BY c.updated_at DESC, c.id DESC
           LIMIT ?`
        )
        .all(sid, cursor.updatedAt, cursor.updatedAt, cursor.id, limit + 1) as unknown as ConversationRow[])
    : (db
        .prepare(
          `${CONVERSATION_SELECT}
           WHERE c.session_id = ?
           ORDER BY c.updated_at DESC, c.id DESC
           LIMIT ?`
        )
        .all(sid, limit + 1) as unknown as ConversationRow[])
  const nextCursor = nextConversationCursor(rows, limit)
  return {
    conversations: rows.slice(0, limit).map(rowToSummary),
    nextCursor,
    total: countConversations(sid)
  }
}

interface SearchMessageRow {
  conversation_id: string
  id: number
  content: string
  role: string
}

/**
 * Searches conversation titles and saved user/assistant message bodies for one host.
 * Uses literal substring matching (SQLite instr, so % and _ are not wildcards).
 */
export function searchConversations(input: unknown): AiConversationSearchPage {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的搜索参数')
  }
  const o = input as Record<string, unknown>
  const sid = requireSessionId(o.sessionId)
  if (o.query !== undefined && typeof o.query !== 'string') throw new Error('无效的搜索词')
  const rawQuery = typeof o.query === 'string' ? o.query : ''
  const query = rawQuery.trim()
  if (query.length > MAX_SEARCH_QUERY_LENGTH) throw new Error('搜索词过长')
  const limit = parseLimit(o.limit, CONVERSATION_PAGE_DEFAULT, CONVERSATION_PAGE_MAX)
  const cursor = decodeConversationCursor(o.cursor)
  const db = getHistoryDb()

  if (!query) {
    const page = listConversationsPage({ sessionId: sid, limit, cursor: o.cursor })
    return {
      results: page.conversations.map((c) => ({
        ...c,
        snippet: c.snippet ?? '',
        titleMatched: false,
        matchMessageIds: [],
        matchCount: 0
      })),
      nextCursor: page.nextCursor,
      total: page.total
    }
  }

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS total FROM ai_conversations c
       WHERE c.session_id = ?
         AND (instr(lower(c.title), lower(?)) > 0
           OR EXISTS (
             SELECT 1 FROM ai_messages m
             WHERE m.conversation_id = c.id
               AND m.role IN ${SEARCH_ROLES_SQL}
               AND instr(lower(m.content), lower(?)) > 0
           ))`
    )
    .get(sid, query, query) as { total?: number } | undefined
  const total = Number(totalRow?.total ?? 0)

  const searchSelect = `
    SELECT c.id, c.session_id, c.title, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count,
           (SELECT m.content FROM ai_messages m
             WHERE m.conversation_id = c.id AND m.role IN ${SEARCH_ROLES_SQL} AND TRIM(m.content) <> ''
             ORDER BY m.id DESC LIMIT 1) AS latest_content,
           (SELECT m.content FROM ai_messages m
             WHERE m.conversation_id = c.id AND m.role = 'user' AND TRIM(m.content) <> ''
             ORDER BY m.id ASC LIMIT 1) AS first_user,
           (instr(lower(c.title), lower(?)) > 0) AS title_matched
    FROM ai_conversations c
    WHERE c.session_id = ?
      AND (instr(lower(c.title), lower(?)) > 0
        OR EXISTS (
          SELECT 1 FROM ai_messages m
          WHERE m.conversation_id = c.id
            AND m.role IN ${SEARCH_ROLES_SQL}
            AND instr(lower(m.content), lower(?)) > 0
        ))
  `
  const rows = cursor
    ? (db
        .prepare(
          `${searchSelect}
           AND (c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))
           ORDER BY c.updated_at DESC, c.id DESC
           LIMIT ?`
        )
        .all(query, sid, query, query, cursor.updatedAt, cursor.updatedAt, cursor.id, limit + 1) as unknown as ConversationRow[])
    : (db
        .prepare(
          `${searchSelect}
           ORDER BY c.updated_at DESC, c.id DESC
           LIMIT ?`
        )
        .all(query, sid, query, query, limit + 1) as unknown as ConversationRow[])
  const nextCursor = nextConversationCursor(rows, limit)
  const pageRows = rows.slice(0, limit)

  const matchesByConversation = new Map<string, SearchMessageRow[]>()
  if (pageRows.length > 0) {
    const placeholders = pageRows.map(() => '?').join(', ')
    const matchRows = db
      .prepare(
        `SELECT conversation_id, id, content, role FROM ai_messages
         WHERE conversation_id IN (${placeholders})
           AND role IN ${SEARCH_ROLES_SQL}
           AND instr(lower(content), lower(?)) > 0
         ORDER BY conversation_id ASC, id ASC`
      )
      .all(...pageRows.map((r) => r.id), query) as unknown as SearchMessageRow[]
    for (const row of matchRows) {
      const list = matchesByConversation.get(row.conversation_id) ?? []
      if (list.length < MAX_MATCH_IDS_PER_CONVERSATION) list.push(row)
      matchesByConversation.set(row.conversation_id, list)
    }
  }

  const results: AiConversationSearchResult[] = pageRows.map((row) => {
    const summary = rowToSummary(row)
    const matches = matchesByConversation.get(row.id) ?? []
    const matchMessageIds = matches.map((m) => m.id)
    const titleMatched = Number(row.title_matched ?? 0) > 0
    const snippet =
      matches.length > 0
        ? makeMatchSnippet(matches[0].content, query)
        : summary.snippet ?? ''
    return {
      ...summary,
      titleMatched,
      matchMessageIds,
      matchCount: matchMessageIds.length,
      snippet
    }
  })

  return { results, nextCursor, total }
}

/** Creates a new conversation for a session. */
export function createConversation(sessionId: unknown, title?: unknown): AiConversationSummary {
  const sid = requireSessionId(sessionId)
  const cleanTitle = normalizeTitle(title)
  const id = randomUUID()
  const now = new Date().toISOString()
  getHistoryDb()
    .prepare(
      'INSERT INTO ai_conversations (id, session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(id, sid, cleanTitle, now, now)
  return {
    id,
    sessionId: sid,
    title: cleanTitle,
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
    snippet: '',
    fallbackTitle: ''
  }
}

/** Deletes a conversation and its messages. Returns true when a row was removed. */
export function deleteConversation(conversationId: unknown): boolean {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('缺少对话 ID')
  }
  const id = conversationId.trim()
  const db = getHistoryDb()
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM ai_messages WHERE conversation_id = ?').run(id)
    const res = db.prepare('DELETE FROM ai_conversations WHERE id = ?').run(id)
    db.exec('COMMIT')
    return Number(res?.changes ?? 0) > 0
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Returns true when the conversation exists and belongs to the given host. */
export function conversationExists(sessionId: unknown, conversationId: unknown): boolean {
  const sid = requireSessionId(sessionId)
  if (typeof conversationId !== 'string' || !conversationId.trim()) return false
  const row = getHistoryDb()
    .prepare('SELECT id FROM ai_conversations WHERE id = ? AND session_id = ?')
    .get(conversationId.trim(), sid) as { id: string } | undefined
  return Boolean(row)
}

/**
 * Ensures a conversation exists for the session.
 * - Prefers `preferredConversationId` when it belongs to the session.
 * - Otherwise reuses the newest conversation or creates one.
 * - Fills an empty title with the first prompt.
 */
export function ensureConversation(
  sessionId: string,
  title: string,
  preferredConversationId?: string
): string {
  const sid = requireSessionId(sessionId)
  const cleanTitle = normalizeTitle(title)
  const db = getHistoryDb()
  const fillTitle = (row: { id: string; title: string }): string => {
    if (!row.title || !row.title.trim()) {
      if (cleanTitle) {
        db.prepare('UPDATE ai_conversations SET title = ? WHERE id = ?').run(cleanTitle, row.id)
      }
    }
    return row.id
  }
  if (typeof preferredConversationId === 'string' && preferredConversationId.trim()) {
    const pref = preferredConversationId.trim()
    const row = db
      .prepare('SELECT id, title FROM ai_conversations WHERE id = ? AND session_id = ?')
      .get(pref, sid) as { id: string; title: string } | undefined
    if (row) return fillTitle(row)
  }
  const latest = getLatestConversation(sid)
  if (latest) return fillTitle(latest)
  return createConversation(sid, cleanTitle).id
}

export function appendMessage(
  conversationId: string,
  role: AiHistoryMessage['role'],
  content: string,
  reasoning?: string | null
): AiHistoryMessage | null {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('缺少对话 ID')
  }
  const text = typeof content === 'string' ? content.trim() : ''
  const think =
    typeof reasoning === 'string' && reasoning.trim()
      ? reasoning.trim().slice(0, MAX_CONTENT_LENGTH)
      : null
  if (!text && !think) return null
  const now = new Date().toISOString()
  const db = getHistoryDb()
  db.prepare(
    'INSERT INTO ai_messages (conversation_id, role, content, reasoning_content, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(
    conversationId.trim(),
    role,
    text.slice(0, MAX_CONTENT_LENGTH),
    think,
    now
  )
  db.prepare('UPDATE ai_conversations SET updated_at = ? WHERE id = ?').run(now, conversationId.trim())
  const inserted = db
    .prepare(
      'SELECT id, role, content, reasoning_content, created_at FROM ai_messages WHERE rowid = last_insert_rowid()'
    )
    .get() as MessageRow | undefined
  return inserted ? messageRowToHistory(inserted) : null
}

function messageRowToHistory(r: MessageRow): AiHistoryMessage {
  return {
    id: r.id,
    role: r.role as AiHistoryMessage['role'],
    content: r.content,
    reasoning: r.reasoning_content && r.reasoning_content.trim() ? r.reasoning_content : null,
    createdAt: r.created_at
  }
}

export function listConversationMessages(
  conversationId: string,
  limit = HISTORY_LIMIT
): AiHistoryMessage[] {
  if (typeof conversationId !== 'string' || !conversationId.trim()) return []
  const rows = getHistoryDb()
    .prepare(
      `SELECT id, role, content, reasoning_content, created_at FROM (
         SELECT id, role, content, reasoning_content, created_at FROM ai_messages
         WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`
    )
    .all(conversationId.trim(), Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as MessageRow[]
  return rows
    .filter((r) => r.role === 'user' || r.role === 'assistant' || r.role === 'tool')
    .map(messageRowToHistory)
}

const MESSAGE_SELECT = `SELECT id, role, content, reasoning_content, created_at FROM ai_messages`

/**
 * Reads one page of persisted messages for a conversation owned by a host.
 * Supports latest, before, after and around (match-centered) modes.
 */
export function getMessagePage(input: unknown): AiMessagePage {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的消息分页参数')
  }
  const o = input as Record<string, unknown>
  const sid = requireSessionId(o.sessionId)
  const convId = requireConversationId(o.conversationId)
  const limit = parseLimit(o.limit, MESSAGE_PAGE_DEFAULT, MESSAGE_PAGE_MAX)
  const beforeId = parseOptionalMessageId(o.beforeId, 'beforeId')
  const afterId = parseOptionalMessageId(o.afterId, 'afterId')
  const aroundId = parseOptionalMessageId(o.aroundId, 'aroundId')
  const modes = [beforeId, afterId, aroundId].filter((v) => v !== undefined).length
  if (modes > 1) throw new Error('无效的消息分页参数')

  const db = getHistoryDb()
  const owner = db
    .prepare('SELECT id FROM ai_conversations WHERE id = ? AND session_id = ?')
    .get(convId, sid) as { id: string } | undefined
  if (!owner) {
    return {
      conversationId: convId,
      exists: false,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false
    }
  }

  let rows: MessageRow[] = []
  if (aroundId !== undefined) {
    const center = db
      .prepare(
        `${MESSAGE_SELECT} WHERE id = ? AND conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL}`
      )
      .get(aroundId, convId) as MessageRow | undefined
    if (!center) {
      const beforeRows = db
        .prepare(
          `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id < ?
           ORDER BY id DESC LIMIT ?`
        )
        .all(convId, aroundId, limit) as unknown as MessageRow[]
      rows = beforeRows.slice().reverse()
    } else {
      const half = Math.floor((limit - 1) / 2)
      const beforeRows = half > 0
        ? (db
            .prepare(
              `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id < ?
               ORDER BY id DESC LIMIT ?`
            )
            .all(convId, center.id, half) as unknown as MessageRow[]).reverse()
        : []
      const remaining = Math.max(0, limit - 1 - beforeRows.length)
      const afterRows = remaining > 0
        ? (db
            .prepare(
              `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id > ?
               ORDER BY id ASC LIMIT ?`
            )
            .all(convId, center.id, remaining) as unknown as MessageRow[])
        : []
      rows = [...beforeRows, center, ...afterRows]
    }
  } else if (beforeId !== undefined) {
    const beforeRows = db
      .prepare(
        `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id < ?
         ORDER BY id DESC LIMIT ?`
      )
      .all(convId, beforeId, limit) as unknown as MessageRow[]
    rows = beforeRows.slice().reverse()
  } else if (afterId !== undefined) {
    rows = db
      .prepare(
        `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id > ?
         ORDER BY id ASC LIMIT ?`
      )
      .all(convId, afterId, limit) as unknown as MessageRow[]
  } else {
    const latestRows = db
      .prepare(
        `${MESSAGE_SELECT} WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL}
         ORDER BY id DESC LIMIT ?`
      )
      .all(convId, limit) as unknown as MessageRow[]
    rows = latestRows.slice().reverse()
  }

  const messages = rows.map(messageRowToHistory)
  const first = messages[0]
  const last = messages[messages.length - 1]
  const hasMoreBefore = first
    ? Boolean(
        db
          .prepare(
            `SELECT 1 AS present FROM ai_messages
             WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id < ? LIMIT 1`
          )
          .get(convId, first.id)
      )
    : false
  const hasMoreAfter = last
    ? Boolean(
        db
          .prepare(
            `SELECT 1 AS present FROM ai_messages
             WHERE conversation_id = ? AND role IN ${MESSAGE_ROLES_SQL} AND id > ? LIMIT 1`
          )
          .get(convId, last.id)
      )
    : false

  return {
    conversationId: convId,
    exists: true,
    messages,
    hasMoreBefore,
    hasMoreAfter
  }
}

export function getHistory(
  sessionId: unknown,
  limit?: number,
  conversationId?: unknown
): AiHistorySnapshot {
  const sid = requireSessionId(sessionId)
  const db = getHistoryDb()
  let convId: string | null = null
  if (typeof conversationId === 'string' && conversationId.trim()) {
    const row = db
      .prepare('SELECT id FROM ai_conversations WHERE id = ? AND session_id = ?')
      .get(conversationId.trim(), sid) as { id: string } | undefined
    if (!row) return { conversationId: null, messages: [] }
    convId = row.id
  } else {
    const latest = getLatestConversation(sid)
    convId = latest ? latest.id : null
  }
  if (!convId) return { conversationId: null, messages: [] }
  return { conversationId: convId, messages: listConversationMessages(convId, limit) }
}

export function clearHistory(sessionId: unknown): boolean {
  const sid = requireSessionId(sessionId)
  const db = getHistoryDb()
  const ids = db
    .prepare('SELECT id FROM ai_conversations WHERE session_id = ?')
    .all(sid) as unknown as Array<{ id: string }>
  db.exec('BEGIN')
  try {
    for (const { id } of ids) {
      db.prepare('DELETE FROM ai_messages WHERE conversation_id = ?').run(id)
    }
    db.prepare('DELETE FROM ai_conversations WHERE session_id = ?').run(sid)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return true
}

import { randomUUID } from 'crypto'
import type {
  AiConversationSummary,
  AiHistoryMessage,
  AiHistorySnapshot
} from '@shared/types'

/**
 * History persistence. Uses an injected DB provider so the module stays free of
 * Electron imports and can be unit tested with node:sqlite in-memory databases.
 */
export interface HistoryDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prepare(sql: string): any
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
}

const HISTORY_LIMIT = 200
const MAX_TITLE_LENGTH = 80
const MAX_CONTENT_LENGTH = 100_000

function requireSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('缺少会话 ID')
  }
  return sessionId.trim()
}

function normalizeTitle(title: unknown): string {
  if (typeof title !== 'string') return ''
  return title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH)
}

function getLatestConversation(sessionId: string): { id: string; title: string } | undefined {
  return getHistoryDb()
    .prepare(
      'SELECT id, title FROM ai_conversations WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1'
    )
    .get(sessionId) as { id: string; title: string } | undefined
}

/** Lists conversations for a session, newest first (max 50). */
export function listConversations(sessionId: unknown): AiConversationSummary[] {
  const sid = requireSessionId(sessionId)
  const rows = getHistoryDb()
    .prepare(
      `SELECT c.id, c.session_id, c.title, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count
       FROM ai_conversations c
       WHERE c.session_id = ?
       ORDER BY c.updated_at DESC
       LIMIT 50`
    )
    .all(sid) as unknown as ConversationRow[]
  return rows.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    title: r.title || '',
    messageCount: Number(r.message_count ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }))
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
    updatedAt: now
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
): void {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('缺少对话 ID')
  }
  const text = typeof content === 'string' ? content.trim() : ''
  const think =
    typeof reasoning === 'string' && reasoning.trim()
      ? reasoning.trim().slice(0, MAX_CONTENT_LENGTH)
      : null
  if (!text && !think) return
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
    .map((r) => ({
      id: r.id,
      role: r.role as AiHistoryMessage['role'],
      content: r.content,
      reasoning: r.reasoning_content && r.reasoning_content.trim() ? r.reasoning_content : null,
      createdAt: r.created_at
    }))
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

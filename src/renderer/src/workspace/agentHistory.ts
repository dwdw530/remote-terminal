import type { AiConversationSearchResult, AiHistoryMessage } from '@shared/types'

export type ConversationGroupKey = 'today' | 'yesterday' | 'week' | 'earlier'

export interface ConversationGroup<T> {
  key: ConversationGroupKey
  label: string
  items: T[]
}

/** Local-day start (00:00) for calendar grouping. */
function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Classifies an ISO timestamp into today / yesterday / last 7 days / earlier using local calendar days. */
export function conversationDayGroup(iso: string, now = new Date()): ConversationGroupKey {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return 'earlier'
  const today = startOfDay(now)
  const day = startOfDay(new Date(ms))
  const diffDays = Math.round((today - day) / 86_400_000)
  if (diffDays <= 0) return 'today'
  if (diffDays === 1) return 'yesterday'
  if (diffDays < 7) return 'week'
  return 'earlier'
}

export function formatDayLabel(key: ConversationGroupKey, iso?: string): string {
  if (key === 'today') return '今天'
  if (key === 'yesterday') return '昨天'
  if (key === 'week') return '近 7 天'
  if (iso) {
    const ms = Date.parse(iso)
    if (Number.isFinite(ms)) {
      const d = new Date(ms)
      return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
    }
  }
  return '更早'
}

/** Groups already-sorted search/list rows into calendar buckets while preserving order. */
export function groupConversationsByDay<T extends { updatedAt: string }>(
  items: readonly T[],
  now = new Date()
): ConversationGroup<T>[] {
  const order: ConversationGroupKey[] = ['today', 'yesterday', 'week', 'earlier']
  const buckets = new Map<ConversationGroupKey, T[]>()
  for (const item of items) {
    const key = conversationDayGroup(item.updatedAt, now)
    const list = buckets.get(key) ?? []
    list.push(item)
    buckets.set(key, list)
  }
  const groups: ConversationGroup<T>[] = []
  for (const key of order) {
    const list = buckets.get(key)
    if (!list || list.length === 0) continue
    groups.push({
      key,
      label: formatDayLabel(key, key === 'earlier' ? list[0].updatedAt : undefined),
      items: list
    })
  }
  return groups
}

export function formatClockTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '--:--'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatListTime(iso: string, now = new Date()): string {
  const key = conversationDayGroup(iso, now)
  if (key === 'today' || key === 'yesterday') return formatClockTime(iso)
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '--'
  const d = new Date(ms)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

export function formatFullDateTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '--'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Display title: stored title, then first user message, then a localized fallback key. */
export function conversationDisplayTitle(
  conversation: { title?: string; fallbackTitle?: string } | null | undefined
): string {
  const title = conversation?.title?.trim()
  if (title) return title
  const fallback = conversation?.fallbackTitle?.trim()
  if (fallback) return fallback
  return '新对话'
}

export interface HighlightSegment {
  text: string
  hit: boolean
}

/** Case-insensitive literal split for highlighting; rendered as text nodes (never HTML). */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const term = query.trim()
  if (!term) return [{ text, hit: false }]
  const lowerText = text.toLowerCase()
  const lowerTerm = term.toLowerCase()
  const segments: HighlightSegment[] = []
  let start = 0
  let idx = lowerText.indexOf(lowerTerm, start)
  while (idx !== -1) {
    if (idx > start) segments.push({ text: text.slice(start, idx), hit: false })
    segments.push({ text: text.slice(idx, idx + term.length), hit: true })
    start = idx + term.length
    idx = lowerText.indexOf(lowerTerm, start)
  }
  if (start < text.length) segments.push({ text: text.slice(start), hit: false })
  return segments.length > 0 ? segments : [{ text, hit: false }]
}

/** In-memory draft store keyed by host + conversation ID. Never persisted. */
export class DraftStore {
  private drafts = new Map<string, string>()

  private key(sessionId: string, conversationId: string): string {
    return `${sessionId}::${conversationId}`
  }

  get(sessionId: string, conversationId: string): string {
    return this.drafts.get(this.key(sessionId, conversationId)) ?? ''
  }

  set(sessionId: string, conversationId: string, text: string): void {
    if (!sessionId) return
    const key = this.key(sessionId, conversationId)
    if (text) this.drafts.set(key, text)
    else this.drafts.delete(key)
  }

  clear(sessionId: string, conversationId: string): void {
    this.drafts.delete(this.key(sessionId, conversationId))
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}::`
    for (const key of [...this.drafts.keys()]) {
      if (key.startsWith(prefix)) this.drafts.delete(key)
    }
  }
}

/** IDs of search-hit messages (same message counted once). */
export function matchMessageIds(result: AiConversationSearchResult | null | undefined): number[] {
  if (!result) return []
  const seen = new Set<number>()
  const out: number[] = []
  for (const id of result.matchMessageIds ?? []) {
    if (!Number.isInteger(id) || id < 1 || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Returns persisted message IDs matching a query literally (for traversal inside preview). */
export function messageIdsContaining(messages: readonly AiHistoryMessage[], query: string): number[] {
  const term = query.trim().toLowerCase()
  if (!term) return []
  return messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.toLowerCase().includes(term))
    .map((m) => m.id)
}

/** Checks whether a message array already contains the persisted ID. */
export function hasMessageId(messages: readonly AiHistoryMessage[], id: number | null | undefined): boolean {
  if (typeof id !== 'number') return false
  return messages.some((m) => m.id === id)
}

/** Role label for preview/transcript rendering. */
export function roleLabel(role: AiHistoryMessage['role']): string {
  if (role === 'user') return '你'
  if (role === 'assistant') return 'Agent'
  return '工具'
}

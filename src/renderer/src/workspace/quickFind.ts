/** Pure filtering/ranking for the global quick-find dialog. */

export type QuickFindCategory = 'all' | 'panes' | 'sessions' | 'actions' | 'commands'
export type QuickFindKind = 'pane' | 'session' | 'action' | 'command'

export interface QuickFindItemLike {
  id: string
  kind: QuickFindKind
  /** Visible title in the current language. */
  title: string
  /** Secondary line (host / group / shortcut / scope). */
  subtitle: string
  /** Additional detail shown for the selected result. */
  detail?: string
  /** Both Chinese and English searchable text. */
  searchText: string
}

export const QUICK_FIND_CATEGORIES: readonly QuickFindCategory[] = [
  'all',
  'panes',
  'sessions',
  'actions',
  'commands'
]

export function categoryIncludes(category: QuickFindCategory, kind: QuickFindKind): boolean {
  if (category === 'all') return kind !== 'command'
  if (category === 'panes') return kind === 'pane'
  if (category === 'sessions') return kind === 'session'
  if (category === 'actions') return kind === 'action'
  return kind === 'command'
}

function tokenScore(text: string, token: string): number {
  if (!token) return 0
  if (text === token) return 120
  if (text.startsWith(token)) return 90
  const boundary = new RegExp(`(^|[\\s/·:._-])${escapeRegExp(token)}`)
  const boundaryHit = boundary.test(text)
  // Single ASCII letters/numbers should only match a whole word; otherwise a
  // query like "分组 A" would match "example" anywhere in the text.
  if (token.length === 1 && /[a-z0-9]/i.test(token)) return boundaryHit ? 70 : 0
  if (boundaryHit) return 70
  if (text.includes(token)) return 50
  return 0
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function scoreItem(item: QuickFindItemLike, tokens: string[]): number {
  const text = `${item.title} ${item.subtitle} ${item.searchText}`.toLowerCase()
  let score = 0
  for (const token of tokens) {
    const s = tokenScore(text, token)
    if (s === 0) return 0
    score += s
  }
  // Prefer title matches slightly over body-only matches.
  const title = item.title.toLowerCase()
  for (const token of tokens) {
    if (title.includes(token)) score += 10
  }
  return score
}

export function filterQuickFindItems<T extends QuickFindItemLike>(
  items: readonly T[],
  query: string,
  category: QuickFindCategory
): T[] {
  const visible = items.filter((item) => categoryIncludes(category, item.kind))
  const q = (query ?? '').trim().toLowerCase()
  if (!q) return [...visible]
  const tokens = q.split(/\s+/).filter(Boolean)
  const scored = visible
    .map((item, index) => ({ item, index, score: scoreItem(item, tokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map((entry) => entry.item)
}

export const SFTP_HISTORY_LIMIT = 50

export interface SftpNavState {
  path: string
  /** Previous paths, most recent last, for the Back button. */
  history: string[]
}

export interface SftpBreadcrumb {
  label: string
  path: string
}

export interface SftpSessionView {
  path: string
  history: string[]
  selected: string[]
  scrollTop: number
}

/** Normalizes POSIX remote paths; relative fragments resolve against `/`. */
export function normalizeRemotePath(path: string): string {
  const raw = (path || '/').trim().replace(/\\/g, '/')
  const parts: string[] = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return `/${parts.join('/')}`
}

export function remoteParentPath(path: string): string | null {
  const normalized = normalizeRemotePath(path)
  if (normalized === '/') return null
  const index = normalized.lastIndexOf('/')
  return index <= 0 ? '/' : normalized.slice(0, index)
}

export function remoteJoinPath(dir: string, name: string): string {
  const base = normalizeRemotePath(dir)
  const clean = name.replace(/^\/+/, '')
  return base === '/' ? `/${clean}` : `${base}/${clean}`
}

export function remoteBreadcrumbs(path: string): SftpBreadcrumb[] {
  const normalized = normalizeRemotePath(path)
  const crumbs: SftpBreadcrumb[] = [{ label: '/', path: '/' }]
  if (normalized === '/') return crumbs
  let current = ''
  for (const part of normalized.split('/').filter(Boolean)) {
    current += `/${part}`
    crumbs.push({ label: part, path: current })
  }
  return crumbs
}

export function createSftpNavState(path = '/'): SftpNavState {
  return { path: normalizeRemotePath(path), history: [] }
}

/** Navigates to a directory, pushing the previous path onto the Back stack. */
export function sftpNavigate(state: SftpNavState, nextPath: string): SftpNavState {
  const target = normalizeRemotePath(nextPath)
  if (target === state.path) return state
  const history = [...state.history, state.path].slice(-SFTP_HISTORY_LIMIT)
  return { path: target, history }
}

export function sftpGoBack(state: SftpNavState): { state: SftpNavState; path: string | null } {
  if (state.history.length === 0) return { state, path: null }
  const history = state.history.slice(0, -1)
  const path = state.history[state.history.length - 1]
  return { state: { path, history }, path }
}

export function sftpGoUp(state: SftpNavState): { state: SftpNavState; path: string | null } {
  const parent = remoteParentPath(state.path)
  if (!parent) return { state, path: null }
  return { state: sftpNavigate(state, parent), path: parent }
}

export function createSftpSessionView(path = '/'): SftpSessionView {
  return { path: normalizeRemotePath(path), history: [], selected: [], scrollTop: 0 }
}

export function cloneSftpSessionView(view: SftpSessionView): SftpSessionView {
  return {
    path: normalizeRemotePath(view.path),
    history: view.history.slice(-SFTP_HISTORY_LIMIT),
    selected: [...view.selected],
    scrollTop: Number.isFinite(view.scrollTop) && view.scrollTop > 0 ? view.scrollTop : 0
  }
}

/** Restores a per-session view or creates a fresh one for a newly visited host. */
export function restoreSftpSessionView(
  store: Readonly<Record<string, SftpSessionView>>,
  sessionId: string,
  fallbackPath = '/'
): SftpSessionView {
  const saved = sessionId ? store[sessionId] : undefined
  if (saved) return cloneSftpSessionView(saved)
  return createSftpSessionView(fallbackPath)
}

export function saveSftpSessionView(
  store: Readonly<Record<string, SftpSessionView>>,
  sessionId: string,
  view: SftpSessionView
): Record<string, SftpSessionView> {
  if (!sessionId) return { ...store }
  return { ...store, [sessionId]: cloneSftpSessionView(view) }
}

/** A pending pane has no listing. A missing target means the server's home, never the last pane's path. */
export function sftpSessionReadPath(
  sessionId: string,
  current: { id: string; listing: { path: string } } | null,
  views: Readonly<Record<string, SftpSessionView>>
): string | undefined {
  if (!sessionId) return undefined
  return current?.id === sessionId ? current.listing.path : views[sessionId]?.path
}

/** Per-directory scroll memory so returning to a visited directory keeps a sensible position. */
export type SftpScrollMemory = Record<string, number>

export function rememberScroll(
  memory: Readonly<SftpScrollMemory>,
  key: string,
  top: number
): SftpScrollMemory {
  const next = Number.isFinite(top) && top > 0 ? Math.round(top) : 0
  if (memory[key] === next) return memory
  return { ...memory, [key]: next }
}

export function scrollForPath(memory: Readonly<SftpScrollMemory>, key: string): number {
  const value = memory[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export interface SftpRemoteLoadGate {
  hidden: boolean
  pendingOnly: boolean
  connected: boolean
  allowConnect: boolean
}

/**
 * Hidden panels and restored pending panes never list remote directories.
 * A disconnected session only loads on an explicit user browsing action.
 */
export function sftpRemoteLoadBlockReason(
  gate: SftpRemoteLoadGate
): 'hidden' | 'pending' | 'disconnected' | null {
  if (gate.hidden) return 'hidden'
  if (gate.pendingOnly) return 'pending'
  if (!gate.connected && !gate.allowConnect) return 'disconnected'
  return null
}

export interface BookmarkJumpGuard {
  requestSeq: number
  activeSeq: number
  hidden: boolean
  currentSessionId: string
  requestSessionId: string
}

/** A bookmark response may apply only if it is still the latest jump for the same visible session. */
export function bookmarkJumpResultIsCurrent(guard: BookmarkJumpGuard): boolean {
  if (guard.hidden) return false
  if (guard.requestSeq !== guard.activeSeq) return false
  return guard.requestSessionId !== '' && guard.requestSessionId === guard.currentSessionId
}

export interface SftpRefreshTarget {
  sessionId: string
  path: string | undefined
  refreshSeq: number
  jumpSeq: number
  readSeq: number
}

/** A refresh may replace rows, never navigate. A round trip to the same path still invalidates it. */
export function sftpRefreshResultIsCurrent(start: SftpRefreshTarget, current: SftpRefreshTarget): boolean {
  return Boolean(start.path) &&
    start.path === current.path &&
    start.sessionId === current.sessionId &&
    start.refreshSeq === current.refreshSeq &&
    start.jumpSeq === current.jumpSeq &&
    start.readSeq === current.readSeq
}

/** Applies a restored selection only to entries that still exist in the current listing. */
export function filterExistingSelection(
  selected: readonly string[],
  entryPaths: readonly string[]
): string[] {
  const available = new Set(entryPaths)
  const seen = new Set<string>()
  const out: string[] = []
  for (const path of selected) {
    if (available.has(path) && !seen.has(path)) {
      seen.add(path)
      out.push(path)
    }
  }
  return out
}

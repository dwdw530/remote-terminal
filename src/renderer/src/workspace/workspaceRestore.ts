import type {
  PaneMeta,
  SplitDirection,
  WorkspaceTab
} from './layout'

function collectPaneIds(node: WorkspaceTab['root']): string[] {
  if (node.kind === 'leaf') return [node.paneId]
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)]
}

/**
 * Versioned, whitelisted workspace snapshot stored in localStorage.
 * Only SSH session IDs, layout structure, directions, ratios, order and active
 * positions are persisted; names and addresses always come from the latest
 * session list, and runtime pane/tab IDs are allocated fresh on restore.
 */
export const WORKSPACE_STORAGE_KEY = 'rt:workspace-v1'
export const WORKSPACE_SNAPSHOT_VERSION = 1
export const WORKSPACE_MAX_BYTES = 64 * 1024
export const WORKSPACE_MAX_TABS = 20
export const WORKSPACE_MAX_PANES = 40
export const WORKSPACE_MAX_DEPTH = 8
export const WORKSPACE_RATIO_MIN = 0.15
export const WORKSPACE_RATIO_MAX = 0.85

export interface SavedPane {
  /** Local index inside the snapshot used to resolve duplicate hosts deterministically. */
  key: string
  sessionId: string
}

export interface SavedLeaf {
  kind: 'leaf'
  pane: string
}

export interface SavedSplit {
  kind: 'split'
  id: string
  direction: SplitDirection
  ratio: number
  first: SavedNode
  second: SavedNode
}

export type SavedNode = SavedLeaf | SavedSplit

export interface SavedTab {
  root: SavedNode
  activePane: string
}

export interface WorkspaceSnapshot {
  version: number
  activeTab: number
  tabs: SavedTab[]
  panes: Record<string, SavedPane>
}

type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface RestoredWorkspace {
  tabs: WorkspaceTab[]
  activeTabId: string | null
  panes: Record<string, PaneMeta>
  skippedPanes: number
  skippedTabs: number
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return text.length
}

function clampRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0.5
  const clamped = Math.max(WORKSPACE_RATIO_MIN, Math.min(WORKSPACE_RATIO_MAX, value))
  return Math.round(clamped * 10000) / 10000
}

/** Serializes live tabs into the versioned whitelist format; returns null when there is nothing to save. */
export function serializeWorkspace(
  tabs: readonly WorkspaceTab[],
  activeTabId: string | null,
  panes: Record<string, PaneMeta>
): WorkspaceSnapshot | null {
  if (tabs.length === 0) return null
  const savedPanes: Record<string, SavedPane> = {}
  const paneIndex = new Map<string, string>()
  let paneCount = 0

  const saveNode = (node: WorkspaceTab['root'], depth: number): SavedNode | null => {
    if (depth > WORKSPACE_MAX_DEPTH) return null
    if (node.kind === 'leaf') {
      const meta = panes[node.paneId]
      if (!meta || paneCount >= WORKSPACE_MAX_PANES) return null
      let key = paneIndex.get(node.paneId)
      if (!key) {
        key = `p${paneCount}`
        paneIndex.set(node.paneId, key)
        savedPanes[key] = { key, sessionId: meta.sessionId }
        paneCount += 1
      }
      return { kind: 'leaf', pane: key }
    }
    const first = saveNode(node.first, depth + 1)
    const second = saveNode(node.second, depth + 1)
    if (!first && !second) return null
    if (!first) return second
    if (!second) return first
    return {
      kind: 'split',
      id: `s${node.id}`,
      direction: node.direction === 'vertical' ? 'vertical' : 'horizontal',
      ratio: clampRatio(node.ratio),
      first,
      second
    }
  }

  const savedTabs: SavedTab[] = []
  let activeIndex = 0
  for (const tab of tabs) {
    if (savedTabs.length >= WORKSPACE_MAX_TABS) break
    const root = saveNode(tab.root, 0)
    if (!root) continue
    const activeKey = paneIndex.get(tab.activePaneId)
    const keys = collectSavedPaneKeys(root)
    if (tab.tabId === activeTabId) activeIndex = savedTabs.length
    savedTabs.push({
      root,
      activePane: activeKey && keys.includes(activeKey) ? activeKey : keys[0] ?? ''
    })
  }
  if (savedTabs.length === 0) return null
  return {
    version: WORKSPACE_SNAPSHOT_VERSION,
    activeTab: Math.max(0, Math.min(savedTabs.length - 1, activeIndex)),
    tabs: savedTabs,
    panes: savedPanes
  }
}

function collectSavedPaneKeys(node: SavedNode): string[] {
  if (node.kind === 'leaf') return [node.pane]
  return [...collectSavedPaneKeys(node.first), ...collectSavedPaneKeys(node.second)]
}

/** Writes the snapshot; best-effort and never throws. Empty tabs remove the snapshot. */
export function writeWorkspace(
  tabs: readonly WorkspaceTab[],
  activeTabId: string | null,
  panes: Record<string, PaneMeta>,
  storage: StorageLike | null = defaultStorage()
): boolean {
  if (!storage) return false
  try {
    if (tabs.length === 0) {
      storage.removeItem(WORKSPACE_STORAGE_KEY)
      return true
    }
    const snapshot = serializeWorkspace(tabs, activeTabId, panes)
    if (!snapshot) {
      storage.removeItem(WORKSPACE_STORAGE_KEY)
      return true
    }
    const raw = JSON.stringify(snapshot)
    if (byteLength(raw) > WORKSPACE_MAX_BYTES) return false
    storage.setItem(WORKSPACE_STORAGE_KEY, raw)
    return true
  } catch {
    return false
  }
}

/** Removes the saved workspace snapshot; best-effort. */
export function clearWorkspace(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.removeItem(WORKSPACE_STORAGE_KEY)
  } catch {
    // Storage unavailable; clearing is best-effort.
  }
}

/** True when a snapshot key exists, even if its contents are corrupt. */
export function hasWorkspaceSnapshot(storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false
  try {
    return storage.getItem(WORKSPACE_STORAGE_KEY) !== null
  } catch {
    return false
  }
}

function isValidDirection(value: unknown): value is SplitDirection {
  return value === 'horizontal' || value === 'vertical'
}

function parseSavedNode(
  raw: unknown,
  depth: number,
  paneKeys: Set<string>,
  nodeBudget: { left: number }
): SavedNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (depth > WORKSPACE_MAX_DEPTH || nodeBudget.left <= 0) return null
  const o = raw as Record<string, unknown>
  if (o.kind === 'leaf') {
    if (typeof o.pane !== 'string' || !paneKeys.has(o.pane)) return null
    nodeBudget.left -= 1
    return { kind: 'leaf', pane: o.pane }
  }
  if (o.kind === 'split') {
    if (!isValidDirection(o.direction)) return null
    if (typeof o.id !== 'string' || !o.id || o.id.length > 80) return null
    nodeBudget.left -= 1
    const first = parseSavedNode(o.first, depth + 1, paneKeys, nodeBudget)
    const second = parseSavedNode(o.second, depth + 1, paneKeys, nodeBudget)
    if (!first && !second) return null
    if (!first) return second
    if (!second) return first
    return {
      kind: 'split',
      id: o.id,
      direction: o.direction,
      ratio: clampRatio(o.ratio),
      first,
      second
    }
  }
  return null
}

/** Parses and validates raw JSON into a snapshot, or returns null when unusable. */
export function parseWorkspaceSnapshot(raw: unknown): WorkspaceSnapshot | null {
  if (typeof raw !== 'string' || !raw || byteLength(raw) > WORKSPACE_MAX_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  if (o.version !== WORKSPACE_SNAPSHOT_VERSION) return null
  if (!Array.isArray(o.tabs) || o.tabs.length === 0 || o.tabs.length > WORKSPACE_MAX_TABS) {
    return null
  }
  if (!o.panes || typeof o.panes !== 'object' || Array.isArray(o.panes)) return null
  const rawPanes = o.panes as Record<string, unknown>
  const panes: Record<string, SavedPane> = {}
  const paneKeys = new Set<string>()
  for (const [key, value] of Object.entries(rawPanes)) {
    if (key.length > 32) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const pane = value as Record<string, unknown>
    if (typeof pane.sessionId !== 'string' || !pane.sessionId.trim() || pane.sessionId.length > 128) {
      continue
    }
    if (Object.keys(panes).length >= WORKSPACE_MAX_PANES) break
    panes[key] = { key, sessionId: pane.sessionId.trim() }
    paneKeys.add(key)
  }
  if (Object.keys(panes).length === 0) return null

  const tabs: SavedTab[] = []
  const nodeBudget = { left: WORKSPACE_MAX_PANES * 2 + WORKSPACE_MAX_TABS }
  for (const rawTab of o.tabs) {
    if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) continue
    const tab = rawTab as Record<string, unknown>
    const root = parseSavedNode(tab.root, 0, paneKeys, nodeBudget)
    if (!root) continue
    const keys = collectSavedPaneKeys(root)
    const activePane =
      typeof tab.activePane === 'string' && keys.includes(tab.activePane)
        ? tab.activePane
        : keys[0] ?? ''
    tabs.push({ root, activePane })
  }
  if (tabs.length === 0) return null
  const activeTabRaw =
    typeof o.activeTab === 'number' && Number.isFinite(o.activeTab) ? Math.floor(o.activeTab) : 0
  const activeTab = Math.max(0, Math.min(tabs.length - 1, activeTabRaw))
  return { version: WORKSPACE_SNAPSHOT_VERSION, activeTab, tabs, panes }
}

/** Reads the raw snapshot from storage; corrupt data returns null and never throws. */
export function readWorkspaceSnapshot(
  storage: StorageLike | null = defaultStorage()
): WorkspaceSnapshot | null {
  if (!storage) return null
  try {
    return parseWorkspaceSnapshot(storage.getItem(WORKSPACE_STORAGE_KEY))
  } catch {
    return null
  }
}

export interface RestoreOptions {
  /** Allocates unique runtime IDs; defaults to a local monotonic generator. */
  makeId?: (prefix: string) => string
}

/**
 * Converts a snapshot into live workspace state, keeping only SSH sessions that
 * still exist, lifting single children, dropping empty tabs and falling back
 * active positions to valid leaves.
 */
export function restoreWorkspace(
  snapshot: WorkspaceSnapshot | null,
  sessions: readonly { id: string; type: string; name: string }[],
  options: RestoreOptions = {}
): RestoredWorkspace {
  const empty: RestoredWorkspace = {
    tabs: [],
    activeTabId: null,
    panes: {},
    skippedPanes: 0,
    skippedTabs: 0
  }
  if (!snapshot) return empty
  const makeId = options.makeId ?? ((prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 9)}`)
  const sshById = new Map<string, { id: string; name: string }>()
  for (const s of sessions) {
    if (s.type === 'ssh') sshById.set(s.id, { id: s.id, name: s.name })
  }
  const panes: Record<string, PaneMeta> = {}
  const paneKeyToRuntime = new Map<string, string>()
  const usedPaneKeys = new Set<string>()
  let skippedPanes = 0

  const restoreNode = (node: SavedNode): WorkspaceTab['root'] | null => {
    if (node.kind === 'leaf') {
      const saved = snapshot.panes[node.pane]
      const session = saved ? sshById.get(saved.sessionId) : undefined
      if (!saved || !session || usedPaneKeys.has(node.pane)) {
        skippedPanes += 1
        return null
      }
      usedPaneKeys.add(node.pane)
      const runtimeId = makeId('pane')
      paneKeyToRuntime.set(node.pane, runtimeId)
      panes[runtimeId] = { paneId: runtimeId, sessionId: session.id, title: session.name }
      return { kind: 'leaf', paneId: runtimeId }
    }
    const first = restoreNode(node.first)
    const second = restoreNode(node.second)
    if (!first && !second) return null
    if (!first) return second
    if (!second) return first
    return {
      kind: 'split',
      id: makeId('split'),
      direction: node.direction,
      ratio: clampRatio(node.ratio),
      first,
      second
    }
  }

  const tabs: WorkspaceTab[] = []
  let activeTabId: string | null = null
  let skippedTabs = 0
  snapshot.tabs.forEach((savedTab, index) => {
    const root = restoreNode(savedTab.root)
    if (!root) {
      skippedTabs += 1
      return
    }
    const paneIds = collectPaneIds(root)
    const mappedActive = paneKeyToRuntime.get(savedTab.activePane)
    const activePaneId =
      mappedActive && paneIds.includes(mappedActive) ? mappedActive : paneIds[0]
    const activeMeta = panes[activePaneId]
    const tabId = makeId('tab')
    const title = activeMeta?.title ?? ''
    if (index === snapshot.activeTab) activeTabId = tabId
    tabs.push({ tabId, title, root, activePaneId })
  })
  if (!activeTabId && tabs.length > 0) activeTabId = tabs[0].tabId
  // Tab titles follow the active leaf's session name for legacy consumers.
  return { tabs, activeTabId, panes, skippedPanes, skippedTabs }
}

import type {
  SessionColor,
  SessionGroupRecord,
  SessionInput,
  SessionRecord,
  SessionType
} from './types'

const DEFAULT_COPY_RDP_OPTIONS = {
  displayMode: 'window' as const,
  multiMonitor: false,
  width: null,
  height: null,
  clipboard: false,
  drives: [] as string[],
  audio: 'local' as const,
  performance: 'auto' as const
}

export const SESSION_COLORS: readonly SessionColor[] = [
  'slate',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'indigo',
  'purple',
  'pink'
]

export const MAX_TAGS = 12
export const MAX_TAG_LENGTH = 32
export const MAX_NOTE_LENGTH = 2000
export const MAX_GROUP_NAME_LENGTH = 64
export const MAX_GROUP_DEPTH = 8

export function validateSessionColor(value: unknown): SessionColor | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new Error('无效的会话颜色')
  if (!(SESSION_COLORS as readonly string[]).includes(value)) {
    throw new Error('无效的会话颜色')
  }
  return value as SessionColor
}

export function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('无效的标签列表')
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('无效的标签')
    const tag = item.trim()
    if (!tag) continue
    if (tag.length > MAX_TAG_LENGTH) throw new Error(`标签长度不能超过 ${MAX_TAG_LENGTH} 个字符`)
    if (!seen.has(tag)) {
      seen.add(tag)
      result.push(tag)
    }
  }
  if (result.length > MAX_TAGS) throw new Error(`标签数量不能超过 ${MAX_TAGS} 个`)
  return result
}

export function normalizeNote(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('无效的备注')
  const note = value.replace(/\r\n/g, '\n')
  if (note.length > MAX_NOTE_LENGTH) {
    throw new Error(`备注长度不能超过 ${MAX_NOTE_LENGTH} 个字符`)
  }
  return note
}

export function normalizeGroupName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('分组名称不能为空')
  const name = value.trim()
  if (!name) throw new Error('分组名称不能为空')
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    throw new Error(`分组名称不能超过 ${MAX_GROUP_NAME_LENGTH} 个字符`)
  }
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) throw new Error('分组名称不能包含控制字符')
  }
  return name
}

/* ---------- Group tree & derived views (renderer + tests) ---------- */

export interface SessionGroupNode {
  group: SessionGroupRecord
  depth: number
  path: string[]
  children: SessionGroupNode[]
  sessions: SessionRecord[]
}

export interface SessionTree {
  roots: SessionGroupNode[]
  ungrouped: SessionRecord[]
}

function compareOrder<T extends { sortOrder?: number; id: string }>(a: T, b: T): number {
  const ao = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder) ? a.sortOrder : 0
  const bo = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder) ? b.sortOrder : 0
  if (ao !== bo) return ao - bo
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function findGroupPath(
  groups: readonly SessionGroupRecord[],
  groupId: string | null | undefined
): SessionGroupRecord[] {
  if (!groupId) return []
  const byId = new Map(groups.map((group) => [group.id, group]))
  const path: SessionGroupRecord[] = []
  const seen = new Set<string>()
  let current = byId.get(groupId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = current.parentId ? byId.get(current.parentId) : undefined
  }
  return path
}

export function groupPathNames(
  groups: readonly SessionGroupRecord[],
  groupId: string | null | undefined
): string[] {
  return findGroupPath(groups, groupId).map((group) => group.name)
}

export function buildSessionTree(
  groups: readonly SessionGroupRecord[],
  sessions: readonly SessionRecord[]
): SessionTree {
  const groupIds = new Set(groups.map((group) => group.id))
  const childrenByParent = new Map<string | null, SessionGroupRecord[]>()
  for (const group of groups) {
    const parentKey = group.parentId && groupIds.has(group.parentId) ? group.parentId : null
    const list = childrenByParent.get(parentKey) ?? []
    list.push(group)
    childrenByParent.set(parentKey, list)
  }
  for (const list of childrenByParent.values()) list.sort(compareOrder)

  const sessionsByGroup = new Map<string | null, SessionRecord[]>()
  for (const session of sessions) {
    const key = session.groupId && groupIds.has(session.groupId) ? session.groupId : null
    const list = sessionsByGroup.get(key) ?? []
    list.push(session)
    sessionsByGroup.set(key, list)
  }
  for (const list of sessionsByGroup.values()) list.sort(compareOrder)

  const visited = new Set<string>()
  const buildNode = (
    group: SessionGroupRecord,
    depth: number,
    parentPath: string[]
  ): SessionGroupNode => {
    visited.add(group.id)
    const path = [...parentPath, group.name]
    const childGroups = (childrenByParent.get(group.id) ?? []).filter(
      (child) => !visited.has(child.id)
    )
    return {
      group,
      depth,
      path,
      children: childGroups.map((child) => buildNode(child, depth + 1, path)),
      sessions: sessionsByGroup.get(group.id) ?? []
    }
  }

  const roots = (childrenByParent.get(null) ?? []).map((group) => {
    if (visited.has(group.id)) {
      return { group, depth: 1, path: [group.name], children: [], sessions: sessionsByGroup.get(group.id) ?? [] }
    }
    return buildNode(group, 1, [])
  })
  return { roots, ungrouped: sessionsByGroup.get(null) ?? [] }
}

/** Flattens the tree in display order (subgroups before direct sessions per group). */
export function flattenTreeSessions(tree: SessionTree): SessionRecord[] {
  const out: SessionRecord[] = []
  const walk = (node: SessionGroupNode): void => {
    for (const child of node.children) walk(child)
    out.push(...node.sessions)
  }
  for (const root of tree.roots) walk(root)
  out.push(...tree.ungrouped)
  return out
}

export function flattenTreeGroups(tree: SessionTree): SessionGroupRecord[] {
  const out: SessionGroupRecord[] = []
  const walk = (node: SessionGroupNode): void => {
    out.push(node.group)
    for (const child of node.children) walk(child)
  }
  for (const root of tree.roots) walk(root)
  return out
}

export function sessionMatchesQuery(
  session: SessionRecord,
  groups: readonly SessionGroupRecord[],
  query: string
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const path = groupPathNames(groups, session.groupId).join(' / ')
  const haystack = [
    session.name ?? '',
    session.host ?? '',
    session.username ?? '',
    path,
    session.note ?? '',
    ...(Array.isArray(session.tags) ? session.tags : [])
  ]
    .join('\n')
    .toLowerCase()
  return q.split(/\s+/).every((token) => haystack.includes(token))
}

export type ProtocolFilter = 'all' | 'ssh' | 'rdp'

export interface SessionFilterState {
  query: string
  protocol: ProtocolFilter
  connectedOnly: boolean
  connectionStates: Record<string, string>
}

export function sessionMatchesFilter(
  session: SessionRecord,
  groups: readonly SessionGroupRecord[],
  filter: SessionFilterState
): boolean {
  if (filter.protocol !== 'all' && session.type !== filter.protocol) return false
  if (filter.connectedOnly) {
    if (session.type !== 'ssh') return false
    if (filter.connectionStates[session.id] !== 'connected') return false
  }
  return sessionMatchesQuery(session, groups, filter.query)
}

/** Prunes the tree to sessions matching the filter, keeping ancestor groups. */
export function filterSessionTree(
  tree: SessionTree,
  groups: readonly SessionGroupRecord[],
  filter: SessionFilterState
): { tree: SessionTree; matched: SessionRecord[] } {
  const matched: SessionRecord[] = []
  const filterNode = (node: SessionGroupNode): SessionGroupNode | null => {
    const children = node.children
      .map((child) => filterNode(child))
      .filter((child): child is SessionGroupNode => child !== null)
    const sessions = node.sessions.filter((session) => {
      const ok = sessionMatchesFilter(session, groups, filter)
      if (ok) matched.push(session)
      return ok
    })
    if (children.length === 0 && sessions.length === 0) return null
    return { ...node, children, sessions }
  }
  const roots = tree.roots
    .map((root) => filterNode(root))
    .filter((root): root is SessionGroupNode => root !== null)
  const ungrouped = tree.ungrouped.filter((session) => {
    const ok = sessionMatchesFilter(session, groups, filter)
    if (ok) matched.push(session)
    return ok
  })
  return { tree: { roots, ungrouped }, matched }
}

/** null means no choice yet. A lost target must be reselected before sending. */
export function resolveSshTarget(
  sessions: readonly Pick<SessionRecord, 'id' | 'type'>[],
  current: string | null,
  activated: string | null
): string | null {
  const valid = (id: string) => sessions.some((s) => s.type === 'ssh' && s.id === id)
  if (activated && valid(activated)) return activated
  if (current === null) return sessions.find((s) => s.type === 'ssh')?.id ?? null
  return valid(current) ? current : ''
}

export function getFavoriteSessions(sessions: readonly SessionRecord[]): SessionRecord[] {
  return sessions.filter((session) => session.isFavorite === true)
}

export function getRecentSessions(
  sessions: readonly SessionRecord[],
  limit = 10
): SessionRecord[] {
  return sessions
    .filter(
      (session) =>
        typeof session.lastUsedAt === 'string' &&
        session.lastUsedAt.trim() !== '' &&
        Number.isFinite(Date.parse(session.lastUsedAt))
    )
    .sort((a, b) => {
      const diff = Date.parse(b.lastUsedAt as string) - Date.parse(a.lastUsedAt as string)
      if (diff !== 0) return diff
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .slice(0, limit)
}

export function countGroupChildren(
  groups: readonly SessionGroupRecord[],
  sessions: readonly SessionRecord[],
  groupId: string
): { directGroups: number; directSessions: number } {
  return {
    directGroups: groups.filter((group) => group.parentId === groupId).length,
    directSessions: sessions.filter((session) => session.groupId === groupId).length
  }
}

/* ---------- Session duplication (menu "copy config") ---------- */

export function buildCopySessionInput(session: SessionRecord, copyName: string): SessionInput {
  const rdpBase = session.rdpOptions ? session.rdpOptions : DEFAULT_COPY_RDP_OPTIONS
  const rdpOptions =
    session.type === 'rdp'
      ? {
          ...rdpBase,
          // Local resource sharing must be re-enabled explicitly for a copy.
          drives: [],
          clipboard: false
        }
      : null
  return {
    name: copyName,
    type: session.type,
    host: session.host,
    port: session.port,
    username: session.username,
    authType: session.authType,
    keyPath: session.keyPath,
    password: '',
    jumpSessionId: session.jumpSessionId,
    proxyType: session.proxyType,
    proxyHost: session.proxyHost,
    proxyPort: session.proxyPort,
    proxyUsername: session.proxyUsername,
    proxyPassword: '',
    clearProxySecret: false,
    groupId: session.groupId ?? null,
    isFavorite: session.isFavorite === true,
    note: session.note ?? '',
    tags: Array.isArray(session.tags) ? [...session.tags] : [],
    color: session.color ?? null,
    rdpOptions
  }
}

export function suggestCopyName(baseName: string, existingNames: readonly string[], suffix = '副本'): string {
  const used = new Set(existingNames.map((name) => name.trim()))
  const trimmed = baseName.trim() || 'session'
  let candidate = `${trimmed} (${suffix})`
  let counter = 2
  while (used.has(candidate)) {
    candidate = `${trimmed} (${suffix} ${counter})`
    counter += 1
  }
  return candidate
}

export function sortSessionsByOrder(sessions: readonly SessionRecord[]): SessionRecord[] {
  return [...sessions].sort(compareOrder)
}

export function sortGroupsByOrder(groups: readonly SessionGroupRecord[]): SessionGroupRecord[] {
  return [...groups].sort(compareOrder)
}

export function nextSortOrderInGroup(
  sessions: readonly SessionRecord[],
  groupId: string | null
): number {
  let max = -1
  for (const session of sessions) {
    if ((session.groupId ?? null) !== groupId) continue
    if (typeof session.sortOrder === 'number' && session.sortOrder > max) {
      max = session.sortOrder
    }
  }
  return max + 1
}

export function sessionTypeLabel(type: SessionType): string {
  return type === 'rdp' ? 'RDP' : 'SSH'
}

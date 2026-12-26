import { randomUUID } from 'crypto'
import type {
  SessionDeleteGroupResult,
  SessionGroupInput,
  SessionGroupMoveInput,
  SessionGroupRecord
} from '@shared/types'
import {
  MAX_GROUP_DEPTH,
  normalizeGroupName
} from '../../shared/sessionOrg.ts'

export interface SessionGroupDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
  exec?(sql: string): void
}

let provider: (() => SessionGroupDb) | null = null

/** Production wiring supplies getDb; tests pass an explicit temp/in-memory database. */
export function setSessionGroupDbProvider(next: (() => SessionGroupDb) | null): void {
  provider = next
}

export function resolveSessionGroupDb(db?: SessionGroupDb): SessionGroupDb {
  if (db) return db
  if (!provider) throw new Error('Database not initialized')
  return provider()
}

interface SessionGroupRow {
  id: string
  parent_id: string | null
  name: string
  sort_order: number
}

function rowToGroup(row: SessionGroupRow): SessionGroupRecord {
  return {
    id: row.id,
    parentId: row.parent_id ?? null,
    name: row.name,
    sortOrder: Number(row.sort_order) || 0
  }
}

export function listSessionGroups(db?: SessionGroupDb): SessionGroupRecord[] {
  const rows = resolveSessionGroupDb(db)
    .prepare(
      `SELECT id, parent_id, name, sort_order FROM session_groups
       ORDER BY parent_id IS NOT NULL ASC, parent_id ASC, sort_order ASC, id ASC`
    )
    .all() as unknown as SessionGroupRow[]
  return rows.map(rowToGroup)
}

export function getSessionGroup(id: string, db?: SessionGroupDb): SessionGroupRecord | null {
  if (typeof id !== 'string' || !id.trim()) return null
  const row = resolveSessionGroupDb(db)
    .prepare('SELECT id, parent_id, name, sort_order FROM session_groups WHERE id = ?')
    .get(id.trim()) as unknown as SessionGroupRow | undefined
  return row ? rowToGroup(row) : null
}

function validateId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error(`无效的${label} ID`)
  }
  return value.trim()
}

function normalizeParentId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.trim().length > 128) throw new Error('无效的父分组')
  return value.trim()
}

function parentWhere(parentId: string | null): { clause: string; params: unknown[] } {
  if (parentId === null) return { clause: 'parent_id IS NULL', params: [] }
  return { clause: 'parent_id = ?', params: [parentId] }
}

function assertSiblingNameFree(
  conn: SessionGroupDb,
  parentId: string | null,
  name: string,
  excludeId?: string
): void {
  const { clause, params: parentParams } = parentWhere(parentId)
  const rows = conn
    .prepare(`SELECT id, name FROM session_groups WHERE ${clause}`)
    .all(...parentParams) as unknown as Array<{ id: string; name: string }>
  for (const row of rows) {
    if (excludeId && row.id === excludeId) continue
    if (row.name === name) {
      throw new Error(`同级分组已存在同名“${name}”`)
    }
  }
}

function depthOf(conn: SessionGroupDb, groupId: string): number {
  let depth = 0
  let current: string | null = groupId
  const seen = new Set<string>()
  while (current) {
    if (seen.has(current)) throw new Error('分组层级存在循环引用')
    seen.add(current)
    const row = conn
      .prepare('SELECT parent_id FROM session_groups WHERE id = ?')
      .get(current) as { parent_id: string | null } | undefined
    if (!row) throw new Error('父分组不存在')
    depth += 1
    current = row.parent_id ?? null
  }
  return depth
}

function descendantHeight(conn: SessionGroupDb, groupId: string): number {
  // Returns the number of levels below the group (leaf = 0).
  const children = conn
    .prepare('SELECT id FROM session_groups WHERE parent_id = ?')
    .all(groupId) as unknown as Array<{ id: string }>
  if (children.length === 0) return 0
  let max = 0
  for (const child of children) {
    max = Math.max(max, 1 + descendantHeight(conn, child.id))
  }
  return max
}

function isDescendantOf(conn: SessionGroupDb, candidateId: string, ancestorId: string): boolean {
  let current: string | null = candidateId
  const seen = new Set<string>()
  while (current) {
    if (current === ancestorId) return true
    if (seen.has(current)) return false
    seen.add(current)
    const row = conn
      .prepare('SELECT parent_id FROM session_groups WHERE id = ?')
      .get(current) as { parent_id: string | null } | undefined
    current = row?.parent_id ?? null
  }
  return false
}

function nextGroupSortOrder(conn: SessionGroupDb, parentId: string | null): number {
  const { clause, params } = parentWhere(parentId)
  const row = conn
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM session_groups WHERE ${clause}`)
    .get(...params) as { max_order: number } | undefined
  return Number(row?.max_order ?? -1) + 1
}

export function saveSessionGroup(
  input: SessionGroupInput | unknown,
  db?: SessionGroupDb
): SessionGroupRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的分组参数')
  }
  const o = input as Record<string, unknown>
  const conn = resolveSessionGroupDb(db)
  const name = normalizeGroupName(o.name)
  const id = o.id === undefined || o.id === null || o.id === '' ? undefined : validateId(o.id, '分组')
  const parentProvided = o.parentId !== undefined
  const parentId = parentProvided ? normalizeParentId(o.parentId) : null

  if (id) {
    const existing = getSessionGroup(id, conn)
    if (!existing) throw new Error('分组不存在')
    if (parentProvided && parentId !== existing.parentId) {
      throw new Error('移动分组请使用移动接口')
    }
    assertSiblingNameFree(conn, existing.parentId, name, id)
    conn.prepare('UPDATE session_groups SET name = ? WHERE id = ?').run(name, id)
    const saved = getSessionGroup(id, conn)
    if (!saved) throw new Error('保存分组失败')
    return saved
  }

  if (parentId) {
    const parent = getSessionGroup(parentId, conn)
    if (!parent) throw new Error('父分组不存在')
    const depth = depthOf(conn, parentId) + 1
    if (depth > MAX_GROUP_DEPTH) throw new Error(`分组最多嵌套 ${MAX_GROUP_DEPTH} 层`)
  }
  assertSiblingNameFree(conn, parentId, name)
  const newId = randomUUID()
  const sortOrder = nextGroupSortOrder(conn, parentId)
  conn
    .prepare('INSERT INTO session_groups (id, parent_id, name, sort_order) VALUES (?, ?, ?, ?)')
    .run(newId, parentId, name, sortOrder)
  const saved = getSessionGroup(newId, conn)
  if (!saved) throw new Error('保存分组失败')
  return saved
}

function renumberGroups(conn: SessionGroupDb, parentId: string | null, orderedIds: string[]): void {
  const update = conn.prepare('UPDATE session_groups SET parent_id = ?, sort_order = ? WHERE id = ?')
  orderedIds.forEach((id, index) => {
    update.run(parentId, index, id)
  })
}

export function moveSessionGroup(
  input: SessionGroupMoveInput | unknown,
  db?: SessionGroupDb
): SessionGroupRecord[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的分组移动参数')
  }
  const o = input as Record<string, unknown>
  const conn = resolveSessionGroupDb(db)
  const id = validateId(o.id, '分组')
  const targetParentId = normalizeParentId(o.targetParentId)
  const beforeProvided = o.beforeId !== undefined && o.beforeId !== null && o.beforeId !== ''
  const beforeId = beforeProvided ? validateId(o.beforeId, '目标分组') : null

  const moving = getSessionGroup(id, conn)
  if (!moving) throw new Error('分组不存在')
  if (targetParentId === id) throw new Error('分组不能移动到自身内部')
  if (targetParentId) {
    const targetParent = getSessionGroup(targetParentId, conn)
    if (!targetParent) throw new Error('目标父分组不存在')
    if (isDescendantOf(conn, targetParentId, id)) {
      throw new Error('不能将分组移动到其子分组内')
    }
  }
  const newDepth = targetParentId ? depthOf(conn, targetParentId) + 1 : 1
  const height = descendantHeight(conn, id)
  if (newDepth + height > MAX_GROUP_DEPTH) {
    throw new Error(`分组最多嵌套 ${MAX_GROUP_DEPTH} 层`)
  }
  if (beforeId === id) throw new Error('无效的插入位置')
  if (beforeId) {
    const before = getSessionGroup(beforeId, conn)
    if (!before) throw new Error('目标插入位置不存在')
    if (before.parentId !== targetParentId) throw new Error('目标插入位置不在目标分组内')
  }
  assertSiblingNameFree(conn, targetParentId, moving.name, id)

  const sameParent = moving.parentId === targetParentId
  const targetSiblings = listSessionGroups(conn)
    .filter((group) => group.parentId === targetParentId && group.id !== id)
    .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((group) => group.id)

  let insertIndex = targetSiblings.length
  if (beforeId) {
    insertIndex = targetSiblings.indexOf(beforeId)
    if (insertIndex === -1) throw new Error('目标插入位置不存在')
  }
  const orderedTarget = [...targetSiblings]
  orderedTarget.splice(insertIndex, 0, id)

  const oldParentId = moving.parentId
  const oldSiblings = sameParent
    ? []
    : listSessionGroups(conn)
        .filter((group) => group.parentId === oldParentId && group.id !== id)
        .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((group) => group.id)

  conn.exec?.('BEGIN')
  try {
    if (!sameParent) renumberGroups(conn, oldParentId, oldSiblings)
    renumberGroups(conn, targetParentId, orderedTarget)
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }
  return listSessionGroups(conn)
}

export function sessionGroupUsage(
  groupId: string,
  db?: SessionGroupDb
): { directGroups: number; directSessions: number } {
  const conn = resolveSessionGroupDb(db)
  const groupsRow = conn
    .prepare('SELECT COUNT(*) AS count FROM session_groups WHERE parent_id = ?')
    .get(groupId) as { count: number } | undefined
  const sessionsRow = conn
    .prepare('SELECT COUNT(*) AS count FROM sessions WHERE group_id = ?')
    .get(groupId) as { count: number } | undefined
  return {
    directGroups: Number(groupsRow?.count ?? 0),
    directSessions: Number(sessionsRow?.count ?? 0)
  }
}

/** Prune only the empty paths created by this import. Never lift or move content. */
export function pruneEmptyImportedGroups(ids: readonly string[], db?: SessionGroupDb): number {
  const conn = resolveSessionGroupDb(db)
  const prune = conn.prepare(`DELETE FROM session_groups WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM sessions WHERE group_id = session_groups.id)
    AND NOT EXISTS (SELECT 1 FROM session_groups child WHERE child.parent_id = session_groups.id)`)
  let removed = 0
  for (let i = ids.length - 1; i >= 0; i--) {
    const result = prune.run(ids[i]) as { changes: number | bigint }
    removed += Number(result.changes)
  }
  return removed
}

export function deleteSessionGroup(
  groupId: string,
  db?: SessionGroupDb
): SessionDeleteGroupResult {
  const conn = resolveSessionGroupDb(db)
  const id = validateId(groupId, '分组')
  const group = getSessionGroup(id, conn)
  if (!group) throw new Error('分组不存在')

  const childGroups = conn
    .prepare(
      `SELECT id, name, sort_order FROM session_groups WHERE parent_id = ?
       ORDER BY sort_order ASC, id ASC`
    )
    .all(id) as unknown as Array<{ id: string; name: string; sort_order: number }>
  const childSessions = conn
    .prepare(
      `SELECT id, sort_order FROM sessions WHERE group_id = ?
       ORDER BY sort_order ASC, id ASC`
    )
    .all(id) as unknown as Array<{ id: string; sort_order: number }>

  // Lifting direct children must not silently merge same-name siblings.
  for (const child of childGroups) {
    const { clause, params: parentParams } = parentWhere(group.parentId)
    const conflict = conn
      .prepare(`SELECT id FROM session_groups WHERE ${clause} AND name = ? AND id != ? LIMIT 1`)
      .get(...parentParams, child.name, id) as { id: string } | undefined
    if (conflict) {
      throw new Error(`分组“${child.name}”上移后与同级分组重名，请先改名或移动`)
    }
  }

  const ungroupedMax = conn
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM sessions WHERE group_id IS NULL')
    .get() as { max_order: number } | undefined
  const ungroupedBase = Number(ungroupedMax?.max_order ?? -1) + 1

  const siblingMax = conn
    .prepare(
      `SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM session_groups
       WHERE ${parentWhere(group.parentId).clause} AND id != ?`
    )
    .get(...parentWhere(group.parentId).params, id) as { max_order: number } | undefined
  const siblingBase = Number(siblingMax?.max_order ?? -1) + 1

  conn.exec?.('BEGIN')
  try {
    const updateSession = conn.prepare(
      'UPDATE sessions SET group_id = NULL, sort_order = ? WHERE id = ?'
    )
    childSessions.forEach((row, index) => {
      updateSession.run(ungroupedBase + index, row.id)
    })
    const updateGroup = conn.prepare(
      'UPDATE session_groups SET parent_id = ?, sort_order = ? WHERE id = ?'
    )
    childGroups.forEach((row, index) => {
      updateGroup.run(group.parentId, siblingBase + index, row.id)
    })
    conn.prepare('DELETE FROM session_groups WHERE id = ?').run(id)
    conn.exec?.('COMMIT')
  } catch (err) {
    conn.exec?.('ROLLBACK')
    throw err
  }

  return {
    movedSessions: childSessions.length,
    movedGroups: childGroups.length,
    children: childGroups.length,
    sessions: childSessions.length
  }
}

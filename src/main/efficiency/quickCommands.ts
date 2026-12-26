import { randomUUID } from 'crypto'
import type { QuickCommandInput, QuickCommandRecord } from '@shared/types'
import { resolveEfficiencyDb, type EfficiencyDb } from './db.ts'

interface QuickCommandRow {
  id: string
  group_name: string
  name: string
  command: string
  auto_enter: number
  sort_order: number
}

function rowToRecord(row: QuickCommandRow): QuickCommandRecord {
  return {
    id: row.id,
    groupName: row.group_name ?? '',
    name: row.name,
    command: row.command,
    autoEnter: Boolean(row.auto_enter),
    sortOrder: Number(row.sort_order) || 0
  }
}

function validateId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim() || id.trim().length > 128) {
    throw new Error('无效的快捷命令 ID')
  }
  return id.trim()
}

function normalizeInput(input: unknown): QuickCommandInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效的快捷命令参数')
  }
  const o = input as Record<string, unknown>
  const id = o.id === undefined ? undefined : validateId(o.id)
  if (typeof o.name !== 'string') throw new Error('名称不能为空')
  const name = o.name.trim()
  if (!name) throw new Error('名称不能为空')
  if (name.length > 100) throw new Error('快捷命令名称过长')

  let groupName = ''
  if (o.groupName !== undefined) {
    if (typeof o.groupName !== 'string') throw new Error('无效的分组名称')
    groupName = o.groupName.trim()
  }
  if (groupName.length > 60) throw new Error('分组名称过长')

  if (typeof o.command !== 'string') throw new Error('命令不能为空')
  const command = o.command.trim()
  if (!command) throw new Error('命令不能为空')
  if (command.length > 4000) throw new Error('命令过长')

  let autoEnter = false
  if (o.autoEnter !== undefined) {
    if (typeof o.autoEnter !== 'boolean') throw new Error('无效的自动回车设置')
    autoEnter = o.autoEnter
  }

  let sortOrder = 0
  if (o.sortOrder !== undefined) {
    if (
      typeof o.sortOrder !== 'number' ||
      !Number.isFinite(o.sortOrder) ||
      !Number.isInteger(o.sortOrder)
    ) {
      throw new Error('无效的排序值')
    }
    sortOrder = o.sortOrder
  }

  return { id, groupName, name, command, autoEnter, sortOrder }
}

export function listQuickCommands(db?: EfficiencyDb): QuickCommandRecord[] {
  const conn = resolveEfficiencyDb(db)
  const rows = conn
    .prepare(
      `SELECT id, group_name, name, command, auto_enter, sort_order
       FROM quick_commands
       ORDER BY group_name ASC, sort_order ASC, name ASC`
    )
    .all() as QuickCommandRow[]
  return rows.map(rowToRecord)
}

export function saveQuickCommand(input: QuickCommandInput | unknown, db?: EfficiencyDb): QuickCommandRecord {
  const normalized = normalizeInput(input)
  const conn = resolveEfficiencyDb(db)
  const id = normalized.id ?? randomUUID()
  const groupName = normalized.groupName ?? ''
  const autoEnter = normalized.autoEnter === true ? 1 : 0
  const sortOrder = normalized.sortOrder ?? 0

  if (normalized.id) {
    const result = conn
      .prepare(
        `UPDATE quick_commands
         SET group_name = ?, name = ?, command = ?, auto_enter = ?, sort_order = ?
         WHERE id = ?`
      )
      .run(groupName, normalized.name, normalized.command, autoEnter, sortOrder, id)
    const changes = Number((result as { changes?: number | bigint } | undefined)?.changes ?? 0)
    if (changes === 0) throw new Error('快捷命令不存在')
  } else {
    conn
      .prepare(
        `INSERT INTO quick_commands (id, group_name, name, command, auto_enter, sort_order)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, groupName, normalized.name, normalized.command, autoEnter, sortOrder)
  }

  return {
    id,
    groupName,
    name: normalized.name,
    command: normalized.command,
    autoEnter: normalized.autoEnter === true,
    sortOrder
  }
}

export function deleteQuickCommand(id: string, db?: EfficiencyDb): boolean {
  const validId = validateId(id)
  const conn = resolveEfficiencyDb(db)
  const result = conn.prepare('DELETE FROM quick_commands WHERE id = ?').run(validId)
  const changes = Number((result as { changes?: number | bigint } | undefined)?.changes ?? 0)
  return changes > 0
}

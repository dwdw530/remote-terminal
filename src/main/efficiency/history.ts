import type { CommandHistoryEntry, CommandHistoryQuery } from '@shared/types'
import { redactSensitive } from '../ai/risk.ts'
import { stripTerminalSequences } from '../ssh/ansi.ts'
import { resolveEfficiencyDb, type EfficiencyDb } from './db.ts'

export const MAX_COMMAND_HISTORY = 2000
export const MAX_COMMAND_LENGTH = 4000

interface CommandHistoryRow {
  id: number
  session_id: string | null
  command: string
  executed_at: string
}

function rowToEntry(row: CommandHistoryRow): CommandHistoryEntry {
  return {
    id: Number(row.id),
    sessionId: row.session_id ?? null,
    command: row.command,
    executedAt: row.executed_at
  }
}

/**
 * Detects interactive password/passphrase/OTP prompts in the terminal tail so
 * submitted secrets are never written to command_history.
 */
export function looksLikePasswordPrompt(recentTerminalTail: string): boolean {
  if (typeof recentTerminalTail !== 'string' || !recentTerminalTail) return false
  const cleaned = stripTerminalSequences(recentTerminalTail)
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-2)
  for (const line of lines) {
    if (/^\[sudo\]\s+/i.test(line)) return true
    if (
      /(?:password|passphrase|pin|passcode|verification\s*code|otp|2fa|token|secret|密码|口令|验证码)[^:\r\n]{0,40}[:：]\s*$/i.test(
        line
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * Tracks the interactive input line sent to a terminal. Used by TerminalManager.write
 * so keyboard input, quick commands and synced input all share one history path.
 */
export class TerminalInputLineTracker {
  private inputLine = ''
  private inputDirty = false
  private inBracketedPaste = false
  private readonly maxLength: number

  constructor(maxLength = MAX_COMMAND_LENGTH) {
    this.maxLength = maxLength
  }

  get line(): string {
    return this.inputLine
  }

  get dirty(): boolean {
    return this.inputDirty
  }

  reset(): void {
    this.inputLine = ''
    this.inputDirty = false
    this.inBracketedPaste = false
  }

  /**
   * Feeds terminal input data and returns commands submitted in this chunk that are
   * safe to record (not dirty from navigation controls, not at a password prompt).
   */
  processInput(data: string, recentOutputTail = ''): string[] {
    const submitted: string[] = []
    if (typeof data !== 'string' || !data) return submitted

    const submit = (): void => {
      const command = this.inputLine.trim()
      if (
        !this.inputDirty &&
        command.length > 0 &&
        !looksLikePasswordPrompt(recentOutputTail)
      ) {
        submitted.push(command)
      }
      this.inputLine = ''
      this.inputDirty = false
    }

    let i = 0
    while (i < data.length) {
      if (data.startsWith('\x1b[200~', i)) {
        this.inBracketedPaste = true
        i += 6
        continue
      }
      if (data.startsWith('\x1b[201~', i)) {
        this.inBracketedPaste = false
        i += 6
        continue
      }
      const ch = data[i]

      if (this.inBracketedPaste) {
        if (ch === '\r' || ch === '\n') {
          // Multi-line paste: do not record the potentially huge pasted block.
          this.inputDirty = true
          i += 1
          continue
        }
        if (ch === '\x7f' || ch === '\x08') {
          this.backspace()
          i += 1
          continue
        }
        this.appendChar(ch)
        i += 1
        continue
      }

      if (ch === '\x1b') {
        i += 1
        if (data[i] === '[') {
          i += 1
          while (i < data.length) {
            const code = data.charCodeAt(i)
            i += 1
            if (code >= 0x40 && code <= 0x7e) break
          }
        } else if (data[i] === 'O') {
          i += 1
          if (i < data.length) i += 1
        } else if (i < data.length) {
          i += 1
        }
        this.inputDirty = true
        this.inputLine = ''
        continue
      }

      if (ch === '\r' || ch === '\n') {
        submit()
        i += 1
        continue
      }

      if (ch === '\x03' || ch === '\x04' || ch === '\x15') {
        this.inputLine = ''
        this.inputDirty = false
        i += 1
        continue
      }

      if (ch === '\x7f' || ch === '\x08') {
        this.backspace()
        i += 1
        continue
      }

      const code = ch.charCodeAt(0)
      if (code < 0x20 || code === 0x7f) {
        // Tabs and other control characters make the captured line unreliable.
        this.inputDirty = true
        i += 1
        continue
      }

      this.appendChar(ch)
      i += 1
    }
    return submitted
  }

  private appendChar(ch: string): void {
    if (this.inputLine.length < this.maxLength) this.inputLine += ch
  }

  private backspace(): void {
    if (this.inputLine.length > 0) this.inputLine = this.inputLine.slice(0, -1)
  }
}

export function recordCommandHistory(
  sessionId: string | null,
  command: string,
  db?: EfficiencyDb
): CommandHistoryEntry | null
export function recordCommandHistory(command: string, db?: EfficiencyDb): CommandHistoryEntry | null
export function recordCommandHistory(
  first: string | null,
  second?: string | EfficiencyDb,
  third?: EfficiencyDb
): CommandHistoryEntry | null {
  let sessionId: string | null
  let rawCommand: string
  let db: EfficiencyDb | undefined
  if (typeof second === 'string') {
    sessionId = typeof first === 'string' && first.trim() ? first.trim() : null
    rawCommand = second
    db = third
  } else {
    sessionId = null
    rawCommand = typeof first === 'string' ? first : ''
    db = second
  }

  const trimmed = rawCommand.trim()
  if (!trimmed) return null
  const command = redactSensitive(trimmed).slice(0, MAX_COMMAND_LENGTH)
  const executedAt = new Date().toISOString()
  const conn = resolveEfficiencyDb(db)

  const latest = conn
    .prepare('SELECT id, session_id, command FROM command_history ORDER BY id DESC LIMIT 1')
    .get() as { id: number; session_id: string | null; command: string } | undefined

  let entryId: number
  if (latest && (latest.session_id ?? null) === sessionId && latest.command === command) {
    entryId = Number(latest.id)
    conn.prepare('UPDATE command_history SET executed_at = ? WHERE id = ?').run(executedAt, entryId)
  } else {
    const result = conn
      .prepare('INSERT INTO command_history (session_id, command, executed_at) VALUES (?, ?, ?)')
      .run(sessionId, command, executedAt)
    entryId = Number((result as { lastInsertRowid?: number | bigint } | undefined)?.lastInsertRowid ?? 0)
  }

  // Keep only the newest MAX_COMMAND_HISTORY rows.
  conn
    .prepare(
      `DELETE FROM command_history
       WHERE id NOT IN (SELECT id FROM command_history ORDER BY id DESC LIMIT ?)`
    )
    .run(MAX_COMMAND_HISTORY)

  return { id: entryId, sessionId, command, executedAt }
}

export function listCommandHistory(
  query?: CommandHistoryQuery,
  db?: EfficiencyDb
): CommandHistoryEntry[] {
  const conn = resolveEfficiencyDb(db)
  const clauses: string[] = []
  const params: unknown[] = []
  const sessionId =
    query && typeof query.sessionId === 'string' && query.sessionId.trim()
      ? query.sessionId.trim()
      : null
  if (sessionId) {
    clauses.push('session_id = ?')
    params.push(sessionId)
  }
  const keyword = query && typeof query.query === 'string' ? query.query.trim() : ''
  if (keyword) {
    clauses.push('instr(lower(command), lower(?)) > 0')
    params.push(keyword)
  }
  const rawLimit = query && typeof query.limit === 'number' ? query.limit : 200
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_COMMAND_HISTORY, Math.floor(rawLimit)))
    : 200
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = conn
    .prepare(
      `SELECT id, session_id, command, executed_at
       FROM command_history
       ${where}
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...params, limit) as CommandHistoryRow[]
  return rows.map(rowToEntry)
}

export function deleteCommandHistory(id: number, db?: EfficiencyDb): boolean {
  if (typeof id !== 'number' || !Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
    throw new Error('无效的历史记录 ID')
  }
  const conn = resolveEfficiencyDb(db)
  const result = conn.prepare('DELETE FROM command_history WHERE id = ?').run(id)
  const changes = Number((result as { changes?: number | bigint } | undefined)?.changes ?? 0)
  return changes > 0
}

export function clearCommandHistory(
  sessionId?: string | null,
  db?: EfficiencyDb
): number {
  const conn = resolveEfficiencyDb(db)
  const target = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
  const result = target
    ? conn.prepare('DELETE FROM command_history WHERE session_id = ?').run(target)
    : conn.prepare('DELETE FROM command_history').run()
  return Number((result as { changes?: number | bigint } | undefined)?.changes ?? 0)
}

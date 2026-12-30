import type {
  AiAttachmentKind,
  AiRunStatus,
  AiStopReason,
  AiTaskCheckSummary,
  AiTaskEvent,
  AiTaskRecordVerificationStatus,
  AiTaskSummaryV1,
  AiTaskVerificationSummary,
  AiToolOutcomeKind,
  AiTaskVerification,
  AiVerificationCheckResult
} from '@shared/types'
import { redactSensitive } from './risk.ts'

/** Hard cap for ai_runs.task_summary_json (bytes of UTF-8 JSON). */
export const TASK_SUMMARY_MAX_BYTES = 64 * 1024
/** Hard cap for event entries kept in one summary before size trimming. */
export const TASK_SUMMARY_MAX_EVENTS = 150

const MAX_REASON_CHARS = 200
const MAX_OUTPUT_CONDITION_CHARS = 160
const MAX_TOOL_NAME_CHARS = 64
const MAX_OFFSET_MS = 24 * 60 * 60 * 1000

function boundText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = redactSensitive(value).replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** Maps a task-level verification state to the persisted column value. */
export function verificationStatusOf(v: AiTaskVerification): AiTaskRecordVerificationStatus {
  if (!v.configured) return 'not_configured'
  return v.status
}

/**
 * Fixed reason codes persisted in ai_runs.error. Free-text model/provider errors
 * are never stored; UI text comes from the in-memory run snapshot only.
 */
export function runErrorCode(status: AiRunStatus, stopReason?: AiStopReason): string | null {
  switch (status) {
    case 'completed':
      return null
    case 'failed':
      return 'run_failed'
    case 'max_steps':
      return 'round_limit'
    case 'interrupted':
      return 'app_restart'
    case 'cancelled':
      return stopReason ?? 'user_stop'
    default:
      return null
  }
}

/** True when the persisted error/stop columns only hold fixed codes. */
export function isFixedRunErrorCode(code: unknown): boolean {
  if (code === null || code === undefined) return true
  if (typeof code !== 'string') return false
  return (
    code === 'run_failed' ||
    code === 'round_limit' ||
    code === 'app_restart' ||
    code === 'user_stop' ||
    code === 'disconnected' ||
    code === 'session_deleted' ||
    code === 'time_limit'
  )
}

function checkOutputMatched(c: AiVerificationCheckResult): boolean | undefined {
  if (c.expectedOutputContains === undefined) return undefined
  if (c.exitCode === null || c.exitCode !== c.expectedExitCode) return undefined
  if (c.status === 'passed') return true
  if (c.status === 'failed') return false
  return undefined
}

/** Builds the bounded, frozen verification summary saved with the terminal record. */
export function buildVerificationSummary(
  v: AiTaskVerification,
  evaluatedAt: number
): AiTaskVerificationSummary {
  const checks: AiTaskCheckSummary[] = v.checks.map((c, idx) => {
    const outputExpected = boundText(c.expectedOutputContains, MAX_OUTPUT_CONDITION_CHARS)
    const outputMatched = checkOutputMatched(c)
    const item: AiTaskCheckSummary = {
      index: idx + 1,
      checkId: typeof c.checkId === 'string' ? c.checkId.slice(0, 64) : `check-${idx + 1}`,
      status: c.status,
      expectedExitCode: Number.isInteger(c.expectedExitCode) ? c.expectedExitCode : 0,
      exitCode: Number.isInteger(c.exitCode) ? (c.exitCode as number) : null,
      exitCodeOnly: c.exitCodeOnly === true,
      truncated: c.truncated === true,
      timedOut: c.timedOut === true,
      cancelled: c.cancelled === true,
      stale: c.stale === true
    }
    if (outputExpected !== undefined) item.expectedOutputContains = outputExpected
    if (outputMatched !== undefined) item.outputMatched = outputMatched
    const reason = boundText(c.reason, MAX_REASON_CHARS)
    if (reason) item.reason = reason
    return item
  })
  const passed = checks.filter((c) => c.status === 'passed').length
  return {
    configured: v.configured,
    status: v.status,
    passed,
    total: checks.length,
    evaluatedAt,
    checks
  }
}

export interface ToolEventInput {
  name: string
  risk?: 'low' | 'medium' | 'high'
  approval?: string
  outcome?: AiToolOutcomeKind
  wrote?: boolean
  exitCode?: number | null
  truncated?: boolean
  resultUnknown?: boolean
  rejected?: boolean
}

export interface TaskRecorderOptions {
  startedAt: number
  roundLimit: number
  timeLimitMs?: number
  sourceCounts?: Array<{ kind: AiAttachmentKind; count: number }>
}

/**
 * Collects a bounded, white-listed summary of one run for ai_runs.task_summary_json.
 * It never stores commands, paths, file contents, prompts, model output, approval
 * arguments or credentials — only enums, relative times and bounded numbers.
 */
export class TaskRecorder {
  private readonly startedAt: number
  private readonly roundLimit: number
  private readonly sourceCounts: Array<{ kind: AiAttachmentKind; count: number }>
  private events: AiTaskEvent[] = []
  private seq = 0
  private omittedEvents = 0
  private rounds = 0
  private toolCount = 0
  private changeCount = 0
  private omittedMessages = 0
  private verification?: AiTaskVerificationSummary

  constructor(options: TaskRecorderOptions) {
    this.startedAt = options.startedAt
    this.roundLimit = Math.max(1, Math.floor(options.roundLimit))
    this.sourceCounts = (options.sourceCounts ?? []).map((s) => ({ kind: s.kind, count: s.count }))
  }

  private push(event: Omit<AiTaskEvent, 'seq' | 'offsetMs'>, at = Date.now()): void {
    this.seq += 1
    const offset = Math.min(MAX_OFFSET_MS, Math.max(0, Math.round(at - this.startedAt)))
    this.events.push({ seq: this.seq, offsetMs: offset, ...event })
    if (this.events.length > TASK_SUMMARY_MAX_EVENTS) {
      const drop = this.events.length - TASK_SUMMARY_MAX_EVENTS
      this.events.splice(0, drop)
      this.omittedEvents += drop
    }
  }

  setRounds(rounds: number): void {
    this.rounds = Math.max(0, Math.floor(rounds))
  }

  setOmittedMessages(count: number): void {
    this.omittedMessages = Math.max(0, Math.floor(count))
  }

  setToolCount(count: number): void {
    this.toolCount = Math.max(0, Math.floor(count))
  }

  addTool(input: ToolEventInput, at = Date.now()): void {
    if (!input || typeof input.name !== 'string') return
    const event: Omit<AiTaskEvent, 'seq' | 'offsetMs'> = {
      kind: 'tool',
      toolName: input.name.slice(0, MAX_TOOL_NAME_CHARS)
    }
    if (input.risk === 'low' || input.risk === 'medium' || input.risk === 'high') {
      event.risk = input.risk
    }
    const approval = boundText(input.approval, 32)
    if (approval) event.approval = approval
    if (input.outcome) event.outcome = input.outcome
    if (input.wrote === true) event.wrote = true
    if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
      event.exitCode = Math.trunc(input.exitCode)
    } else if (input.exitCode === null) {
      event.exitCode = null
    }
    if (input.truncated === true) event.truncated = true
    if (input.resultUnknown === true) event.resultUnknown = true
    if (input.rejected === true) event.rejected = true
    this.push(event, at)
  }

  addApproval(toolName: string, decision: 'approved' | 'rejected' | 'cancelled', at = Date.now()): void {
    const event: Omit<AiTaskEvent, 'seq' | 'offsetMs'> = { kind: 'approval', decision }
    if (typeof toolName === 'string' && toolName) {
      event.toolName = toolName.slice(0, MAX_TOOL_NAME_CHARS)
    }
    this.push(event, at)
  }

  addCheck(result: AiVerificationCheckResult, index: number, at = Date.now()): void {
    if (!result || typeof result.checkId !== 'string') return
    const event: Omit<AiTaskEvent, 'seq' | 'offsetMs'> = {
      kind: 'check',
      checkId: result.checkId.slice(0, 64),
      checkIndex: Math.max(1, Math.floor(index)),
      checkStatus: result.status,
      expectedExitCode: Number.isInteger(result.expectedExitCode) ? result.expectedExitCode : 0,
      exitCode: Number.isInteger(result.exitCode) ? (result.exitCode as number) : null,
      exitCodeOnly: result.exitCodeOnly === true,
      truncated: result.truncated === true,
      stale: false
    }
    const expected = boundText(result.expectedOutputContains, MAX_OUTPUT_CONDITION_CHARS)
    if (expected !== undefined) event.outputExpected = expected
    const matched = checkOutputMatched(result)
    if (matched !== undefined) event.outputMatched = matched
    const reason = boundText(result.reason, MAX_REASON_CHARS)
    if (reason) event.reason = reason
    this.push(event, at)
  }

  /** Marks earlier checks as expired and records a state-changing action. */
  addChange(toolName: string, at = Date.now()): void {
    this.changeCount += 1
    for (const event of this.events) {
      if (event.kind === 'check') event.stale = true
    }
    const event: Omit<AiTaskEvent, 'seq' | 'offsetMs'> = { kind: 'change' }
    if (typeof toolName === 'string' && toolName) {
      event.toolName = toolName.slice(0, MAX_TOOL_NAME_CHARS)
    }
    this.push(event, at)
  }

  setVerification(v: AiTaskVerification, evaluatedAt: number): void {
    this.verification = buildVerificationSummary(v, evaluatedAt)
  }

  getEventCount(): number {
    return this.events.length
  }

  /**
   * Produces the bounded summary object and its JSON string. Oldest events are
   * trimmed first (counted in omittedEvents) until the JSON fits the 64 KiB cap.
   */
  finalize(params: {
    stopReason?: AiStopReason
    durationMs?: number
    incomplete?: boolean
  }): { summary: AiTaskSummaryV1; json: string; trimmed: boolean } {
    const build = (): AiTaskSummaryV1 => {
      const summary: AiTaskSummaryV1 = {
        version: 1,
        rounds: this.rounds,
        roundLimit: this.roundLimit,
        toolCount: this.toolCount,
        changeCount: this.changeCount,
        omittedMessages: this.omittedMessages,
        events: this.events.map((e) => ({ ...e }))
      }
      if (params.stopReason) summary.stopReason = params.stopReason
      if (typeof params.durationMs === 'number' && Number.isFinite(params.durationMs)) {
        summary.durationMs = Math.max(0, Math.round(params.durationMs))
      }
      if (params.incomplete === true) summary.incomplete = true
      if (this.verification) summary.verification = this.verification
      if (this.omittedEvents > 0) summary.omittedEvents = this.omittedEvents
      if (this.sourceCounts.length > 0) summary.sourceCounts = this.sourceCounts
      return summary
    }
    let summary = build()
    let json = JSON.stringify(summary)
    let trimmed = false
    while (
      Buffer.byteLength(json, 'utf8') > TASK_SUMMARY_MAX_BYTES &&
      this.events.length > 0
    ) {
      const drop = Math.max(1, Math.floor(this.events.length / 4))
      this.events.splice(0, drop)
      this.omittedEvents += drop
      trimmed = true
      summary = build()
      json = JSON.stringify(summary)
    }
    return { summary, json, trimmed }
  }
}

/** Parses a persisted task summary defensively; corrupt data degrades to null. */
export function parseTaskSummary(raw: unknown): {
  summary: AiTaskSummaryV1 | null
  corrupt: boolean
} {
  if (raw === null || raw === undefined || raw === '') return { summary: null, corrupt: false }
  try {
    const text = typeof raw === 'string' ? raw : String(raw)
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { summary: null, corrupt: true }
    }
    const o = parsed as Record<string, unknown>
    if (o.version !== 1) return { summary: null, corrupt: true }
    const num = (v: unknown): number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
    const events: AiTaskEvent[] = Array.isArray(o.events)
      ? (o.events.filter(
          (e): e is AiTaskEvent =>
            Boolean(e) &&
            typeof e === 'object' &&
            !Array.isArray(e) &&
            typeof (e as Record<string, unknown>).kind === 'string'
        ) as AiTaskEvent[])
      : []
    const summary: AiTaskSummaryV1 = {
      version: 1,
      rounds: num(o.rounds),
      roundLimit: num(o.roundLimit),
      toolCount: num(o.toolCount),
      changeCount: num(o.changeCount),
      omittedMessages: num(o.omittedMessages),
      events
    }
    if (typeof o.stopReason === 'string') summary.stopReason = o.stopReason as AiStopReason
    if (typeof o.durationMs === 'number') summary.durationMs = o.durationMs
    if (o.incomplete === true) summary.incomplete = true
    if (typeof o.omittedEvents === 'number' && o.omittedEvents > 0) {
      summary.omittedEvents = o.omittedEvents
    }
    if (Array.isArray(o.sourceCounts)) {
      summary.sourceCounts = o.sourceCounts
        .filter(
          (s): s is { kind: AiAttachmentKind; count: number } =>
            Boolean(s) &&
            typeof s === 'object' &&
            typeof (s as Record<string, unknown>).kind === 'string' &&
            typeof (s as Record<string, unknown>).count === 'number'
        )
        .map((s) => ({ kind: s.kind, count: Math.max(0, Math.floor(s.count)) }))
    }
    if (o.verification && typeof o.verification === 'object' && !Array.isArray(o.verification)) {
      const v = o.verification as Record<string, unknown>
      const checks = Array.isArray(v.checks) ? (v.checks as AiTaskCheckSummary[]) : []
      summary.verification = {
        configured: v.configured === true,
        status:
          v.status === 'passed' || v.status === 'failed' || v.status === 'unverified'
            ? v.status
            : 'unverified',
        passed: num(v.passed),
        total: num(v.total),
        evaluatedAt: num(v.evaluatedAt),
        checks: checks.filter((c) => c && typeof c === 'object' && typeof c.checkId === 'string')
      }
    }
    return { summary, corrupt: false }
  } catch {
    return { summary: null, corrupt: true }
  }
}

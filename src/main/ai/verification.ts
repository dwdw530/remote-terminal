import type {
  AiTaskVerification,
  AiToolOutcomeKind,
  AiVerificationCheckDefinition,
  AiVerificationCheckResult,
  AiVerificationStatus
} from '@shared/types'
import { assessCommandRisk, redactSensitive, resolveRemotePath } from './risk.ts'

export const MAX_VERIFICATION_CHECKS = 6

export interface VerificationExecution {
  outcome: AiToolOutcomeKind
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  resultUnknown?: boolean
  stdout: string
  stderr: string
  connectionId: number | null
  changeGeneration: number
  executedAt: number
  /** Session host address bound at execution time; used to detect target host changes. */
  host?: string | null
}

/**
 * Validates user-confirmed verification checks. Only local-rule low-risk
 * read-only commands are accepted; the check label never bypasses risk rules.
 */
export function normalizeVerificationChecks(
  input: unknown
): AiVerificationCheckDefinition[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw new Error('验收项必须为数组')
  if (input.length > MAX_VERIFICATION_CHECKS) {
    throw new Error(`验收项最多 ${MAX_VERIFICATION_CHECKS} 项`)
  }
  const out: AiVerificationCheckDefinition[] = []
  const usedIds = new Set<string>()
  for (let i = 0; i < input.length; i++) {
    const raw = input[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`第 ${i + 1} 个验收项格式无效`)
    }
    const item = raw as Record<string, unknown>
    if (typeof item.command !== 'string' || !item.command.trim()) {
      throw new Error(`第 ${i + 1} 个验收项缺少检查命令`)
    }
    if (item.command.length > 2000 || item.command.includes('\0')) {
      throw new Error(`第 ${i + 1} 个验收项命令过长或包含非法字符`)
    }
    const command = item.command.trim()
    let rawCwd = '/'
    if (item.cwd !== undefined && item.cwd !== null && item.cwd !== '') {
      if (typeof item.cwd !== 'string' || item.cwd.length > 500 || item.cwd.includes('\0')) {
        throw new Error(`第 ${i + 1} 个验收项执行目录无效`)
      }
      rawCwd = item.cwd.trim() || '/'
    }
    const cwd = resolveRemotePath(rawCwd, '/')
    const exitRaw = item.expectedExitCode
    const expectedExitCode =
      exitRaw === undefined || exitRaw === null || exitRaw === ''
        ? 0
        : typeof exitRaw === 'number' && Number.isInteger(exitRaw) && exitRaw >= 0 && exitRaw <= 255
          ? exitRaw
          : NaN
    if (!Number.isFinite(expectedExitCode)) {
      throw new Error(`第 ${i + 1} 个验收项预期退出码必须是 0-255 的整数`)
    }
    let expectedOutputContains: string | undefined
    if (item.expectedOutputContains !== undefined && item.expectedOutputContains !== null) {
      if (typeof item.expectedOutputContains !== 'string') {
        throw new Error(`第 ${i + 1} 个验收项输出条件无效`)
      }
      const literal = item.expectedOutputContains
      if (literal.length > 500) throw new Error(`第 ${i + 1} 个验收项输出条件过长`)
      if (literal.length > 0) expectedOutputContains = literal
    }
    const risk = assessCommandRisk(command, cwd)
    if (risk.risk !== 'low') {
      throw new Error(
        `第 ${i + 1} 个验收项不是本地规则允许的低风险只读命令：${risk.reason}`
      )
    }
    let id =
      typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(item.id)
        ? item.id
        : `check-${i + 1}`
    if (usedIds.has(id)) id = `check-${i + 1}`
    while (usedIds.has(id)) id = `${id}-x`
    usedIds.add(id)
    const def: AiVerificationCheckDefinition = {
      id,
      command,
      cwd,
      expectedExitCode
    }
    if (expectedOutputContains !== undefined) def.expectedOutputContains = expectedOutputContains
    out.push(def)
  }
  return out
}

/** Evaluates a single check execution against its immutable definition. */
export function evaluateVerificationCheck(
  def: AiVerificationCheckDefinition,
  exec: VerificationExecution
): AiVerificationCheckResult {
  const base: AiVerificationCheckResult = {
    checkId: def.id,
    command: def.command,
    cwd: def.cwd,
    expectedExitCode: def.expectedExitCode,
    ...(def.expectedOutputContains !== undefined
      ? { expectedOutputContains: def.expectedOutputContains }
      : {}),
    status: 'unverified',
    exitCode: exec.exitCode ?? null,
    timedOut: exec.timedOut === true,
    cancelled: exec.cancelled === true,
    truncated: exec.truncated === true,
    connectionId: exec.connectionId,
    host: exec.host ?? null,
    changeGeneration: exec.changeGeneration,
    executedAt: exec.executedAt,
    exitCodeOnly: def.expectedOutputContains === undefined
  }

  if (exec.cancelled || exec.outcome === 'cancelled') {
    base.status = 'unverified'
    base.reason = '检查已取消，未得出结果'
    return base
  }
  if (exec.timedOut || exec.outcome === 'timeout') {
    base.status = 'unverified'
    base.reason = '检查超时，未得出结果'
    return base
  }
  if (exec.resultUnknown || exec.outcome === 'connection_lost' || exec.outcome === 'unknown') {
    base.status = 'unverified'
    base.reason = '连接中断或执行结果未知，无法判定'
    return base
  }
  if (exec.outcome === 'error') {
    base.status = 'unverified'
    base.reason = '检查执行异常，无法判定'
    return base
  }
  if (exec.exitCode === null || exec.exitCode === undefined) {
    base.status = 'unverified'
    base.reason = '未取得退出码，无法判定'
    return base
  }
  if (exec.exitCode !== def.expectedExitCode) {
    base.status = 'failed'
    base.reason = `退出码 ${exec.exitCode}，预期 ${def.expectedExitCode}`
    return base
  }
  if (def.expectedOutputContains !== undefined) {
    const output = `${exec.stdout ?? ''}\n${exec.stderr ?? ''}`
    if (output.includes(def.expectedOutputContains)) {
      base.status = 'passed'
      base.reason = `退出码 ${exec.exitCode}，且输出包含预期文本`
      return base
    }
    if (exec.truncated) {
      base.status = 'unverified'
      base.reason = '输出被截断，无法判定字面输出条件'
      return base
    }
    base.status = 'failed'
    base.reason = `退出码 ${exec.exitCode}，但输出未包含预期文本`
    return base
  }
  base.status = 'passed'
  base.reason = `退出码 ${exec.exitCode}（仅验证退出码）`
  return base
}

/** True when a stored result is stale for the current change/connection generation. */
export function staleReasonForResult(
  result: AiVerificationCheckResult,
  changeGeneration: number,
  currentConnectionId: number | null,
  currentHost?: string | null
): string | null {
  if (result.changeGeneration !== changeGeneration) {
    return '变更后已过期，需要在最新变更后重新检查'
  }
  if (
    result.connectionId === null ||
    currentConnectionId === null ||
    result.connectionId !== currentConnectionId
  ) {
    return '连接已变更或断开，结果已过期'
  }
  if (currentHost !== undefined && result.host && currentHost && result.host !== currentHost) {
    return '目标主机已变更，结果已过期'
  }
  return null
}

/**
 * Computes the task-level acceptance state from immutable definitions and the
 * latest recorded results. Stale results are downgraded to unverified and are
 * never counted as passed or failed.
 */
export function computeVerificationState(
  definitions: AiVerificationCheckDefinition[],
  results: AiVerificationCheckResult[],
  changeGeneration: number,
  currentConnectionId: number | null,
  currentHost?: string | null
): AiTaskVerification {
  const configured = definitions.length > 0
  const latestByCheck = new Map<string, AiVerificationCheckResult>()
  for (const result of results) {
    const prev = latestByCheck.get(result.checkId)
    if (!prev || result.executedAt >= prev.executedAt) latestByCheck.set(result.checkId, result)
  }
  const effective: AiVerificationCheckResult[] = []
  let anyStale = false
  for (const def of definitions) {
    const latest = latestByCheck.get(def.id)
    if (!latest) {
      anyStale = true
      effective.push({
        checkId: def.id,
        command: def.command,
        cwd: def.cwd,
        expectedExitCode: def.expectedExitCode,
        ...(def.expectedOutputContains !== undefined
          ? { expectedOutputContains: def.expectedOutputContains }
          : {}),
        status: 'unverified',
        exitCode: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
        connectionId: null,
        host: null,
        changeGeneration,
        executedAt: 0,
        reason: '尚未运行该验收检查',
        stale: false,
        exitCodeOnly: def.expectedOutputContains === undefined
      })
      continue
    }
    const stale = staleReasonForResult(latest, changeGeneration, currentConnectionId, currentHost)
    if (stale) {
      anyStale = true
      effective.push({
        ...latest,
        status: 'unverified',
        reason: stale,
        stale: true
      })
    } else {
      effective.push({
        ...latest,
        stale: false,
        reason: latest.reason ? redactSensitive(latest.reason) : latest.reason
      })
    }
  }
  let status: AiVerificationStatus = 'unverified'
  if (configured) {
    if (effective.some((c) => c.status === 'failed')) status = 'failed'
    else if (effective.every((c) => c.status === 'passed')) status = 'passed'
  }
  return {
    configured,
    status,
    definitions: definitions.map((d) => ({ ...d })),
    checks: effective,
    changeGeneration,
    stale: anyStale
  }
}

/** Validates a model-supplied check id against the user-confirmed definitions only. */
export function findConfirmedCheck(
  definitions: AiVerificationCheckDefinition[],
  checkId: unknown
): AiVerificationCheckDefinition | null {
  if (typeof checkId !== 'string' || !checkId.trim()) return null
  const id = checkId.trim()
  return definitions.find((d) => d.id === id) ?? null
}

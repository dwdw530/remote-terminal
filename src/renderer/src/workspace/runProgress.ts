import type {
  AiRunPhase,
  AiRunProgress,
  AiRunStatus,
  AiStopReason,
  AiTaskVerification
} from '@shared/types'

/** Ceil a remaining budget to whole seconds (0 once exhausted). */
export function remainingSecondsAt(
  remainingMs: number,
  elapsedSinceSnapshotMs: number
): number {
  const left = remainingMs - elapsedSinceSnapshotMs
  if (!Number.isFinite(left) || left <= 0) return 0
  return Math.ceil(left / 1000)
}

export function formatSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '--:--'
  return formatSeconds(Math.floor(ms / 1000))
}

/** Elapsed time frozen at finish: timeLimitMs - remainingMs (remaining stops at terminal). */
export function frozenElapsedMs(progress: Pick<AiRunProgress, 'timeLimitMs' | 'remainingMs'>): number {
  return Math.max(0, progress.timeLimitMs - progress.remainingMs)
}

export function isTerminalStatus(status: AiRunStatus): boolean {
  return status !== 'running'
}

export type PhaseText = { key: string; params?: Record<string, string | number> }

/** Main status text for one phase; the renderer shows exactly one action at a time. */
export function phaseText(
  progress: Pick<AiRunProgress, 'phase' | 'checkIndex' | 'checkCount'>,
  options: { toolName?: string | null; status?: AiRunStatus; stopReason?: AiStopReason; expired?: boolean } = {}
): PhaseText {
  const phase: AiRunPhase = progress.phase
  const terminal = options.status ? isTerminalStatus(options.status) : phase === 'finished'
  if (terminal && options.status) {
    return { key: runOutcomeKey(options.status, options.stopReason) }
  }
  switch (phase) {
    case 'preparing':
      return { key: '准备中' }
    case 'waiting_model':
      return { key: '等待模型' }
    case 'receiving':
      return { key: '正在接收' }
    case 'tool': {
      const name = options.toolName
      return name
        ? { key: '正在调用 · {tool}', params: { tool: name } }
        : { key: '正在调用' }
    }
    case 'awaiting_approval':
      return { key: '等待审批' }
    case 'awaiting_question':
      return { key: '等待回答' }
    case 'verifying': {
      const index = progress.checkIndex ?? 0
      const count = progress.checkCount ?? 0
      if (index > 0 && count > 0) {
        return { key: '正在验收 · 第 {index} 项，共 {count} 项', params: { index, count } }
      }
      return { key: '正在验收' }
    }
    case 'stopping':
      return { key: '正在停止' }
    case 'finished':
      return { key: '已结束' }
    default:
      return { key: '准备中' }
  }
}

/** Human outcome label for a finished run (status + stop reason). */
export function runOutcomeKey(status: AiRunStatus, stopReason?: AiStopReason): string {
  if (status === 'completed') return '已结束'
  if (status === 'failed') return '运行失败'
  if (status === 'max_steps') return '轮次用尽'
  if (status === 'interrupted') return '应用中断'
  switch (stopReason) {
    case 'time_limit':
      return '时间用尽'
    case 'disconnected':
      return '连接中断'
    case 'session_deleted':
      return '会话已删除'
    case 'app_restart':
      return '应用中断'
    case 'round_limit':
      return '轮次用尽'
    case 'user_stop':
    default:
      return '用户停止'
  }
}

export interface Conclusion {
  key: string
  params?: Record<string, string | number>
}

/** Acceptance conclusion shown separately from the run outcome. */
export function verificationConclusion(v: AiTaskVerification | null | undefined): Conclusion | null {
  if (!v) return null
  if (!v.configured) return { key: '未配置验收' }
  const passed = v.checks.filter((c) => c.status === 'passed').length
  const total = v.checks.length
  if (v.status === 'passed') {
    return { key: '当时验收通过 · {passed}/{total} 通过', params: { passed, total } }
  }
  if (v.status === 'failed') {
    return { key: '验收失败 · {passed}/{total} 通过', params: { passed, total } }
  }
  return { key: '未验证' }
}

export type StoredVerificationStatus =
  | 'passed'
  | 'failed'
  | 'unverified'
  | 'not_configured'
  | undefined

/** Label key for the persisted verification column; missing means "not recorded". */
export function storedVerificationKey(status: StoredVerificationStatus): string {
  switch (status) {
    case 'passed':
      return '通过'
    case 'failed':
      return '失败'
    case 'unverified':
      return '未验证'
    case 'not_configured':
      return '未配置验收'
    default:
      return '验收未记录'
  }
}

/** Label key for a persisted record's outcome (stop reason may be unrecorded on legacy-like rows). */
export function storedOutcomeKey(status: AiRunStatus, stopReason?: AiStopReason): string {
  if (status === 'cancelled' && !stopReason) return '已取消 · 原因未记录'
  return runOutcomeKey(status, stopReason)
}

/** Sort runs' progress by revision to ignore out-of-order updates for the same run. */
export function acceptProgress(
  current: AiRunProgress | undefined,
  incoming: AiRunProgress | undefined,
  runId: string
): AiRunProgress | undefined {
  if (!incoming || incoming.runId !== runId) return current
  if (current && current.revision > incoming.revision) return current
  return incoming
}

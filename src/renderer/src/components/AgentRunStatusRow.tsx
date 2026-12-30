import { useEffect, useRef, useState } from 'react'
import type {
  AiRunProgress,
  AiRunStatus,
  AiStopReason,
  AiTaskRecordSaveState,
  AiTaskVerification,
  AiToolCallInfo
} from '@shared/types'
import { t } from '../i18n'
import {
  formatDurationMs,
  formatSeconds,
  frozenElapsedMs,
  isTerminalStatus,
  phaseText,
  remainingSecondsAt,
  verificationConclusion
} from '../workspace/runProgress'
import { formatClockTime } from '../workspace/agentHistory'

function monotonicNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function phaseIcon(progress: AiRunProgress, status: AiRunStatus): string {
  if (isTerminalStatus(status)) {
    if (status === 'completed') return '✓'
    if (status === 'failed') return '✗'
    return '■'
  }
  switch (progress.phase) {
    case 'awaiting_approval':
    case 'awaiting_question':
      return '!'
    case 'verifying':
      return '✓'
    case 'stopping':
      return '■'
    case 'receiving':
      return '↓'
    case 'tool':
      return '⚙'
    case 'waiting_model':
      return '…'
    default:
      return '·'
  }
}

export interface AgentRunStatusRowProps {
  runId: string
  status: AiRunStatus
  progress: AiRunProgress
  stopReason?: AiStopReason
  verification?: AiTaskVerification
  recordState?: AiTaskRecordSaveState
  calls: AiToolCallInfo[]
  saveHistoryEnabled: boolean
  expired: boolean
  onExpire: () => void
  onRefreshSnapshot: () => void
  onGoToRequest: (kind: 'approval' | 'question') => void
  onStop: () => void
  onViewRecord: () => void
}

/**
 * Single expandable status row shown under the conversation toolbar. Only the
 * phase text is in an aria-live region; the countdown ticks locally without IPC.
 */
export function AgentRunStatusRow({
  runId,
  status,
  progress,
  stopReason,
  verification,
  recordState,
  calls,
  saveHistoryEnabled,
  expired,
  onExpire,
  onRefreshSnapshot,
  onGoToRequest,
  onStop,
  onViewRecord
}: AgentRunStatusRowProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [seconds, setSeconds] = useState(() => remainingSecondsAt(progress.remainingMs, 0))
  const [warned, setWarned] = useState(false)

  const callbacksRef = useRef({ onExpire, onRefreshSnapshot })
  callbacksRef.current = { onExpire, onRefreshSnapshot }
  const anchorRef = useRef({ remainingMs: progress.remainingMs, at: monotonicNow() })
  const runIdRef = useRef(runId)
  const warnedRef = useRef(false)
  const expireNotifiedRef = useRef('')

  // Reset local UI state when a different run takes over the row.
  useEffect(() => {
    if (runIdRef.current !== runId) {
      runIdRef.current = runId
      warnedRef.current = false
      setWarned(false)
      setExpanded(false)
      expireNotifiedRef.current = ''
      anchorRef.current = { remainingMs: progress.remainingMs, at: monotonicNow() }
    }
  }, [runId, progress.remainingMs])

  // Re-anchor whenever a new progress snapshot arrives from the main process.
  useEffect(() => {
    anchorRef.current = { remainingMs: progress.remainingMs, at: monotonicNow() }
    if (status === 'running') {
      const next = remainingSecondsAt(progress.remainingMs, 0)
      setSeconds(next)
    }
    warnedRef.current = warnedRef.current && seconds <= 30 && seconds > 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, progress.revision, progress.remainingMs, status])

  // Pull one snapshot on mount and when returning from the background; never per second.
  useEffect(() => {
    callbacksRef.current.onRefreshSnapshot()
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' || document.visibilityState === undefined) {
        callbacksRef.current.onRefreshSnapshot()
      }
    }
    const onFocus = (): void => callbacksRef.current.onRefreshSnapshot()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId])

  // Local monotonic countdown while running; freezes once terminal.
  useEffect(() => {
    if (status !== 'running') return
    const tick = (): void => {
      const anchor = anchorRef.current
      const elapsed = Math.max(0, monotonicNow() - anchor.at)
      const next = remainingSecondsAt(anchor.remainingMs, elapsed)
      setSeconds((prev) => (prev === next ? prev : next))
      if (next <= 30 && next > 0 && !warnedRef.current) {
        warnedRef.current = true
        setWarned(true)
      }
      if (next === 0 && expireNotifiedRef.current !== runId) {
        expireNotifiedRef.current = runId
        callbacksRef.current.onExpire()
      }
    }
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [status, runId])

  const terminal = isTerminalStatus(status)
  const lastCall = calls[calls.length - 1]
  const toolName =
    progress.phase === 'tool' && lastCall && lastCall.status !== 'completed' ? lastCall.name : null
  const phase = phaseText(progress, { toolName, status, stopReason })
  const conclusion = terminal ? verificationConclusion(verification) : null
  const elapsedMs = terminal
    ? frozenElapsedMs(progress)
    : Math.max(0, progress.timeLimitMs - seconds * 1000)
  const recordWarning =
    terminal && recordState === 'not_saved' && saveHistoryEnabled
      ? t('任务结果仅本次可见（任务记录未保存）')
      : terminal && recordState === 'incomplete'
        ? t('记录不完整（部分任务记录未能保存）')
        : ''

  const canGoTo =
    !terminal && (progress.phase === 'awaiting_approval' || progress.phase === 'awaiting_question')
  const showStop = !terminal && progress.phase !== 'stopping'
  const showRecord = terminal && (recordState === 'saved' || recordState === 'incomplete')

  return (
    <div
      className={`agent-run-status phase-${progress.phase} status-${status}${expired ? ' is-expired' : ''}${expanded ? ' is-expanded' : ''}`}
      data-testid="agent-run-status"
      data-run-id={runId}
      data-phase={progress.phase}
      data-status={status}
    >
      <div className="agent-run-status-main">
        <button
          type="button"
          className="agent-run-status-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={t('展开运行进度详情')}
        >
          <span className="run-status-icon" aria-hidden="true">
            {phaseIcon(progress, status)}
          </span>
          <span className="run-status-phase" aria-live="polite">
            {t(phase.key, phase.params)}
          </span>
        </button>
        <span className="run-status-countdown" aria-hidden="true">
          {terminal
            ? t('耗时 {time}', { time: formatDurationMs(elapsedMs) })
            : t('剩余 {time}', { time: formatSeconds(seconds) })}
        </span>
        <span className="run-status-rounds">
          {t('轮次 {round}/{limit}', { round: progress.round, limit: progress.roundLimit })}
        </span>
        {(canGoTo || showStop || showRecord) && (
          <span className="run-status-actions">
            {canGoTo && (
              <button
                type="button"
                className="btn-primary btn-xs"
                disabled={expired}
                data-testid="run-status-go"
                onClick={() =>
                  onGoToRequest(progress.phase === 'awaiting_approval' ? 'approval' : 'question')
                }
              >
                {t('去处理')}
              </button>
            )}
            {showStop && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={expired}
                data-testid="run-status-stop"
                onClick={onStop}
              >
                {t('停止')}
              </button>
            )}
            {showRecord && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                data-testid="run-status-record"
                onClick={onViewRecord}
              >
                {t('查看记录')}
              </button>
            )}
          </span>
        )}
      </div>
      {warned && !terminal && seconds > 0 && seconds <= 30 && (
        <div className="run-status-warning" role="status" data-testid="run-status-warning">
          {t('剩余时间不足 30 秒')}
        </div>
      )}
      {expired && !terminal && (
        <div className="run-status-warning" role="status" data-testid="run-status-expired">
          {t('剩余时间已用尽，正在确认状态')}
        </div>
      )}
      {terminal && (
        <div className="run-status-conclusion" data-testid="run-conclusion">
          {conclusion && (
            <span className="run-status-verification">
              {t(conclusion.key, conclusion.params)}
            </span>
          )}
          {recordWarning && <span className="run-status-record-warning">{recordWarning}</span>}
        </div>
      )}
      {expanded && (
        <div className="run-status-details" data-testid="run-status-details">
          <span>{t('本轮已用时间 {time}', { time: formatDurationMs(elapsedMs) })}</span>
          <span>{t('工具调用 {count} 次', { count: progress.toolCount })}</span>
          <span>
            {t('最近一次活动 {time}', {
              time: formatClockTime(new Date(progress.lastActivityAt).toISOString())
            })}
          </span>
          <span>
            {progress.omittedMessages > 0
              ? t('本轮省略了 {count} 条较早消息', { count: progress.omittedMessages })
              : t('上下文未裁剪')}
          </span>
          <span>{t('轮次 {round}/{limit}', { round: progress.round, limit: progress.roundLimit })}</span>
        </div>
      )}
    </div>
  )
}

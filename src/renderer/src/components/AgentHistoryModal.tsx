import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  AiConversationSearchResult,
  AiConversationSummary,
  AiHistoryMessage,
  AiRunProgress,
  AiTaskRecordDetail,
  AiTaskRecordSummary,
  AiTaskRunStatusFilter,
  AiTaskVerificationFilter,
  AiTaskEvent
} from '@shared/types'
import { MarkdownView } from './MarkdownView'
import { AI_ATTACHMENT_KIND_LABELS } from '@shared/aiAttachments'
import { t, useLanguage } from '../i18n'
import {
  conversationDisplayTitle,
  formatClockTime,
  formatFullDateTime,
  formatListTime,
  groupConversationsByDay,
  matchMessageIds,
  roleLabel,
  splitHighlightSegments
} from '../workspace/agentHistory'
import {
  formatDurationMs,
  formatSeconds,
  remainingSecondsAt,
  storedOutcomeKey,
  storedVerificationKey
} from '../workspace/runProgress'

const PAGE_SIZE = 30
const SEARCH_DEBOUNCE_MS = 250

interface AgentHistoryModalProps {
  sessionId: string
  hostName: string
  activeConversationId: string
  activeConversation?: AiConversationSummary | null
  saveHistoryEnabled: boolean
  locked: boolean
  lockReason?: 'busy' | 'approval' | 'question' | null
  attention?: { kind: 'approval' | 'question'; text: string } | null
  attentionProgress?: AiRunProgress | null
  initialTab?: 'conversations' | 'tasks'
  initialRunId?: string | null
  onClose: (focusInput?: boolean) => void
  onContinue: (conversation: AiConversationSummary) => void
  onReturnToTask: () => void
}

function emptyEntry(summary: AiConversationSummary): AiConversationSearchResult {
  return {
    ...summary,
    snippet: summary.snippet ?? '',
    fallbackTitle: summary.fallbackTitle ?? '',
    titleMatched: false,
    matchMessageIds: [],
    matchCount: 0
  }
}

function sortEntries(list: AiConversationSearchResult[]): AiConversationSearchResult[] {
  return list.slice().sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  })
}

function mergeEntries(
  base: AiConversationSearchResult[],
  incoming: AiConversationSearchResult[],
  active?: AiConversationSummary | null
): AiConversationSearchResult[] {
  const map = new Map<string, AiConversationSearchResult>()
  for (const item of base) map.set(item.id, item)
  for (const item of incoming) map.set(item.id, item)
  if (active && !map.has(active.id)) map.set(active.id, emptyEntry(active))
  return sortEntries([...map.values()])
}

function Highlighted({ text, query }: { text: string; query: string }): React.JSX.Element {
  const segments = splitHighlightSegments(text, query)
  return (
    <>
      {segments.map((segment, idx) =>
        segment.hit ? (
          <mark key={`hl-${idx}`} className="history-hit">
            {segment.text}
          </mark>
        ) : (
          <span key={`tx-${idx}`}>{segment.text}</span>
        )
      )}
    </>
  )
}

function AttentionRemaining({
  progress
}: {
  progress: AiRunProgress | null
}): React.JSX.Element | null {
  const [seconds, setSeconds] = useState<number>(() =>
    progress ? remainingSecondsAt(progress.remainingMs, 0) : 0
  )
  const anchorRef = useRef({ remainingMs: progress?.remainingMs ?? 0, at: performance.now() })
  useEffect(() => {
    if (!progress) return
    anchorRef.current = { remainingMs: progress.remainingMs, at: performance.now() }
    setSeconds(remainingSecondsAt(progress.remainingMs, 0))
  }, [progress?.runId, progress?.revision, progress?.remainingMs])
  useEffect(() => {
    if (!progress) return
    const tick = (): void => {
      const anchor = anchorRef.current
      const next = remainingSecondsAt(anchor.remainingMs, performance.now() - anchor.at)
      setSeconds((prev) => (prev === next ? prev : next))
    }
    tick()
    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [progress?.runId, progress?.revision])
  if (!progress) return null
  return (
    <span className="history-attention-remaining" aria-hidden="true">
      {t('剩余 {time}', { time: formatSeconds(seconds) })}
    </span>
  )
}

const TASK_RUN_STATUS_OPTIONS: Array<{ value: AiTaskRunStatusFilter; label: string }> = [
  { value: 'all', label: '全部运行结局' },
  { value: 'completed', label: '已结束' },
  { value: 'failed', label: '运行失败' },
  { value: 'cancelled', label: '已取消' },
  { value: 'max_steps', label: '轮次用尽' },
  { value: 'interrupted', label: '应用中断' }
]

const TASK_VERIFICATION_OPTIONS: Array<{ value: AiTaskVerificationFilter; label: string }> = [
  { value: 'all', label: '全部验收' },
  { value: 'passed', label: '通过' },
  { value: 'failed', label: '失败' },
  { value: 'unverified', label: '未验证' },
  { value: 'not_configured', label: '未配置验收' }
]

function taskRiskLabel(risk?: string): string {
  if (risk === 'low') return '低'
  if (risk === 'medium') return '中'
  if (risk === 'high') return '高'
  return risk || '-'
}

function taskApprovalLabel(approval?: string): string {
  switch (approval) {
    case 'auto':
      return '自动'
    case 'approved':
      return '已批准'
    case 'rejected':
      return '已拒绝'
    case 'cancelled':
      return '系统取消'
    case 'policy':
      return '策略拒绝'
    default:
      return approval || '-'
  }
}

function taskOutcomeLabel(outcome?: string): string {
  switch (outcome) {
    case 'success':
      return '调用已结束'
    case 'non_zero_exit':
      return '非零退出'
    case 'timeout':
      return '执行超时'
    case 'cancelled':
      return '已取消'
    case 'connection_lost':
      return '连接中断 / 结果未知'
    case 'unknown':
      return '结果未知'
    case 'error':
      return '执行失败'
    case 'written':
      return '写入成功'
    default:
      return outcome || '-'
  }
}

function taskCheckStatusLabel(status?: string): string {
  if (status === 'passed') return '通过'
  if (status === 'failed') return '失败'
  return '未验证'
}

function TaskEventRow({ event }: { event: AiTaskEvent }): React.JSX.Element {
  const time = `+${(event.offsetMs / 1000).toFixed(1)}s`
  if (event.kind === 'tool') {
    return (
      <div className="task-event task-event-tool">
        <span className="task-event-time mono">{time}</span>
        <span className="task-event-kind">{t('工具')}</span>
        <span className="mono">{event.toolName || '-'}</span>
        {event.risk && <span className="agent-tag">{t('风险 {level}', { level: t(taskRiskLabel(event.risk)) })}</span>}
        {event.approval && <span className="agent-tag">{t(taskApprovalLabel(event.approval))}</span>}
        {event.outcome && <span className="agent-tag">{t(taskOutcomeLabel(event.outcome))}</span>}
        {event.rejected && <span className="agent-tag">{t('已拒绝')}</span>}
        {event.wrote && <span className="agent-tag">{t('已写入')}</span>}
        {typeof event.exitCode === 'number' && (
          <span className="agent-tag">{t('退出码：{code}', { code: event.exitCode })}</span>
        )}
        {event.truncated && <span className="agent-tag">{t('输出已截断')}</span>}
        {event.resultUnknown && <span className="agent-tag">{t('结果未知，请核对现场')}</span>}
      </div>
    )
  }
  if (event.kind === 'approval') {
    return (
      <div className="task-event task-event-approval">
        <span className="task-event-time mono">{time}</span>
        <span className="task-event-kind">{t('审批')}</span>
        {event.toolName && <span className="mono">{event.toolName}</span>}
        <span className="agent-tag">{t(taskApprovalLabel(event.decision))}</span>
      </div>
    )
  }
  if (event.kind === 'change') {
    return (
      <div className="task-event task-event-change">
        <span className="task-event-time mono">{time}</span>
        <span className="task-event-kind">{t('状态变更')}</span>
        {event.toolName && <span className="mono">{event.toolName}</span>}
      </div>
    )
  }
  return (
    <div className="task-event task-event-check">
      <span className="task-event-time mono">{time}</span>
      <span className="task-event-kind">{t('验收')}</span>
      <span>{t('第 {index} 项', { index: event.checkIndex ?? 1 })}</span>
      <span className="mono">{event.checkId}</span>
      <span className={`agent-tag verify-tag-${event.checkStatus}`}>
        {t(taskCheckStatusLabel(event.checkStatus))}
      </span>
      {event.exitCodeOnly && <span className="agent-tag">{t('仅验证退出码')}</span>}
      {event.outputExpected !== undefined && (
        <span className="agent-tag">
          {event.outputMatched === true
            ? t('文字条件已满足')
            : event.outputMatched === false
              ? t('文字条件未满足')
              : t('文字条件未判定')}
        </span>
      )}
      {event.stale && <span className="agent-tag">{t('已过期')}</span>}
    </div>
  )
}

export function AgentHistoryModal({
  sessionId,
  hostName,
  activeConversationId,
  activeConversation,
  saveHistoryEnabled,
  locked,
  lockReason,
  attention,
  attentionProgress,
  initialTab,
  initialRunId,
  onClose,
  onContinue,
  onReturnToTask
}: AgentHistoryModalProps): React.JSX.Element {
  useLanguage()
  const [tab, setTab] = useState<'conversations' | 'tasks'>(initialTab ?? 'conversations')
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [appliedQuery, setAppliedQuery] = useState('')
  const [entries, setEntries] = useState<AiConversationSearchResult[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [listLoadingMore, setListLoadingMore] = useState(false)
  const [listError, setListError] = useState('')
  const [listMoreError, setListMoreError] = useState('')
  const [selectedId, setSelectedId] = useState('')

  const [previewMessages, setPreviewMessages] = useState<AiHistoryMessage[]>([])
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewLoadingMore, setPreviewLoadingMore] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [hasMoreBefore, setHasMoreBefore] = useState(false)
  const [hasMoreAfter, setHasMoreAfter] = useState(false)
  const [matchIds, setMatchIds] = useState<number[]>([])
  const [hitIndex, setHitIndex] = useState(0)
  const [copiedId, setCopiedId] = useState<number | null>(null)

  const [narrow, setNarrow] = useState(false)
  const [readingDetail, setReadingDetail] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  // D2b task records tab state (kept separate from conversation search/list state).
  const [taskQuery, setTaskQuery] = useState('')
  const [taskComposing, setTaskComposing] = useState(false)
  const [taskAppliedQuery, setTaskAppliedQuery] = useState('')
  const [taskRunStatus, setTaskRunStatus] = useState<AiTaskRunStatusFilter>('all')
  const [taskVerification, setTaskVerification] = useState<AiTaskVerificationFilter>('all')
  const [taskEntries, setTaskEntries] = useState<AiTaskRecordSummary[]>([])
  const [taskTotal, setTaskTotal] = useState(0)
  const [taskNextCursor, setTaskNextCursor] = useState<string | null>(null)
  const [taskLoading, setTaskLoading] = useState(false)
  const [taskLoadingMore, setTaskLoadingMore] = useState(false)
  const [taskError, setTaskError] = useState('')
  const [taskMoreError, setTaskMoreError] = useState('')
  const [taskSelectedRunId, setTaskSelectedRunId] = useState('')
  const [taskDetail, setTaskDetail] = useState<AiTaskRecordDetail | null>(null)
  const [taskDetailLoading, setTaskDetailLoading] = useState(false)
  const [taskDetailError, setTaskDetailError] = useState('')
  const [taskReloadTick, setTaskReloadTick] = useState(0)
  const [taskPreviewMode, setTaskPreviewMode] = useState(false)
  const [taskPreviewMessages, setTaskPreviewMessages] = useState<AiHistoryMessage[]>([])
  const [taskPreviewLoading, setTaskPreviewLoading] = useState(false)
  const [taskPreviewMoreLoading, setTaskPreviewMoreLoading] = useState(false)
  const [taskPreviewError, setTaskPreviewError] = useState('')
  const [taskPreviewHasMoreBefore, setTaskPreviewHasMoreBefore] = useState(false)
  const [taskPreviewHasMoreAfter, setTaskPreviewHasMoreAfter] = useState(false)

  const modalRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const titleRef = useRef<HTMLHeadingElement | null>(null)
  const backRef = useRef<HTMLButtonElement | null>(null)

  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const queryRef = useRef(query)
  queryRef.current = query
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const activeConversationRef = useRef(activeConversation)
  activeConversationRef.current = activeConversation
  const activeConversationIdRef = useRef(activeConversationId)
  activeConversationIdRef.current = activeConversationId
  const listSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const pendingPrependRef = useRef<{ height: number; top: number } | null>(null)
  const pendingScrollMsgIdRef = useRef<number | null>(null)
  const pendingScrollBottomRef = useRef(false)
  const copiedTimerRef = useRef<number | null>(null)

  const taskSearchRef = useRef<HTMLInputElement | null>(null)
  const taskListRef = useRef<HTMLDivElement | null>(null)
  const taskTitleRef = useRef<HTMLHeadingElement | null>(null)
  const taskBackRef = useRef<HTMLButtonElement | null>(null)
  const taskPreviewRef = useRef<HTMLDivElement | null>(null)
  const taskListSeqRef = useRef(0)
  const taskDetailSeqRef = useRef(0)
  const taskPreviewSeqRef = useRef(0)
  const taskSelectedRunIdRef = useRef(taskSelectedRunId)
  taskSelectedRunIdRef.current = taskSelectedRunId
  const taskEntriesRef = useRef<AiTaskRecordSummary[]>(taskEntries)
  taskEntriesRef.current = taskEntries
  const taskQueryRef = useRef(taskQuery)
  taskQueryRef.current = taskQuery
  const pendingInitialRunRef = useRef<string>(initialRunId ?? '')
  const pendingTaskScrollRef = useRef<number | null>(null)

  const fetchFirstPage = useCallback(
    async (sid: string, q: string, seq: number): Promise<void> => {
      setAppliedQuery(q)
      setListLoading(true)
      setListLoadingMore(false)
      setListError('')
      setListMoreError('')
      let incoming: AiConversationSearchResult[] = []
      let next: string | null = null
      let count = 0
      if (q) {
        const res = await window.remoteApi.ai.searchConversations({
          sessionId: sid,
          query: q,
          cursor: null,
          limit: PAGE_SIZE
        })
        if (seq !== listSeqRef.current || sessionRef.current !== sid) return
        if (!res.ok) {
          setListLoading(false)
          setEntries([])
          setNextCursor(null)
          setTotal(0)
          setListError(res.error)
          return
        }
        incoming = res.data.results
        next = res.data.nextCursor
        count = res.data.total
      } else {
        const res = await window.remoteApi.ai.listConversationsPage({
          sessionId: sid,
          cursor: null,
          limit: PAGE_SIZE
        })
        if (seq !== listSeqRef.current || sessionRef.current !== sid) return
        if (!res.ok) {
          setListLoading(false)
          setEntries([])
          setNextCursor(null)
          setTotal(0)
          setListError(res.error)
          return
        }
        incoming = res.data.conversations.map(emptyEntry)
        next = res.data.nextCursor
        count = res.data.total
      }
      const active = activeConversationRef.current
      const activeId = activeConversationIdRef.current
      const merged = q ? sortEntries(incoming) : mergeEntries([], incoming, active)
      setEntries(merged)
      entriesRef.current = merged
      setNextCursor(next)
      setTotal(count)
      setListLoading(false)
      setReadingDetail(false)
      let nextSelected = ''
      if (q) {
        nextSelected = merged[0]?.id ?? ''
      } else if (activeId && merged.some((e) => e.id === activeId)) {
        nextSelected = activeId
      } else {
        nextSelected = merged[0]?.id ?? ''
      }
      setSelectedId(nextSelected)
      selectedIdRef.current = nextSelected
    },
    []
  )

  // Search / list loading, debounced and gated on IME composition.
  useEffect(() => {
    if (composing) return
    const sid = sessionId
    const q = query.trim()
    const seq = ++listSeqRef.current
    previewSeqRef.current += 1
    setEntries([])
    entriesRef.current = []
    setNextCursor(null)
    setTotal(0)
    setSelectedId('')
    selectedIdRef.current = ''
    setPreviewMessages([])
    setPreviewError('')
    setPreviewLoading(false)
    setPreviewLoadingMore(false)
    setMatchIds([])
    setHitIndex(0)
    setReadingDetail(false)
    setListError('')
    setListMoreError('')
    setListLoading(true)
    const timer = window.setTimeout(() => {
      void fetchFirstPage(sid, q, seq)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [sessionId, query, composing, fetchFirstPage, reloadTick])

  const fetchTaskFirstPage = useCallback(
    async (
      sid: string,
      q: string,
      runStatus: AiTaskRunStatusFilter,
      verification: AiTaskVerificationFilter,
      seq: number
    ): Promise<void> => {
      setTaskAppliedQuery(q)
      setTaskLoading(true)
      setTaskLoadingMore(false)
      setTaskError('')
      setTaskMoreError('')
      const res = await window.remoteApi.ai.listTaskPage({
        sessionId: sid,
        query: q || undefined,
        runStatus,
        verificationFilter: verification,
        cursor: null,
        limit: PAGE_SIZE
      })
      if (seq !== taskListSeqRef.current || sessionRef.current !== sid) return
      setTaskLoading(false)
      if (!res.ok) {
        setTaskEntries([])
        taskEntriesRef.current = []
        setTaskNextCursor(null)
        setTaskTotal(0)
        setTaskSelectedRunId('')
        taskSelectedRunIdRef.current = ''
        setTaskError(res.error)
        return
      }
      const incoming = res.data.tasks
      setTaskEntries(incoming)
      taskEntriesRef.current = incoming
      setTaskNextCursor(res.data.nextCursor)
      setTaskTotal(res.data.total)
      const wanted = pendingInitialRunRef.current
      pendingInitialRunRef.current = ''
      const nextSelected =
        wanted && !q && runStatus === 'all' && verification === 'all'
          ? wanted
          : incoming[0]?.runId ?? ''
      setTaskSelectedRunId(nextSelected)
      taskSelectedRunIdRef.current = nextSelected
    },
    []
  )

  // Task records tab list loading (separate search/filter state from conversations).
  useEffect(() => {
    if (tab !== 'tasks') return
    if (taskComposing) return
    const sid = sessionId
    const q = taskQuery.trim()
    const seq = ++taskListSeqRef.current
    taskDetailSeqRef.current += 1
    taskPreviewSeqRef.current += 1
    setTaskEntries([])
    taskEntriesRef.current = []
    setTaskNextCursor(null)
    setTaskTotal(0)
    setTaskSelectedRunId('')
    taskSelectedRunIdRef.current = ''
    setTaskDetail(null)
    setTaskDetailError('')
    setTaskDetailLoading(false)
    setTaskPreviewMode(false)
    setTaskPreviewMessages([])
    setTaskPreviewError('')
    setReadingDetail(false)
    setTaskError('')
    setTaskMoreError('')
    setTaskLoading(true)
    const timer = window.setTimeout(() => {
      void fetchTaskFirstPage(sid, q, taskRunStatus, taskVerification, seq)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [
    tab,
    sessionId,
    taskQuery,
    taskComposing,
    taskRunStatus,
    taskVerification,
    taskReloadTick,
    fetchTaskFirstPage
  ])

  // Task detail loading for the selected run.
  useEffect(() => {
    if (tab !== 'tasks' || !taskSelectedRunId) {
      setTaskDetail(null)
      setTaskDetailError('')
      setTaskDetailLoading(false)
      setTaskPreviewMode(false)
      setTaskPreviewMessages([])
      setTaskPreviewError('')
      return
    }
    const sid = sessionId
    const runId = taskSelectedRunId
    const seq = ++taskDetailSeqRef.current
    setTaskDetail(null)
    setTaskDetailError('')
    setTaskDetailLoading(true)
    setTaskPreviewMode(false)
    setTaskPreviewMessages([])
    setTaskPreviewError('')
    void window.remoteApi.ai.getTaskDetail({ sessionId: sid, runId }).then((res) => {
      if (
        seq !== taskDetailSeqRef.current ||
        sessionRef.current !== sid ||
        taskSelectedRunIdRef.current !== runId
      ) {
        return
      }
      setTaskDetailLoading(false)
      if (!res.ok) {
        setTaskDetail(null)
        setTaskDetailError(res.error)
        return
      }
      if (!res.data) {
        setTaskDetail(null)
        setTaskDetailError(t('该任务记录不存在或不属于当前主机'))
        return
      }
      setTaskDetail(res.data)
    })
  }, [tab, sessionId, taskSelectedRunId])

  useLayoutEffect(() => {
    const box = taskPreviewRef.current
    if (!box || !taskPreviewMode || taskPreviewMessages.length === 0) return
    const targetId = pendingTaskScrollRef.current
    pendingTaskScrollRef.current = null
    if (targetId === null) {
      box.scrollTop = box.scrollHeight
      return
    }
    const target = box.querySelector(`[data-task-msg-id="${targetId}"]`) as HTMLElement | null
    if (target) {
      const boxRect = box.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      box.scrollTop += targetRect.top - boxRect.top - Math.max(0, (box.clientHeight - targetRect.height) / 2)
    } else {
      box.scrollTop = box.scrollHeight
    }
  }, [taskPreviewMode, taskPreviewMessages])

  // Focus search on open and observe modal width for narrow layout switching.
  useEffect(() => {
    const id = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [])

  useEffect(() => {
    const el = modalRef.current
    if (!el) return
    const measure = (): void => {
      const fontRaw = getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size')
      const fontPx = parseFloat(fontRaw) || 13
      const threshold = 820 + Math.max(0, fontPx - 13) * 30
      setNarrow(el.getBoundingClientRect().width < threshold)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    // Font size / density changes do not resize the modal element itself.
    const mutation = new MutationObserver(measure)
    mutation.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-density', 'data-theme']
    })
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])

  // Esc backs out one layer at a time inside the modal only; Tab stays inside
  // the dialog so terminal/global shortcuts and background controls are not reached.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Tab') {
        const root = modalRef.current
        if (!root) return
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), a[href]'
          )
        ).filter((el) => el.getClientRects().length > 0 && !el.hasAttribute('disabled'))
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (!active || !root.contains(active)) {
          e.preventDefault()
          first.focus()
          return
        }
        if (e.shiftKey && active === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
        return
      }
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (tab === 'tasks') {
        if (taskPreviewMode) {
          backTaskPreview()
          return
        }
        if (narrow && readingDetail) {
          backTaskToList()
          return
        }
        if (taskQueryRef.current) {
          setTaskQuery('')
          requestAnimationFrame(() => taskSearchRef.current?.focus())
          return
        }
        onClose(false)
        return
      }
      if (narrow && readingDetail) {
        setReadingDetail(false)
        requestAnimationFrame(() => backRef.current?.focus({ preventScroll: true }))
        return
      }
      if (queryRef.current) {
        setQuery('')
        requestAnimationFrame(() => searchRef.current?.focus())
        return
      }
      onClose(false)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [narrow, readingDetail, onClose, tab, taskPreviewMode])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const loadPreview = useCallback(
    async (convId: string, aroundId: number | null, keepMessages = false): Promise<void> => {
      const sid = sessionRef.current
      const seq = ++previewSeqRef.current
      if (!keepMessages) setPreviewMessages([])
      setPreviewError('')
      setPreviewLoading(true)
      setPreviewLoadingMore(false)
      pendingPrependRef.current = null
      const res = await window.remoteApi.ai.getMessagePage({
        sessionId: sid,
        conversationId: convId,
        limit: PAGE_SIZE,
        ...(aroundId ? { aroundId } : {})
      })
      if (seq !== previewSeqRef.current || sessionRef.current !== sid || selectedIdRef.current !== convId) {
        return
      }
      setPreviewLoading(false)
      if (!res.ok) {
        setPreviewMessages([])
        setPreviewError(res.error)
        setHasMoreBefore(false)
        setHasMoreAfter(false)
        return
      }
      if (!res.data.exists) {
        setPreviewMessages([])
        setPreviewError(t('该对话已不存在或不属于当前主机'))
        setHasMoreBefore(false)
        setHasMoreAfter(false)
        return
      }
      // Arm the scroll target only when the page arrives so the empty reset
      // render does not consume it.
      pendingScrollMsgIdRef.current = aroundId
      pendingScrollBottomRef.current = aroundId === null
      setPreviewMessages(res.data.messages)
      setHasMoreBefore(res.data.hasMoreBefore)
      setHasMoreAfter(res.data.hasMoreAfter)
    },
    []
  )

  // Load preview when the selected conversation or applied query changes.
  useEffect(() => {
    if (!selectedId) {
      previewSeqRef.current += 1
      setPreviewMessages([])
      setPreviewError('')
      setPreviewLoading(false)
      setHasMoreBefore(false)
      setHasMoreAfter(false)
      setMatchIds([])
      setHitIndex(0)
      return
    }
    const entry = entriesRef.current.find((e) => e.id === selectedId)
    const ids = appliedQuery ? matchMessageIds(entry) : []
    setMatchIds(ids)
    setHitIndex(0)
    void loadPreview(selectedId, ids[0] ?? null)
  }, [selectedId, appliedQuery, loadPreview])

  // Scroll preview to the current match (or top of latest page) after messages render.
  useLayoutEffect(() => {
    const box = previewRef.current
    if (!box) return
    const anchor = pendingPrependRef.current
    if (anchor) {
      pendingPrependRef.current = null
      box.scrollTop = box.scrollHeight - anchor.height + anchor.top
      return
    }
    if (previewMessages.length === 0) return
    const targetId = pendingScrollMsgIdRef.current
    const shouldBottom = pendingScrollBottomRef.current
    pendingScrollBottomRef.current = false
    if (targetId === null) {
      if (shouldBottom) box.scrollTop = box.scrollHeight
      return
    }
    pendingScrollMsgIdRef.current = null
    const target = box.querySelector(`[data-msg-id="${targetId}"]`) as HTMLElement | null
    if (target) {
      const boxRect = box.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      box.scrollTop += targetRect.top - boxRect.top - Math.max(0, (box.clientHeight - targetRect.height) / 2)
    } else {
      box.scrollTop = box.scrollHeight
    }
  }, [previewMessages])

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? null,
    [entries, selectedId]
  )

  const selectedSummary = useMemo<AiConversationSummary | null>(() => {
    if (!selectedEntry) return null
    return {
      id: selectedEntry.id,
      sessionId: selectedEntry.sessionId,
      title: selectedEntry.title,
      messageCount: selectedEntry.messageCount,
      createdAt: selectedEntry.createdAt,
      updatedAt: selectedEntry.updatedAt,
      snippet: selectedEntry.snippet,
      fallbackTitle: selectedEntry.fallbackTitle
    }
  }, [selectedEntry])

  const groups = useMemo(() => groupConversationsByDay(entries), [entries])

  async function loadMoreConversations(): Promise<void> {
    if (!nextCursor || listLoadingMore) return
    const sid = sessionId
    const q = appliedQuery
    const seq = listSeqRef.current
    setListLoadingMore(true)
    setListMoreError('')
    let incoming: AiConversationSearchResult[] = []
    let next: string | null = null
    let count = 0
    if (q) {
      const res = await window.remoteApi.ai.searchConversations({
        sessionId: sid,
        query: q,
        cursor: nextCursor,
        limit: PAGE_SIZE
      })
      if (seq !== listSeqRef.current || sessionRef.current !== sid) return
      setListLoadingMore(false)
      if (!res.ok) {
        setListMoreError(res.error)
        return
      }
      incoming = res.data.results
      next = res.data.nextCursor
      count = res.data.total
    } else {
      const res = await window.remoteApi.ai.listConversationsPage({
        sessionId: sid,
        cursor: nextCursor,
        limit: PAGE_SIZE
      })
      if (seq !== listSeqRef.current || sessionRef.current !== sid) return
      setListLoadingMore(false)
      if (!res.ok) {
        setListMoreError(res.error)
        return
      }
      incoming = res.data.conversations.map(emptyEntry)
      next = res.data.nextCursor
      count = res.data.total
    }
    const merged = mergeEntries(entriesRef.current, incoming, q ? null : activeConversationRef.current)
    entriesRef.current = merged
    setEntries(merged)
    setNextCursor(next)
    setTotal(count)
    setListMoreError('')
  }

  function retryList(): void {
    setReloadTick((v) => v + 1)
  }

  function chooseEntry(entry: AiConversationSearchResult, enterDetail: boolean): void {
    setSelectedId(entry.id)
    selectedIdRef.current = entry.id
    if (enterDetail && narrow) {
      setReadingDetail(true)
      requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true }))
    }
  }

  function backToList(): void {
    setReadingDetail(false)
    requestAnimationFrame(() => {
      const current = listRef.current?.querySelector('[aria-current="true"]') as HTMLElement | null
      current?.scrollIntoView({ block: 'nearest' })
      current?.focus({ preventScroll: true })
    })
  }

  function moveSelection(delta: -1 | 1): void {
    if (entries.length === 0) return
    const idx = entries.findIndex((e) => e.id === selectedId)
    const next = entries[Math.max(0, Math.min(entries.length - 1, (idx < 0 ? 0 : idx) + delta))]
    if (!next) return
    setSelectedId(next.id)
    selectedIdRef.current = next.id
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector(`[data-conv-id="${CSS.escape(next.id)}"]`) as HTMLElement | null
      el?.scrollIntoView({ block: 'nearest' })
    })
  }

  function clearQuery(): void {
    setQuery('')
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  async function loadPreviewMore(direction: 'before' | 'after'): Promise<void> {
    if (!selectedId || previewLoadingMore) return
    const box = previewRef.current
    const sid = sessionRef.current
    const convId = selectedId
    const seq = ++previewSeqRef.current
    if (direction === 'before' && box) {
      pendingPrependRef.current = { height: box.scrollHeight, top: box.scrollTop }
    } else {
      pendingPrependRef.current = null
    }
    setPreviewLoadingMore(true)
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: convId,
      limit: PAGE_SIZE,
      ...(direction === 'before'
        ? { beforeId: previewMessages[0]?.id }
        : { afterId: previewMessages[previewMessages.length - 1]?.id })
    })
    if (seq !== previewSeqRef.current || sessionRef.current !== sid || selectedIdRef.current !== convId) {
      return
    }
    setPreviewLoadingMore(false)
    if (!res.ok) {
      pendingPrependRef.current = null
      setPreviewError(res.error)
      return
    }
    if (!res.data.exists) {
      pendingPrependRef.current = null
      setPreviewError(t('该对话已不存在或不属于当前主机'))
      return
    }
    setPreviewError('')
    setPreviewMessages((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of res.data.messages) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
    if (direction === 'before') setHasMoreBefore(res.data.hasMoreBefore)
    else setHasMoreAfter(res.data.hasMoreAfter)
  }

  function scrollToMessage(id: number): void {
    const box = previewRef.current
    if (!box) return
    const target = box.querySelector(`[data-msg-id="${id}"]`) as HTMLElement | null
    if (!target) return
    const boxRect = box.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    box.scrollTop += targetRect.top - boxRect.top - Math.max(0, (box.clientHeight - targetRect.height) / 2)
  }

  function goToHit(delta: -1 | 1): void {
    if (matchIds.length === 0) return
    const nextIndex = Math.max(0, Math.min(matchIds.length - 1, hitIndex + delta))
    if (nextIndex === hitIndex) return
    setHitIndex(nextIndex)
    const targetId = matchIds[nextIndex]
    if (previewMessages.some((m) => m.id === targetId)) {
      requestAnimationFrame(() => scrollToMessage(targetId))
    } else {
      void loadPreview(selectedId, targetId)
    }
  }

  function handleSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.nativeEvent.isComposing || composing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveSelection(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveSelection(-1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const entry = entries.find((item) => item.id === selectedId) ?? entries[0]
      if (!entry) return
      chooseEntry(entry, true)
      if (!narrow) {
        requestAnimationFrame(() => previewRef.current?.focus({ preventScroll: true }))
      }
    }
  }

  async function copyMessage(message: AiHistoryMessage): Promise<void> {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopiedId(message.id)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500)
    } catch {
      // Clipboard access denied; nothing to do.
    }
  }

  const canContinue =
    Boolean(selectedId) &&
    selectedId !== activeConversationId &&
    !locked &&
    saveHistoryEnabled
  const continueDisabled = locked
    ? false
    : !selectedId || (selectedId !== activeConversationId && !canContinue)
  const continueLabel = locked
    ? t('返回当前任务')
    : selectedId === activeConversationId
      ? t('返回当前对话')
      : t('继续对话')
  const continueTitle = continueDisabled
    ? locked
      ? t('任务运行中，结束后可切换对话')
      : !saveHistoryEnabled
        ? t('已关闭历史保存，旧记录仅供查看')
        : t('请选择一个对话')
    : undefined
  const handlePrimaryAction = (): void => {
    if (locked) {
      onReturnToTask()
      return
    }
    if (selectedId === activeConversationId) {
      onClose(true)
      return
    }
    if (selectedSummary) onContinue(selectedSummary)
  }

  let note = t('只读预览，原对话的草稿会保留。')
  if (locked) {
    note =
      lockReason === 'approval'
        ? t('有待处理的审批，请先返回当前任务。')
        : lockReason === 'question'
          ? t('有待回答的追问，请先返回当前任务。')
          : t('任务运行中，结束后可切换对话。')
  } else if (!saveHistoryEnabled) {
    note =
      selectedId === activeConversationId
        ? t('正在预览当前对话 · 已关闭历史保存，新消息不会写入记录。')
        : t('已关闭历史保存，旧记录仅供查看，不能继续旧上下文。')
  } else if (selectedId === activeConversationId) {
    note = t('正在预览当前对话')
  }

  const selectedTitle = selectedEntry ? conversationDisplayTitle(selectedEntry) : ''
  const hitsAvailable = matchIds.length > 0

  function handleSelect(entry: AiConversationSearchResult): void {
    chooseEntry(entry, true)
  }

  function switchTab(next: 'conversations' | 'tasks'): void {
    if (next === tab) return
    setTab(next)
    setReadingDetail(false)
    setTaskPreviewMode(false)
    requestAnimationFrame(() => {
      if (next === 'tasks') taskSearchRef.current?.focus()
      else searchRef.current?.focus()
    })
  }

  function chooseTask(entry: AiTaskRecordSummary, enterDetail: boolean): void {
    setTaskSelectedRunId(entry.runId)
    taskSelectedRunIdRef.current = entry.runId
    if (enterDetail && narrow) {
      setReadingDetail(true)
      requestAnimationFrame(() => taskTitleRef.current?.focus({ preventScroll: true }))
    }
  }

  function backTaskToList(): void {
    setReadingDetail(false)
    setTaskPreviewMode(false)
    requestAnimationFrame(() => {
      const current = taskListRef.current?.querySelector('[aria-current="true"]') as HTMLElement | null
      current?.scrollIntoView({ block: 'nearest' })
      current?.focus({ preventScroll: true })
    })
  }

  function handleTaskSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.nativeEvent.isComposing || taskComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const list = taskEntriesRef.current
      if (list.length === 0) return
      const idx = list.findIndex((item) => item.runId === taskSelectedRunIdRef.current)
      const delta = e.key === 'ArrowDown' ? 1 : -1
      const next = list[Math.max(0, Math.min(list.length - 1, (idx < 0 ? 0 : idx) + delta))]
      if (!next) return
      chooseTask(next, false)
      requestAnimationFrame(() => {
        const el = taskListRef.current?.querySelector(
          `[data-run-id="${CSS.escape(next.runId)}"]`
        ) as HTMLElement | null
        el?.scrollIntoView({ block: 'nearest' })
      })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const entry = taskEntriesRef.current.find((item) => item.runId === taskSelectedRunIdRef.current) ?? taskEntriesRef.current[0]
      if (entry) chooseTask(entry, true)
    }
  }

  async function loadMoreTasks(): Promise<void> {
    if (!taskNextCursor || taskLoadingMore) return
    const sid = sessionId
    const seq = taskListSeqRef.current
    setTaskLoadingMore(true)
    setTaskMoreError('')
    const res = await window.remoteApi.ai.listTaskPage({
      sessionId: sid,
      query: taskAppliedQuery || undefined,
      runStatus: taskRunStatus,
      verificationFilter: taskVerification,
      cursor: taskNextCursor,
      limit: PAGE_SIZE
    })
    if (seq !== taskListSeqRef.current || sessionRef.current !== sid) return
    setTaskLoadingMore(false)
    if (!res.ok) {
      setTaskMoreError(res.error)
      return
    }
    const merged = [...taskEntriesRef.current]
    const seen = new Set(merged.map((item) => item.runId))
    for (const item of res.data.tasks) {
      if (!seen.has(item.runId)) {
        merged.push(item)
        seen.add(item.runId)
      }
    }
    setTaskEntries(merged)
    taskEntriesRef.current = merged
    setTaskNextCursor(res.data.nextCursor)
    setTaskTotal(res.data.total)
  }

  function retryTasks(): void {
    setTaskReloadTick((v) => v + 1)
  }

  async function openTaskPreview(): Promise<void> {
    const detail = taskDetail
    if (!detail || !detail.questionAvailable) return
    const sid = sessionId
    const seq = ++taskPreviewSeqRef.current
    setTaskPreviewMode(true)
    setTaskPreviewMessages([])
    setTaskPreviewError('')
    setTaskPreviewLoading(true)
    setTaskPreviewHasMoreBefore(false)
    setTaskPreviewHasMoreAfter(false)
    pendingTaskScrollRef.current = detail.userMessageId
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: detail.conversationId,
      aroundId: detail.userMessageId,
      limit: PAGE_SIZE
    })
    if (seq !== taskPreviewSeqRef.current || sessionRef.current !== sid) return
    setTaskPreviewLoading(false)
    if (!res.ok) {
      setTaskPreviewError(res.error)
      return
    }
    if (!res.data.exists) {
      setTaskPreviewError(t('该对话已不存在或不属于当前主机'))
      return
    }
    setTaskPreviewMessages(res.data.messages)
    setTaskPreviewHasMoreBefore(res.data.hasMoreBefore)
    setTaskPreviewHasMoreAfter(res.data.hasMoreAfter)
  }

  function backTaskPreview(): void {
    setTaskPreviewMode(false)
    setTaskPreviewMessages([])
    setTaskPreviewError('')
    requestAnimationFrame(() => taskTitleRef.current?.focus({ preventScroll: true }))
  }

  async function loadTaskPreviewMore(direction: 'before' | 'after'): Promise<void> {
    const detail = taskDetail
    if (!detail || taskPreviewMoreLoading) return
    if (direction === 'before' && !taskPreviewHasMoreBefore) return
    if (direction === 'after' && !taskPreviewHasMoreAfter) return
    const sid = sessionId
    const seq = ++taskPreviewSeqRef.current
    setTaskPreviewMoreLoading(true)
    const box = taskPreviewRef.current
    const anchor = direction === 'before' && box ? { height: box.scrollHeight, top: box.scrollTop } : null
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: detail.conversationId,
      limit: PAGE_SIZE,
      ...(direction === 'before'
        ? { beforeId: taskPreviewMessages[0]?.id }
        : { afterId: taskPreviewMessages[taskPreviewMessages.length - 1]?.id })
    })
    if (seq !== taskPreviewSeqRef.current || sessionRef.current !== sid) return
    setTaskPreviewMoreLoading(false)
    if (!res.ok) {
      setTaskPreviewError(res.error)
      return
    }
    if (!res.data.exists) {
      setTaskPreviewError(t('该对话已不存在或不属于当前主机'))
      return
    }
    setTaskPreviewError('')
    setTaskPreviewMessages((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of res.data.messages) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
    if (direction === 'before') setTaskPreviewHasMoreBefore(res.data.hasMoreBefore)
    else setTaskPreviewHasMoreAfter(res.data.hasMoreAfter)
    if (anchor && box) {
      requestAnimationFrame(() => {
        const b = taskPreviewRef.current
        if (b) b.scrollTop = b.scrollHeight - anchor.height + anchor.top
      })
    }
  }

  async function retryTaskDetail(): Promise<void> {
    if (!taskSelectedRunId) return
    const sid = sessionId
    const runId = taskSelectedRunId
    const seq = ++taskDetailSeqRef.current
    setTaskDetailError('')
    setTaskDetailLoading(true)
    const res = await window.remoteApi.ai.getTaskDetail({ sessionId: sid, runId })
    if (
      seq !== taskDetailSeqRef.current ||
      sessionRef.current !== sid ||
      taskSelectedRunIdRef.current !== runId
    ) {
      return
    }
    setTaskDetailLoading(false)
    if (!res.ok) {
      setTaskDetailError(res.error)
      return
    }
    if (!res.data) {
      setTaskDetailError(t('该任务记录不存在或不属于当前主机'))
      return
    }
    setTaskDetail(res.data)
  }

  return createPortal(
    <div className="history-backdrop" onMouseDown={() => onClose(false)}>
      <div
        ref={modalRef}
        className={`history-modal ${narrow ? 'is-narrow' : ''} ${readingDetail ? 'is-reading' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="history-top">
          <h1 id="history-title">{t(tab === 'tasks' ? '任务记录' : '历史对话')}</h1>
          <span className="history-host" title={hostName}>
            <span className="history-host-name">{hostName}</span>
            <span className="history-host-extra">{t('· 仅查本机记录')}</span>
          </span>
          <button
            type="button"
            className="icon-btn history-close"
            onClick={() => onClose(false)}
            aria-label={t('关闭历史，返回原对话')}
            title={t('关闭历史，返回原对话 (Esc)')}
          >
            ×
          </button>
        </header>

        <div className="history-tabs" role="tablist" aria-label={t('历史视图')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'conversations'}
            className={`history-tab ${tab === 'conversations' ? 'is-active' : ''}`}
            onClick={() => switchTab('conversations')}
          >
            {t('对话')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            className={`history-tab ${tab === 'tasks' ? 'is-active' : ''}`}
            onClick={() => switchTab('tasks')}
          >
            {t('任务记录')}
          </button>
        </div>

        {attention && (
          <div className="history-attention" role="alert">
            <span>{attention.text}</span>
            <AttentionRemaining progress={attentionProgress ?? null} />
            <button type="button" className="btn-primary btn-xs" onClick={onReturnToTask}>
              {t('返回当前任务')}
            </button>
          </div>
        )}

        <div className="history-columns">
          <aside className="history-rail" hidden={tab !== 'conversations'} aria-label={t('对话列表')}>
            <div className="history-search">
              <span className="history-search-icon" aria-hidden="true">⌕</span>
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={(e) => {
                  setComposing(false)
                  setQuery(e.currentTarget.value)
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={t('搜索标题或消息正文')}
                aria-label={t('搜索对话标题或消息正文')}
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
              />
              {query && (
                <button
                  type="button"
                  className="icon-btn history-search-clear"
                  onClick={clearQuery}
                  aria-label={t('清除搜索')}
                  title={t('清除搜索')}
                >
                  ×
                </button>
              )}
            </div>
            <div className="history-total" role="status">
              {listLoading
                ? t('读取中…')
                : `${appliedQuery ? t('找到 {count} 个对话', { count: total }) : t('共 {count} 个对话', { count: total })}${locked ? t(' · 仅可查看') : ''}`}
            </div>
            <div className="history-list" ref={listRef}>
              {listLoading && (
                <div className="history-empty">
                  {appliedQuery ? t('正在搜索本机历史…') : t('正在读取本机历史…')}
                </div>
              )}
              {!listLoading && listError && (
                <div className="history-empty">
                  <div className="history-error" role="alert">{listError}</div>
                  <button type="button" className="btn-ghost btn-xs" onClick={retryList}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!listLoading && !listError && entries.length === 0 && (
                <div className="history-empty">
                  <div>
                    {appliedQuery
                      ? t('没有匹配的对话，试试更短的关键词。')
                      : t('该主机还没有保存的对话。')}
                  </div>
                  {appliedQuery && (
                    <button type="button" className="btn-ghost btn-xs" onClick={clearQuery}>
                      {t('清除搜索')}
                    </button>
                  )}
                </div>
              )}
              {!listLoading && !listError && groups.map((group) => (
                <div key={group.key} className="history-group">
                  <h3>{t(group.label)}</h3>
                  {group.items.map((entry) => {
                    const isCurrent = entry.id === activeConversationId
                    const isSelected = entry.id === selectedId
                    const title = conversationDisplayTitle(entry)
                    const snippet = entry.snippet || t('尚无消息')
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className="history-entry"
                        data-conv-id={entry.id}
                        aria-current={isSelected}
                        onClick={() => handleSelect(entry)}
                        title={title}
                      >
                        <span className="history-entry-head">
                          <strong className="history-entry-title">
                            <Highlighted text={title} query={appliedQuery} />
                          </strong>
                          <time dateTime={entry.updatedAt}>{formatListTime(entry.updatedAt)}</time>
                        </span>
                        <p className="history-entry-snippet">
                          <Highlighted text={snippet} query={appliedQuery} />
                        </p>
                        <span className="history-entry-meta">
                          <span>{t('{count} 条消息', { count: entry.messageCount })}</span>
                          {appliedQuery && (
                            <span>
                              {entry.matchCount > 0
                                ? t('{count} 条匹配', { count: entry.matchCount })
                                : entry.titleMatched
                                  ? t('标题匹配')
                                  : ''}
                            </span>
                          )}
                          {isCurrent && <span className="history-current-tag">{t('当前对话')}</span>}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
              {!listLoading && !listError && nextCursor && (
                <div className="history-more-row">
                  {listMoreError && (
                    <div className="history-error" role="alert">{listMoreError}</div>
                  )}
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={listLoadingMore}
                    onClick={() => void loadMoreConversations()}
                  >
                    {listLoadingMore
                      ? t('加载中…')
                      : listMoreError
                        ? t('重试加载更多')
                        : t('加载更多对话')}
                  </button>
                </div>
              )}
            </div>
          </aside>

          <section className="history-detail" hidden={tab !== 'conversations'} aria-label={t('对话预览')}>
            {!selectedEntry ? (
              <div className="history-detail-empty">
                {listLoading
                  ? t('正在读取对话…')
                  : appliedQuery && entries.length === 0
                    ? t('保存的消息会显示在这里。')
                    : t('选择左侧对话查看只读预览。')}
              </div>
            ) : (
              <>
                <div className="history-detail-head">
                  {narrow && (
                    <button
                      ref={backRef}
                      type="button"
                      className="icon-btn history-back"
                      onClick={backToList}
                      aria-label={t('返回列表')}
                      title={t('返回列表')}
                    >
                      ←
                    </button>
                  )}
                  <div className="history-detail-title-wrap">
                    <h2 ref={titleRef} className="history-detail-title" tabIndex={-1}>
                      <Highlighted text={selectedTitle} query={appliedQuery} />
                    </h2>
                    <div className="history-detail-meta">
                      {formatListTime(selectedEntry.updatedAt)}
                      {' '}
                      {formatClockTime(selectedEntry.updatedAt)}
                      {' '}
                      {t('更新 · {count} 条消息', { count: selectedEntry.messageCount })}
                    </div>
                  </div>
                  {hitsAvailable && (
                    <div className="history-hits">
                      <span role="status" className="history-hit-pos">
                        {hitIndex + 1} / {matchIds.length}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={hitIndex <= 0}
                        onClick={() => goToHit(-1)}
                        aria-label={t('上一条匹配消息')}
                        title={t('上一条匹配消息')}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={hitIndex >= matchIds.length - 1}
                        onClick={() => goToHit(1)}
                        aria-label={t('下一条匹配消息')}
                        title={t('下一条匹配消息')}
                      >
                        ↓
                      </button>
                    </div>
                  )}
                </div>

                <div
                  className="history-preview"
                  ref={previewRef}
                  tabIndex={0}
                  aria-label={t('只读消息正文')}
                >
                  {previewLoading && (
                    <div className="history-empty">{t('正在读取消息…')}</div>
                  )}
                  {!previewLoading && previewError && (
                    <div className="history-empty">
                      <div className="history-error" role="alert">{previewError}</div>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() =>
                          void loadPreview(
                            selectedId,
                            appliedQuery ? matchIds[hitIndex] ?? null : null
                          )
                        }
                      >
                        {t('重试')}
                      </button>
                    </div>
                  )}
                  {!previewLoading && !previewError && previewMessages.length === 0 && (
                    <div className="history-empty">{t('这是一段新对话，尚无消息。')}</div>
                  )}
                  {!previewLoading && hasMoreBefore && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={previewLoadingMore}
                        onClick={() => void loadPreviewMore('before')}
                      >
                        {previewLoadingMore ? t('加载中…') : t('加载更早的消息')}
                      </button>
                    </div>
                  )}
                  {previewMessages.map((message) => {
                    const isMatch = hitsAvailable && matchIds[hitIndex] === message.id
                    return (
                      <article
                        key={message.id}
                        data-msg-id={message.id}
                        className={`history-msg role-${message.role} ${isMatch ? 'is-match' : ''}`}
                      >
                        <header className="history-msg-head">
                          <span className="history-msg-role">
                            {t(roleLabel(message.role))}
                          </span>
                          <time dateTime={message.createdAt}>
                            {formatFullDateTime(message.createdAt)}
                          </time>
                          <button
                            type="button"
                            className="btn-ghost btn-xs history-copy"
                            onClick={() => void copyMessage(message)}
                            title={t('复制消息内容')}
                          >
                            {copiedId === message.id ? t('已复制') : t('复制')}
                          </button>
                        </header>
                        {message.role === 'tool' ? (
                          <pre className="history-tool-text mono">{message.content}</pre>
                        ) : (
                          <div className="history-msg-body">
                            <MarkdownView
                              text={message.content}
                              highlight={appliedQuery || undefined}
                            />
                          </div>
                        )}
                      </article>
                    )
                  })}
                  {!previewLoading && hasMoreAfter && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={previewLoadingMore}
                        onClick={() => void loadPreviewMore('after')}
                      >
                        {previewLoadingMore ? t('加载中…') : t('加载后续消息')}
                      </button>
                    </div>
                  )}
                </div>

                <footer className="history-foot">
                  <span className="history-note" role="status">{note}</span>
                  <button
                    type="button"
                    className="btn-primary btn-xs history-continue"
                    disabled={continueDisabled}
                    title={continueTitle}
                    onClick={handlePrimaryAction}
                  >
                    {continueLabel}
                  </button>
                </footer>
              </>
            )}
          </section>

          <aside
            className="history-rail task-rail"
            hidden={tab !== 'tasks'}
            aria-label={t('任务记录列表')}
          >
            <div className="history-search">
              <span className="history-search-icon" aria-hidden="true">⌕</span>
              <input
                ref={taskSearchRef}
                value={taskQuery}
                onChange={(e) => setTaskQuery(e.target.value)}
                onCompositionStart={() => setTaskComposing(true)}
                onCompositionEnd={(e) => {
                  setTaskComposing(false)
                  setTaskQuery(e.currentTarget.value)
                }}
                onKeyDown={handleTaskSearchKeyDown}
                placeholder={t('搜索原提问')}
                aria-label={t('搜索任务记录的原提问')}
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
              />
              {taskQuery && (
                <button
                  type="button"
                  className="icon-btn history-search-clear"
                  onClick={() => {
                    setTaskQuery('')
                    requestAnimationFrame(() => taskSearchRef.current?.focus())
                  }}
                  aria-label={t('清除搜索')}
                  title={t('清除搜索')}
                >
                  ×
                </button>
              )}
            </div>
            <div className="task-filters">
              <select
                value={taskRunStatus}
                onChange={(e) => setTaskRunStatus(e.target.value as AiTaskRunStatusFilter)}
                aria-label={t('按运行结局筛选')}
                title={t('按运行结局筛选')}
              >
                {TASK_RUN_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.label)}
                  </option>
                ))}
              </select>
              <select
                value={taskVerification}
                onChange={(e) => setTaskVerification(e.target.value as AiTaskVerificationFilter)}
                aria-label={t('按验收状态筛选')}
                title={t('按验收状态筛选')}
              >
                {TASK_VERIFICATION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.label)}
                  </option>
                ))}
              </select>
            </div>
            <div className="history-total" role="status">
              {taskLoading
                ? t('读取中…')
                : taskAppliedQuery || taskRunStatus !== 'all' || taskVerification !== 'all'
                  ? t('找到 {count} 条任务记录', { count: taskTotal })
                  : t('共 {count} 条任务记录', { count: taskTotal })}
            </div>
            {!saveHistoryEnabled && (
              <div className="history-note task-off-note">
                {t('已关闭历史保存，旧记录仅供查看。')}
              </div>
            )}
            {attentionProgress && attentionProgress.phase !== 'finished' && (
              <div className="history-note task-off-note" role="status">
                {t('当前任务仍在运行，结束后才会出现在任务记录中。')}
              </div>
            )}
            <div className="history-list" ref={taskListRef}>
              {taskLoading && (
                <div className="history-empty">{t('正在读取本机任务记录…')}</div>
              )}
              {!taskLoading && taskError && (
                <div className="history-empty">
                  <div className="history-error" role="alert">
                    {taskError}
                  </div>
                  <button type="button" className="btn-ghost btn-xs" onClick={retryTasks}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!taskLoading && !taskError && taskEntries.length === 0 && (
                <div className="history-empty">
                  <div>
                    {taskAppliedQuery || taskRunStatus !== 'all' || taskVerification !== 'all'
                      ? t('没有匹配的任务记录，试试调整搜索或筛选。')
                      : t('该主机还没有可回看的任务记录。')}
                  </div>
                  {(taskAppliedQuery ||
                    taskRunStatus !== 'all' ||
                    taskVerification !== 'all') && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => {
                        setTaskQuery('')
                        setTaskRunStatus('all')
                        setTaskVerification('all')
                      }}
                    >
                      {t('清除搜索与筛选')}
                    </button>
                  )}
                </div>
              )}
              {!taskLoading &&
                !taskError &&
                taskEntries.map((entry) => {
                  const isSelected = entry.runId === taskSelectedRunId
                  const snippet = entry.questionSnippet || t('（原提问已删除）')
                  return (
                    <button
                      key={entry.runId}
                      type="button"
                      className="history-entry task-entry"
                      data-run-id={entry.runId}
                      aria-current={isSelected}
                      onClick={() => chooseTask(entry, true)}
                      title={snippet}
                    >
                      <span className="history-entry-head">
                        <strong className="history-entry-title">
                          <Highlighted text={snippet} query={taskAppliedQuery} />
                        </strong>
                        <time dateTime={entry.startedAt}>
                          {formatListTime(entry.startedAt)}
                        </time>
                      </span>
                      <span className="history-entry-meta task-entry-meta">
                        <span className="agent-tag">
                          {t(storedOutcomeKey(entry.status, entry.stopReason))}
                        </span>
                        <span
                          className={`agent-tag verify-tag-${entry.verificationStatus ?? 'unrecorded'}`}
                        >
                          {entry.verificationStatus &&
                          (entry.verificationStatus === 'passed' ||
                            entry.verificationStatus === 'failed' ||
                            entry.verificationStatus === 'unverified') &&
                          typeof entry.verificationPassed === 'number' &&
                          typeof entry.verificationTotal === 'number'
                            ? `${t(storedVerificationKey(entry.verificationStatus))} · ${entry.verificationPassed}/${entry.verificationTotal}`
                            : t(storedVerificationKey(entry.verificationStatus))}
                        </span>
                        {entry.recordIncomplete && (
                          <span className="agent-tag">{t('记录不完整')}</span>
                        )}
                      </span>
                    </button>
                  )
                })}
              {!taskLoading && !taskError && taskNextCursor && (
                <div className="history-more-row">
                  {taskMoreError && (
                    <div className="history-error" role="alert">
                      {taskMoreError}
                    </div>
                  )}
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={taskLoadingMore}
                    onClick={() => void loadMoreTasks()}
                  >
                    {taskLoadingMore
                      ? t('加载中…')
                      : taskMoreError
                        ? t('重试加载更多')
                        : t('加载更多任务记录')}
                  </button>
                </div>
              )}
              <div className="task-legacy-note">
                {t('仅列出已结束且关联有效的任务；旧版对话可在“对话”页查看。')}
              </div>
            </div>
          </aside>

          <section
            className="history-detail task-detail"
            hidden={tab !== 'tasks'}
            aria-label={t('任务记录详情')}
          >
            {taskPreviewMode && taskDetail ? (
              <div className="task-preview-layer">
                <div className="history-detail-head">
                  <button
                    type="button"
                    className="icon-btn history-back"
                    onClick={backTaskPreview}
                    aria-label={t('返回任务详情')}
                    title={t('返回任务详情 (Esc)')}
                  >
                    ←
                  </button>
                  <div className="history-detail-title-wrap">
                    <h2 className="history-detail-title" tabIndex={-1}>
                      {t('原提问位置')}
                    </h2>
                    <div className="history-detail-meta">
                      {formatFullDateTime(taskDetail.startedAt)} · {t('只读预览，不执行任何操作')}
                    </div>
                  </div>
                </div>
                <div
                  className="history-preview"
                  ref={taskPreviewRef}
                  tabIndex={0}
                  aria-label={t('只读消息正文')}
                >
                  {taskPreviewLoading && (
                    <div className="history-empty">{t('正在读取消息…')}</div>
                  )}
                  {!taskPreviewLoading && taskPreviewError && (
                    <div className="history-empty">
                      <div className="history-error" role="alert">
                        {taskPreviewError}
                      </div>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void openTaskPreview()}
                      >
                        {t('重试')}
                      </button>
                    </div>
                  )}
                  {!taskPreviewLoading && !taskPreviewError && taskPreviewHasMoreBefore && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={taskPreviewMoreLoading}
                        onClick={() => void loadTaskPreviewMore('before')}
                      >
                        {taskPreviewMoreLoading ? t('加载中…') : t('加载更早的消息')}
                      </button>
                    </div>
                  )}
                  {!taskPreviewLoading &&
                    !taskPreviewError &&
                    taskPreviewMessages.map((message) => (
                      <article
                        key={message.id}
                        data-task-msg-id={message.id}
                        className={`history-msg role-${message.role} ${message.id === taskDetail.userMessageId ? 'is-match' : ''}`}
                      >
                        <header className="history-msg-head">
                          <span className="history-msg-role">
                            {t(roleLabel(message.role))}
                          </span>
                          <time dateTime={message.createdAt}>
                            {formatFullDateTime(message.createdAt)}
                          </time>
                          {message.id === taskDetail.userMessageId && (
                            <span className="agent-tag">{t('本次提问')}</span>
                          )}
                        </header>
                        {message.role === 'tool' ? (
                          <pre className="history-tool-text mono">{message.content}</pre>
                        ) : (
                          <div className="history-msg-body">
                            <MarkdownView text={message.content} />
                          </div>
                        )}
                      </article>
                    ))}
                  {!taskPreviewLoading && !taskPreviewError && taskPreviewHasMoreAfter && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={taskPreviewMoreLoading}
                        onClick={() => void loadTaskPreviewMore('after')}
                      >
                        {taskPreviewMoreLoading ? t('加载中…') : t('加载后续消息')}
                      </button>
                    </div>
                  )}
                </div>
                <footer className="history-foot">
                  <span className="history-note" role="status">
                    {t('只读预览，关闭预览不会改变当前对话或草稿。')}
                  </span>
                  <button type="button" className="btn-ghost btn-xs" onClick={backTaskPreview}>
                    {t('返回任务详情')}
                  </button>
                </footer>
              </div>
            ) : (
              <>
                <div className="history-detail-head">
                  {narrow && (
                    <button
                      ref={taskBackRef}
                      type="button"
                      className="icon-btn history-back"
                      onClick={backTaskToList}
                      aria-label={t('返回任务列表')}
                      title={t('返回任务列表')}
                    >
                      ←
                    </button>
                  )}
                  <div className="history-detail-title-wrap">
                    <h2 ref={taskTitleRef} className="history-detail-title" tabIndex={-1}>
                      {taskDetail && taskDetail.questionAvailable && taskDetail.question
                        ? taskDetail.question
                        : t('任务记录')}
                    </h2>
                    {taskDetail && (
                      <div className="history-detail-meta">
                        {formatFullDateTime(taskDetail.startedAt)} ·{' '}
                        {t(storedOutcomeKey(taskDetail.status, taskDetail.stopReason))} ·{' '}
                        {t('验收：{status}', {
                          status: t(storedVerificationKey(taskDetail.verificationStatus))
                        })}
                      </div>
                    )}
                  </div>
                </div>
                <div className="history-task-body" tabIndex={0}>
                  {taskDetailLoading && (
                    <div className="history-empty">{t('正在读取任务详情…')}</div>
                  )}
                  {!taskDetailLoading && taskDetailError && (
                    <div className="history-empty">
                      <div className="history-error" role="alert">
                        {taskDetailError}
                      </div>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void retryTaskDetail()}
                      >
                        {t('重试')}
                      </button>
                    </div>
                  )}
                  {!taskDetailLoading && !taskDetailError && !taskDetail && (
                    <div className="history-empty">
                      {taskLoading
                        ? t('正在读取任务记录…')
                        : taskEntries.length > 0
                          ? t('选择左侧任务记录查看只读详情。')
                          : t('没有可查看的任务记录。')}
                    </div>
                  )}
                  {taskDetail &&
                    (() => {
                      const d = taskDetail
                      const summary = d.summary
                      const vSummary = summary?.verification
                      const checks = vSummary?.checks ?? []
                      const events = summary?.events ?? []
                      const concerns: string[] = []
                      if (d.status === 'interrupted') {
                        concerns.push(t('运行被应用中断，记录可能不完整'))
                      }
                      if (d.summaryCorrupt) {
                        concerns.push(t('任务摘要损坏，仅显示已保存的基础信息'))
                      }
                      if (d.recordIncomplete || summary?.incomplete) {
                        concerns.push(t('记录不完整，部分过程未能保存'))
                      }
                      if (!d.questionAvailable) {
                        concerns.push(t('原提问已删除或无法定位原消息'))
                      }
                      if (d.verificationStatus === 'failed') {
                        concerns.push(t('有验收项未通过，请查看下方明细'))
                      }
                      if (d.verificationStatus === 'unverified') {
                        concerns.push(t('验收存在未能判定的检查项'))
                      }
                      if (events.some((e) => e.kind === 'tool' && e.resultUnknown)) {
                        concerns.push(t('存在结果未知的工具调用，请核对现场'))
                      }
                      const unrecorded = d.verificationStatus === undefined
                      return (
                        <div className="task-detail-body">
                          <div className="task-section task-outcome">
                            <div className="task-outcome-head">
                              <strong data-testid="task-outcome">
                                {t('运行结局：{outcome}', {
                                  outcome: t(storedOutcomeKey(d.status, d.stopReason))
                                })}
                              </strong>
                              <span className="agent-tag" data-testid="task-verification">
                                {t('验收：{status}', {
                                  status: t(storedVerificationKey(d.verificationStatus))
                                })}
                              </span>
                              {!unrecorded &&
                                d.verificationStatus !== 'not_configured' &&
                                vSummary && (
                                  <span className="agent-tag">
                                    {t('{passed}/{total} 通过', {
                                      passed: vSummary.passed,
                                      total: vSummary.total
                                    })}
                                  </span>
                                )}
                            </div>
                            <div className="task-meta">
                              <span>
                                {t('开始：{time}', { time: formatFullDateTime(d.startedAt) })}
                              </span>
                              <span>
                                {d.endedAt
                                  ? t('结束：{time}', { time: formatFullDateTime(d.endedAt) })
                                  : t('结束时刻未知')}
                              </span>
                              <span>
                                {t('时长：{time}', {
                                  time:
                                    summary?.durationMs !== undefined
                                      ? formatDurationMs(summary.durationMs)
                                      : t('未记录')
                                })}
                              </span>
                              <span>
                                {t('轮次：{rounds}/{limit}', {
                                  rounds: summary?.rounds ?? '-',
                                  limit: summary?.roundLimit ?? 12
                                })}
                              </span>
                              <span>
                                {t('工具调用 {count} 次', { count: summary?.toolCount ?? 0 })}
                              </span>
                              <span>
                                {t('状态变更 {count} 次', { count: summary?.changeCount ?? 0 })}
                              </span>
                              {summary?.omittedMessages ? (
                                <span>
                                  {t('本轮省略了 {count} 条较早消息', {
                                    count: summary.omittedMessages
                                  })}
                                </span>
                              ) : null}
                            </div>
                            {summary?.sourceCounts && summary.sourceCounts.length > 0 && (
                              <div className="task-sources">
                                <span className="task-subtitle">
                                  {t('材料来源（仅类别与数量）：')}
                                </span>
                                {summary.sourceCounts.map((s) => (
                                  <span key={s.kind} className="agent-tag">
                                    {t(AI_ATTACHMENT_KIND_LABELS[s.kind])} × {s.count}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          {concerns.length > 0 && (
                            <div className="task-section task-concerns">
                              <div className="task-subtitle">{t('应关注的问题')}</div>
                              <ul>
                                {concerns.map((c, i) => (
                                  <li key={i}>{c}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          <div className="task-section task-verification-section">
                            <div className="task-subtitle">{t('当时验收')}</div>
                            {unrecorded && (
                              <div className="agent-task-note">
                                {t('验收未记录（旧记录或记录不完整，无法推断当时是否配置了验收）。')}
                              </div>
                            )}
                            {d.verificationStatus === 'not_configured' && (
                              <div className="agent-task-note">
                                {t('未配置验收；本次运行未确认任何检查项。')}
                              </div>
                            )}
                            {d.verificationStatus &&
                              d.verificationStatus !== 'not_configured' &&
                              checks.length === 0 && (
                                <div className="agent-task-note">
                                  {t('验收状态已记录，但缺少检查明细。')}
                                </div>
                              )}
                            {checks.length > 0 && (
                              <div className="agent-task-checks">
                                {checks.map((c) => (
                                  <div
                                    key={`${c.index}-${c.checkId}`}
                                    className={`agent-check-row check-${c.status}`}
                                  >
                                    <div className="agent-check-head">
                                      <span className="mono">
                                        {t('第 {index} 项', { index: c.index })} · {c.checkId}
                                      </span>
                                      <span className={`agent-tag verify-tag-${c.status}`}>
                                        {t(taskCheckStatusLabel(c.status))}
                                      </span>
                                      {c.exitCodeOnly && (
                                        <span className="agent-tag">{t('仅验证退出码')}</span>
                                      )}
                                      {c.stale && <span className="agent-tag">{t('已过期')}</span>}
                                      {c.truncated && (
                                        <span className="agent-tag">{t('输出已截断')}</span>
                                      )}
                                      {c.timedOut && <span className="agent-tag">{t('超时')}</span>}
                                      {c.cancelled && (
                                        <span className="agent-tag">{t('已取消')}</span>
                                      )}
                                    </div>
                                    <div className="agent-check-meta">
                                      {t('预期退出码：{expected} · 实际退出码：{actual}', {
                                        expected: c.expectedExitCode,
                                        actual: c.exitCode === null ? t('未知') : c.exitCode
                                      })}
                                    </div>
                                    {c.expectedOutputContains !== undefined && (
                                      <div className="agent-check-meta">
                                        {t('文字条件：{literal} · {result}', {
                                          literal: JSON.stringify(c.expectedOutputContains),
                                          result:
                                            c.outputMatched === true
                                              ? t('已满足')
                                              : c.outputMatched === false
                                                ? t('未满足')
                                                : t('未判定')
                                        })}
                                      </div>
                                    )}
                                    {c.reason && (
                                      <div className="agent-check-reason">{c.reason}</div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                            {vSummary && vSummary.evaluatedAt > 0 && (
                              <div className="agent-task-meta">
                                {t('结论时间：{time}', {
                                  time: formatFullDateTime(
                                    new Date(vSummary.evaluatedAt).toISOString()
                                  )
                                })}{' '}
                                · {t('以后重连不会重算当时结论。')}
                              </div>
                            )}
                          </div>

                          <div className="task-section task-timeline">
                            <div className="task-subtitle">{t('过程摘要（按时间）')}</div>
                            {events.length === 0 && (
                              <div className="agent-task-note">
                                {t('没有可显示的过程摘要。')}
                              </div>
                            )}
                            {summary?.omittedEvents ? (
                              <div className="agent-task-note">
                                {t('已省略较早的 {count} 条过程记录。', {
                                  count: summary.omittedEvents
                                })}
                              </div>
                            ) : null}
                            {events.map((ev) => (
                              <TaskEventRow key={ev.seq} event={ev} />
                            ))}
                          </div>

                          <div className="task-section task-locate">
                            <div className="task-subtitle">{t('原提问')}</div>
                            <div className="task-question">
                              {d.questionAvailable
                                ? d.question || t('（提问内容不可用）')
                                : t('（原提问已删除，无法定位）')}
                            </div>
                            <div className="task-actions">
                              <button
                                type="button"
                                className="btn-primary btn-xs"
                                disabled={!d.questionAvailable}
                                title={
                                  d.questionAvailable
                                    ? t('用只读预览打开原提问所在位置')
                                    : t('原消息已删除或关联失败，禁止按提示词或时间猜测')
                                }
                                onClick={() => void openTaskPreview()}
                              >
                                {t('定位原提问')}
                              </button>
                              <span className="history-note">
                                {d.questionAvailable
                                  ? t('只读预览；继续处理需从原对话另行发送。')
                                  : t('原消息不可用，仅保留任务记录。')}
                              </span>
                            </div>
                          </div>

                          <div className="agent-task-note task-disclaimer">
                            {t('历史记录只代表当时的运行与验收结论，不代表当前主机健康状态；此页只读，不能执行或批准任何操作。')}
                          </div>
                        </div>
                      )
                    })()}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body
  )
}

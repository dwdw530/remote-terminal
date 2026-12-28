import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  AiApiProtocol,
  AiAuditEntry,
  AiConversationSummary,
  AiHistoryMessage,
  AiProviderInput,
  AiProviderRecord,
  AiProxyMode,
  AiRunEvent,
  AiRunSnapshot,
  AiToolCallInfo,
  ConnectionState,
  SessionRecord
} from '@shared/types'
import { MarkdownView } from './MarkdownView'
import { AgentHistoryModal } from './AgentHistoryModal'
import { t, useLanguage } from '../i18n'
import { useSshTarget } from '../workspace/useSshTarget'
import {
  conversationDisplayTitle,
  DraftStore,
  formatClockTime
} from '../workspace/agentHistory'

interface AgentPanelProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  activeTerminalId?: string | null
  saveHistoryEnabled?: boolean
  draftPrompt?: { id: number; sessionId: string; text: string } | null
  onFillTerminal?: (code: string) => void
  onOpenSftpPath?: (sessionId: string, path: string) => void
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
}

interface ProviderForm {
  id?: string
  name: string
  apiProtocol: AiApiProtocol
  baseUrl: string
  model: string
  apiKey: string
  supportsTools: boolean
  stream: boolean
  contextLimit: number
  proxyMode: AiProxyMode
  proxyUrl: string
  customHeadersText: string
}

const emptyProviderForm: ProviderForm = {
  name: '',
  apiProtocol: 'openai-completions',
  baseUrl: '',
  model: '',
  apiKey: '',
  supportsTools: true,
  stream: true,
  contextLimit: 128000,
  proxyMode: 'system',
  proxyUrl: '',
  customHeadersText: ''
}

const riskLabel: Record<string, string> = { low: '低', medium: '中', high: '高' }

const callStatusLabel: Record<AiToolCallInfo['status'], string> = {
  pending: '等待中',
  awaiting_approval: '待审批',
  running: '执行中',
  completed: '完成',
  failed: '失败',
  rejected: '已拒绝',
  cancelled: '已取消'
}

const planStatusLabel: Record<string, string> = {
  pending: '待处理',
  in_progress: '进行中',
  done: '已完成',
  blocked: '受阻'
}

const approvalLabel: Record<string, string> = {
  auto: '自动',
  approved: '已批准',
  rejected: '已拒绝操作',
  policy: '策略拒绝',
  'mcp-readonly': 'MCP 只读',
  'mcp-denied': 'MCP 已拒'
}

function formatWriteEncoding(encoding: 'utf8' | 'gbk'): string {
  return encoding === 'gbk' ? 'GBK' : 'UTF-8'
}

function formatWriteEol(eol: 'lf' | 'crlf'): string {
  return eol === 'crlf' ? 'CRLF' : 'LF'
}

function blockedWriteReasonText(reason?: string): string {
  switch (reason) {
    case 'sensitive':
      return t('原文件为敏感路径，未自动读取原文进行比较。请使用人工处理入口。')
    case 'too_large':
      return t('原文件过大，无法可靠比较。请使用人工处理入口。')
    case 'binary':
      return t('原文件可能是二进制内容，无法可靠比较。请使用人工处理入口。')
    case 'symlink':
      return t('目标是符号链接，无法可靠比较。请使用人工处理入口。')
    case 'not_file':
      return t('目标不是普通文件，无法可靠比较。请使用人工处理入口。')
    case 'too_complex':
      return t('差异过大，无法可靠展示完整变化。请使用人工处理入口。')
    case 'create_only_exists':
      return t('目标文件已存在（仅新建）。')
    case 'invalid_encoding':
      return t('无效的编码参数。')
    case 'invalid_args':
      return t('缺少文件内容。')
    default:
      return t('无法读取或可靠比较原文件，已阻止从预览直接覆盖。请使用人工处理入口。')
  }
}

const PROVIDER_STORAGE_KEY = 'rt:ai:lastProviderBySession'
const CONVERSATION_PAGE_SIZE = 30
const CHAT_PAGE_SIZE = 30
const BOTTOM_THRESHOLD_PX = 32

/** In-memory only drafts keyed by host + conversation ID; cleared on app restart. */
const draftStore = new DraftStore()

function readProviderMemory(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PROVIDER_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function getRememberedProvider(sessionId: string): string | null {
  if (!sessionId) return null
  const memory = readProviderMemory()
  return memory[sessionId] ?? null
}

function rememberProvider(sessionId: string, providerId: string): void {
  if (!sessionId || !providerId) return
  try {
    const memory = readProviderMemory()
    delete memory[sessionId]
    memory[sessionId] = providerId
    const keys = Object.keys(memory)
    if (keys.length > 100) {
      for (const key of keys.slice(0, keys.length - 100)) delete memory[key]
    }
    localStorage.setItem(PROVIDER_STORAGE_KEY, JSON.stringify(memory))
  } catch {
    // localStorage may be unavailable or full; provider memory is best-effort.
  }
}

const QUICK_DIAGNOSTIC_TEMPLATES: Array<{ label: string; prompt: string }> = [
  {
    label: '磁盘与内存体检',
    prompt: '请检查当前服务器的磁盘与内存使用情况，找出异常占用并给出建议。'
  },
  {
    label: '高负载进程排查',
    prompt: '请排查当前服务器的高负载进程，说明 CPU/内存占用最高的进程及原因。'
  },
  {
    label: '端口监听检查',
    prompt: '请检查当前服务器正在监听的端口及对应进程，确认是否有异常暴露。'
  },
  {
    label: '分析最近终端报错',
    prompt: '请分析当前终端最近输出的报错信息，定位原因并给出修复建议。'
  }
]

const protocolLabel: Record<AiApiProtocol, string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages'
}

const OUTPUT_PAGE_CHARS = 4000

function formatTime(ms: number): string {
  return formatClockTime(new Date(ms).toISOString())
}

function prettyArgs(raw: string): string {
  try {
    const o = JSON.parse(raw)
    if (o && typeof o.command === 'string') return o.command
    return JSON.stringify(o, null, 2)
  } catch {
    return raw
  }
}

function headersToText(headers: Record<string, string>): string {
  return Object.entries(headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
}

function parseHeadersText(text: string): {
  headers: Record<string, string>
  error: string | null
} {
  const headers: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const idx = line.indexOf(':')
    if (idx <= 0) {
      return { headers: {}, error: t('请求头格式无效，应为 Header-Name: value') }
    }
    const name = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (!name) {
      return { headers: {}, error: t('请求头格式无效，应为 Header-Name: value') }
    }
    headers[name] = value
  }
  return { headers, error: null }
}

function ToolOutput({ output }: { output: string }): React.JSX.Element {
  const [expanded, setExpanded] = useState(output.length < 600)
  const [pages, setPages] = useState(1)
  const visible = expanded ? output.slice(0, pages * OUTPUT_PAGE_CHARS) : output.slice(0, 600)
  const hasMore = output.length > visible.length
  return (
    <details
      className="agent-tool-output"
      open={expanded}
      onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>{t('输出（{count} 字符）', { count: output.length })}</summary>
      <pre className="mono">{visible}</pre>
      {hasMore && expanded && (
        <button
          type="button"
          className="btn-ghost btn-xs agent-output-more"
          onClick={() => setPages((p) => p + 1)}
        >
          {t('加载更多（剩余 {count} 字符）', { count: output.length - visible.length })}
        </button>
      )}
    </details>
  )
}

function PlanView({ steps }: { steps: AiRunSnapshot['steps'] }): React.JSX.Element {
  const done = steps.filter((s) => s.status === 'done').length
  const [collapsed, setCollapsed] = useState(false)
  return (
    <div className="agent-plan">
      <div className="agent-plan-head">
        <button type="button" className="queue-toggle" onClick={() => setCollapsed((v) => !v)}>
          {collapsed ? '▸' : '▾'} {t('执行计划')}
        </button>
        <span className="agent-plan-meta">
          {t('共 {total} 步 · 已完成 {done} 步', { total: steps.length, done })}
        </span>
      </div>
      {!collapsed &&
        steps.map((s) => (
          <div key={s.id} className={`agent-plan-step plan-${s.status}`}>
            <span className="agent-plan-dot" />
            <span className="agent-plan-title">{s.title}</span>
            <span className="agent-tag">{t(planStatusLabel[s.status] ?? s.status)}</span>
          </div>
        ))}
    </div>
  )
}

function ReasoningBlock({
  text,
  streaming
}: {
  text: string
  streaming: boolean
}): React.JSX.Element {
  return (
    <details className="agent-reasoning">
      <summary>
        {streaming
          ? t('思考中…（{count} 字符）', { count: text.length })
          : t('思考过程（{count} 字符）', { count: text.length })}
      </summary>
      <pre className="mono agent-reasoning-body">{text}</pre>
    </details>
  )
}

/** One turn of live feedback that may not be persisted (failed/stopped/streaming). */
interface LiveTurn {
  runId: string
  sessionId: string
  conversationId?: string
  userMessageId?: number | null
  prompt: string
  startedAt: number
  status: AiRunSnapshot['status']
  error?: string
  calls: AiToolCallInfo[]
  steps: AiRunSnapshot['steps']
  messages: Array<{ text: string; reasoning?: string; messageId?: number | null }>
  pendingApproval: AiRunSnapshot['pendingApproval']
  pendingQuestion: AiRunSnapshot['pendingQuestion']
}

interface ChatMessageRow {
  key: string
  id?: number
  role: AiHistoryMessage['role']
  content: string
  reasoning?: string | null
  createdAt: string
  live?: boolean
  failed?: boolean
  error?: string
}

function historyToRow(m: AiHistoryMessage): ChatMessageRow {
  return {
    key: `m-${m.id}`,
    id: m.id,
    role: m.role,
    content: m.content,
    reasoning: m.reasoning,
    createdAt: m.createdAt
  }
}

export function AgentPanel({
  sessions,
  states,
  preferredSessionId,
  activeTerminalId,
  saveHistoryEnabled = true,
  draftPrompt,
  onFillTerminal,
  onOpenSftpPath,
  onClose,
  onNotice
}: AgentPanelProps): React.JSX.Element {
  useLanguage()

  const [providers, setProviders] = useState<AiProviderRecord[]>([])
  const [providerId, setProviderId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [analyzeOnly, setAnalyzeOnly] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showMore, setShowMore] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [form, setForm] = useState<ProviderForm>(emptyProviderForm)
  const [formError, setFormError] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState('')
  const injectedPromptRef = useRef<{ sessionId: string; text: string } | null>(null)

  const [run, setRun] = useState<AiRunSnapshot | null>(null)
  const [runMessages, setRunMessages] = useState<
    Array<{ text: string; reasoning?: string; messageId?: number | null }>
  >([])
  const [streamText, setStreamText] = useState('')
  const [reasoningText, setReasoningText] = useState('')
  const [audit, setAudit] = useState<AiAuditEntry[]>([])
  const [history, setHistory] = useState<AiHistoryMessage[]>([])
  const [historyHasMoreBefore, setHistoryHasMoreBefore] = useState(false)
  const [historyHasMoreAfter, setHistoryHasMoreAfter] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [conversations, setConversations] = useState<AiConversationSummary[]>([])
  const [conversationId, setConversationId] = useState('')
  const [liveTurn, setLiveTurn] = useState<LiveTurn | null>(null)
  const [ephemeralTurns, setEphemeralTurns] = useState<LiveTurn[]>([])
  const [questionAnswer, setQuestionAnswer] = useState('')
  const [starting, setStarting] = useState(false)
  const [showJump, setShowJump] = useState(false)
  const [hasNewMessage, setHasNewMessage] = useState(false)
  const [historyAttention, setHistoryAttention] = useState<{
    kind: 'approval' | 'question'
    text: string
  } | null>(null)

  const running = run?.status === 'running'
  const busy = starting || running
  const { sshSessions, targetId: sessionId, setTarget: setSessionId } = useSshTarget(
    sessions, preferredSessionId, busy
  )
  const [view, setView] = useState<'chat' | 'audit'>('chat')
  const [sensitiveConfirm, setSensitiveConfirm] = useState(false)

  const mountedRef = useRef(true)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const historyButtonRef = useRef<HTMLButtonElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const runIdRef = useRef<string | null>(null)
  const sessionIdRef = useRef('')
  sessionIdRef.current = sessionId
  const conversationIdRef = useRef('')
  conversationIdRef.current = conversationId
  const conversationsRef = useRef<AiConversationSummary[]>([])
  conversationsRef.current = conversations
  const historyRef = useRef<AiHistoryMessage[]>([])
  historyRef.current = history
  const runRef = useRef<AiRunSnapshot | null>(null)
  runRef.current = run
  const liveTurnRef = useRef<LiveTurn | null>(null)
  liveTurnRef.current = liveTurn
  const streamTextRef = useRef('')
  streamTextRef.current = streamText
  const reasoningTextRef = useRef('')
  reasoningTextRef.current = reasoningText
  const promptRef = useRef('')
  promptRef.current = prompt
  const conversationLoadSeqRef = useRef(0)
  const historyLoadSeqRef = useRef(0)
  const pendingScrollRef = useRef<{ kind: 'bottom' | 'id'; id?: number } | null>(null)
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null)
  const stickToBottomRef = useRef(true)
  const userScrolledUpRef = useRef(false)
  const composingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const notify = useCallback(
    (text: string, tone: 'info' | 'error' = 'info') => onNotice?.(text, tone),
    [onNotice]
  )

  const saveCurrentDraft = useCallback((sid: string, convId: string, text: string): void => {
    if (!sid || !convId) return
    draftStore.set(sid, convId, text)
  }, [])

  const refreshProviders = useCallback(async () => {
    const res = await window.remoteApi.ai.listProviders()
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    if (!mountedRef.current) return
    setProviders(res.data)
    setProviderId((cur) => {
      if (cur && res.data.some((p) => p.id === cur)) return cur
      const remembered = getRememberedProvider(sessionIdRef.current)
      if (remembered && res.data.some((p) => p.id === remembered)) return remembered
      return res.data[0]?.id || ''
    })
  }, [notify])

  const refreshAudit = useCallback(async () => {
    const res = await window.remoteApi.ai.auditList(100)
    if (res.ok && mountedRef.current) setAudit(res.data)
  }, [])

  const refreshConversations = useCallback(
    async (sid: string, preferredId?: string) => {
      const seq = ++conversationLoadSeqRef.current
      if (!sid) {
        setConversations([])
        conversationsRef.current = []
        setConversationId('')
        return
      }
      const res = await window.remoteApi.ai.listConversationsPage({
        sessionId: sid,
        cursor: null,
        limit: CONVERSATION_PAGE_SIZE
      })
      if (!mountedRef.current || sessionIdRef.current !== sid || seq !== conversationLoadSeqRef.current) return
      if (!res.ok) {
        notify(res.error, 'error')
        return
      }
      const list = res.data.conversations
      setConversations((prev) => {
        const selected = prev.find((c) => c.id === conversationIdRef.current)
        const next =
          selected && !list.some((c) => c.id === selected.id) ? [selected, ...list] : list
        conversationsRef.current = next
        return next
      })
      setConversationId((cur) => {
        if (preferredId && list.some((c) => c.id === preferredId)) return preferredId
        // Keep a selected conversation that is merely older than this first page;
        // never silently fall back to another conversation.
        if (cur) return cur
        return list[0]?.id ?? ''
      })
    },
    [notify]
  )

  const loadLatestHistory = useCallback(async (sid: string, convId: string): Promise<void> => {
    const seq = ++historyLoadSeqRef.current
    if (!sid) {
      setHistory([])
      setHistoryHasMoreBefore(false)
      setHistoryHasMoreAfter(false)
      setHistoryError('')
      return
    }
    setHistoryLoading(true)
    setHistoryLoadingMore(false)
    setHistoryError('')
    if (!convId) {
      setHistory([])
      setHistoryHasMoreBefore(false)
      setHistoryHasMoreAfter(false)
      setHistoryLoading(false)
      return
    }
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: convId,
      limit: CHAT_PAGE_SIZE
    })
    if (
      seq !== historyLoadSeqRef.current ||
      sessionIdRef.current !== sid ||
      conversationIdRef.current !== convId ||
      !mountedRef.current
    ) {
      return
    }
    setHistoryLoading(false)
    if (!res.ok) {
      setHistory([])
      setHistoryHasMoreBefore(false)
      setHistoryHasMoreAfter(false)
      setHistoryError(res.error)
      return
    }
    if (!res.data.exists && convId) {
      setHistory([])
      setHistoryHasMoreBefore(false)
      setHistoryHasMoreAfter(false)
      setHistoryError(t('该对话已不存在或不属于当前主机'))
      return
    }
    setHistory(res.data.messages)
    setHistoryHasMoreBefore(res.data.hasMoreBefore)
    setHistoryHasMoreAfter(res.data.hasMoreAfter)
  }, [])

  const upsertHistoryMessages = useCallback((incoming: AiHistoryMessage[]): void => {
    if (incoming.length === 0) return
    setHistory((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of incoming) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
  }, [])

  const scrollToBottom = useCallback((): void => {
    const box = transcriptRef.current
    if (!box) return
    box.scrollTop = box.scrollHeight
    stickToBottomRef.current = true
    userScrolledUpRef.current = false
    setShowJump(false)
    setHasNewMessage(false)
  }, [])

  // Keep the latest turn in view after the user explicitly sends a prompt,
  // but never yank a reader who scrolled up or selected text.
  useEffect(() => {
    if (!stickToBottomRef.current) return
    const box = transcriptRef.current
    if (!box) return
    box.scrollTop = box.scrollHeight
  }, [history.length, liveTurn?.messages.length])

  const handleTranscriptScroll = useCallback((): void => {
    const box = transcriptRef.current
    if (!box) return
    const near = box.scrollHeight - box.clientHeight - box.scrollTop <= BOTTOM_THRESHOLD_PX
    stickToBottomRef.current = near
    if (near) {
      userScrolledUpRef.current = false
      setShowJump(false)
      setHasNewMessage(false)
    } else {
      userScrolledUpRef.current = true
      setShowJump(true)
    }
  }, [])

  const handleTranscriptSelect = useCallback((): void => {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) {
      stickToBottomRef.current = false
      userScrolledUpRef.current = true
      setShowJump(true)
    }
  }, [])

  // Apply pending scroll intents after messages render.
  useLayoutEffect(() => {
    const box = transcriptRef.current
    if (!box) return
    const anchor = prependAnchorRef.current
    if (anchor) {
      prependAnchorRef.current = null
      box.scrollTop = box.scrollHeight - anchor.height + anchor.top
      return
    }
    const intent = pendingScrollRef.current
    if (!intent) {
      // Follow live output only while the reader is already at the bottom.
      if (stickToBottomRef.current) box.scrollTop = box.scrollHeight
      return
    }
    pendingScrollRef.current = null
    if (intent.kind === 'bottom') {
      box.scrollTop = box.scrollHeight
      return
    }
    if (intent.id !== undefined) {
      const target = box.querySelector(`[data-msg-id="${intent.id}"]`) as HTMLElement | null
      if (target) {
        box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 12
      }
    }
  }, [history, liveTurn, run, streamText, runMessages])

  // Provider setup
  useEffect(() => {
    void refreshProviders()
    void refreshAudit()
  }, [refreshProviders, refreshAudit])

  // Run event stream (single subscription; callbacks use refs to stay fresh).
  useEffect(() => {
    const off = window.remoteApi.ai.onRunEvent((event: AiRunEvent) => {
      if (!mountedRef.current) return
      const activeId = runIdRef.current
      if (!activeId && event.type === 'run_started') {
        runIdRef.current = event.runId
      }
      if (activeId && 'runId' in event && event.runId !== activeId) return

      const currentLive = liveTurnRef.current
      const patchLive = (patch: Partial<LiveTurn>): void => {
        setLiveTurn((prev) => {
          if (!prev) return prev
          return { ...prev, ...patch }
        })
      }
      // Keep finished non-completed turns visible alongside persisted history.
      const archiveCurrentLive = (): void => {
        const prev = liveTurnRef.current
        if (!prev || prev.status === 'running') return
        if (!prev.error && prev.messages.length === 0 && prev.calls.length === 0) return
        setEphemeralTurns((list) =>
          list.some((item) => item.runId === prev.runId) ? list : [...list.slice(-19), prev]
        )
      }
      const noteNewContent = (): void => {
        if (!stickToBottomRef.current) {
          setHasNewMessage(true)
          setShowJump(true)
        }
      }

      switch (event.type) {
        case 'run_started': {
          archiveCurrentLive()
          const snap = runRef.current
          setLiveTurn({
            runId: event.runId,
            sessionId: event.sessionId,
            conversationId: event.conversationId ?? snap?.conversationId,
            userMessageId: event.userMessageId ?? null,
            prompt: snap?.prompt ?? promptRef.current,
            startedAt: snap?.startedAt ?? Date.now(),
            status: 'running',
            calls: snap?.calls ?? [],
            steps: snap?.steps ?? [],
            messages: [],
            pendingApproval: null,
            pendingQuestion: null
          })
          setRunMessages([])
          setStreamText('')
          setReasoningText('')
          setSensitiveConfirm(false)
          // If the run switched to another conversation ID, reload that conversation
          // before messages arrive so persisted user messages dedupe by ID.
          const convId = event.conversationId
          if (convId && convId !== conversationIdRef.current) {
            conversationIdRef.current = convId
            setConversationId(convId)
          }
          if (convId) {
            void window.remoteApi.ai
              .getMessagePage({ sessionId: event.sessionId, conversationId: convId, limit: CHAT_PAGE_SIZE })
              .then((r) => {
                if (!mountedRef.current || !r.ok || !r.data.exists) return
                if (sessionIdRef.current !== event.sessionId || conversationIdRef.current !== convId) return
                upsertHistoryMessages(r.data.messages)
                setHistoryHasMoreBefore(r.data.hasMoreBefore)
                setHistoryHasMoreAfter(r.data.hasMoreAfter)
              })
          }
          void window.remoteApi.ai.getRun(event.runId).then((r) => {
            if (r.ok && r.data && mountedRef.current) setRun(r.data)
          })
          break
        }
        case 'assistant_delta':
          setStreamText((prev) => prev + event.text)
          noteNewContent()
          break
        case 'assistant_reasoning_delta':
          setReasoningText((prev) => prev + event.text)
          noteNewContent()
          break
        case 'assistant_message':
          if (event.text || event.reasoning) {
            setRunMessages((prev) => [
              ...prev,
              { text: event.text, reasoning: event.reasoning, messageId: event.messageId ?? null }
            ])
          }
          if (currentLive) {
            patchLive({
              messages: [
                ...currentLive.messages,
                { text: event.text, reasoning: event.reasoning, messageId: event.messageId ?? null }
              ]
            })
          }
          noteNewContent()
          setStreamText('')
          setReasoningText('')
          break
        case 'tool_call':
        case 'tool_update': {
          const applyCalls = (calls: AiToolCallInfo[]): AiToolCallInfo[] => {
            const next = calls.slice()
            const idx = next.findIndex((c) => c.toolCallId === event.call.toolCallId)
            if (idx === -1) next.push(event.call)
            else next[idx] = event.call
            return next
          }
          setRun((prev) => (prev ? { ...prev, calls: applyCalls(prev.calls) } : prev))
          setLiveTurn((prev) => (prev ? { ...prev, calls: applyCalls(prev.calls) } : prev))
          noteNewContent()
          break
        }
        case 'approval_request':
          setSensitiveConfirm(false)
          setRun((prev) => (prev ? { ...prev, pendingApproval: event.request } : prev))
          patchLive({ pendingApproval: event.request })
          setHistoryAttention({
            kind: 'approval',
            text: t('当前任务有新的审批等待处理。')
          })
          break
        case 'approval_resolved':
          setRun((prev) =>
            prev && prev.pendingApproval?.requestId === event.requestId
              ? { ...prev, pendingApproval: null }
              : prev
          )
          setLiveTurn((prev) =>
            prev && prev.pendingApproval?.requestId === event.requestId
              ? { ...prev, pendingApproval: null }
              : prev
          )
          setHistoryAttention((prev) => (prev?.kind === 'approval' ? null : prev))
          break
        case 'question_request':
          setQuestionAnswer('')
          setRun((prev) => (prev ? { ...prev, pendingQuestion: event.request } : prev))
          patchLive({ pendingQuestion: event.request })
          setHistoryAttention({
            kind: 'question',
            text: t('当前任务有新的追问等待回答。')
          })
          break
        case 'question_resolved':
          setRun((prev) =>
            prev && prev.pendingQuestion?.requestId === event.requestId
              ? { ...prev, pendingQuestion: null }
              : prev
          )
          setLiveTurn((prev) =>
            prev && prev.pendingQuestion?.requestId === event.requestId
              ? { ...prev, pendingQuestion: null }
              : prev
          )
          setHistoryAttention((prev) => (prev?.kind === 'question' ? null : prev))
          break
        case 'plan':
          setRun((prev) => (prev ? { ...prev, steps: event.steps } : prev))
          patchLive({ steps: event.steps })
          break
        case 'run_finished': {
          setRun((prev) =>
            prev
              ? {
                  ...prev,
                  status: event.status,
                  error: event.error,
                  pendingApproval: null,
                  pendingQuestion: null,
                  endedAt: Date.now()
                }
              : prev
          )
          setLiveTurn((prev) =>
            prev
              ? {
                  ...prev,
                  status: event.status,
                  error: event.error,
                  pendingApproval: null,
                  pendingQuestion: null
                }
              : prev
          )
          setHistoryAttention(null)
          // Preserve partial output from a stopped/failed stream as live feedback.
          if (event.status === 'cancelled' || event.status === 'failed') {
            const partial = streamTextRef.current
            const partialReasoning = reasoningTextRef.current
            if (partial || partialReasoning) {
              setLiveTurn((prev) =>
                prev
                  ? {
                      ...prev,
                      messages: [
                        ...prev.messages,
                        { text: partial, reasoning: partialReasoning || undefined, messageId: null }
                      ]
                    }
                  : prev
              )
            }
          }
          setStreamText('')
          setReasoningText('')
          runIdRef.current = null
          void refreshAudit()
          const sid = event.conversationId ? sessionIdRef.current : sessionIdRef.current
          const conv = event.conversationId ?? conversationIdRef.current
          if (sid) {
            void refreshConversations(sid, conv || undefined)
            if (conv) {
              const seq = ++historyLoadSeqRef.current
              void window.remoteApi.ai
                .getMessagePage({ sessionId: sid, conversationId: conv, limit: CHAT_PAGE_SIZE })
                .then((res) => {
                  if (
                    !mountedRef.current ||
                    seq !== historyLoadSeqRef.current ||
                    sessionIdRef.current !== sid ||
                    conversationIdRef.current !== conv
                  ) {
                    return
                  }
                  if (res.ok && res.data.exists) {
                    const fetched = res.data.messages
                    setHistory((prev) => {
                      const map = new Map<number, AiHistoryMessage>()
                      for (const m of prev) map.set(m.id, m)
                      for (const m of fetched) map.set(m.id, m)
                      return [...map.values()].sort((a, b) => a.id - b.id)
                    })
                    setHistoryHasMoreAfter(res.data.hasMoreAfter)
                    setHistoryHasMoreBefore((prev) => {
                      const oldestFetched = fetched[0]?.id
                      const oldestExisting = historyRef.current[0]?.id
                      if (
                        oldestFetched !== undefined &&
                        oldestExisting !== undefined &&
                        oldestExisting < oldestFetched
                      ) {
                        return prev
                      }
                      return res.data.hasMoreBefore
                    })
                    setHistoryError('')
                    // Drop live messages that were persisted by ID; keep unpersisted feedback.
                    const ids = new Set(fetched.map((m) => m.id))
                    setLiveTurn((prev) => {
                      if (!prev) return prev
                      const remaining = prev.messages.filter(
                        (m) => m.messageId == null || !ids.has(m.messageId)
                      )
                      if (remaining.length === prev.messages.length) return prev
                      return { ...prev, messages: remaining }
                    })
                  }
                })
            }
          }
          break
        }
        case 'run_error':
          setRun((prev) => (prev ? { ...prev, error: event.message } : prev))
          patchLive({ error: event.message })
          break
      }
    })
    return () => off()
  }, [refreshAudit, refreshConversations, upsertHistoryMessages])

  // Restore the last provider used for this session (remembered in localStorage).
  useEffect(() => {
    if (!sessionId || providers.length === 0) return
    const remembered = getRememberedProvider(sessionId)
    setProviderId((cur) => {
      if (remembered && providers.some((p) => p.id === remembered)) return remembered
      if (cur && providers.some((p) => p.id === cur)) return cur
      return providers[0]?.id || ''
    })
  }, [sessionId, providers])

  // Never display the previous host's transcript under a newly selected target.
  // Clear stale previews immediately and cancel in-flight reads; do not auto-pick
  // another host's conversation here (refreshConversations handles the new host).
  const prevSessionRef = useRef(sessionId)
  useLayoutEffect(() => {
    if (prevSessionRef.current === sessionId) return
    prevSessionRef.current = sessionId
    historyLoadSeqRef.current += 1
    conversationLoadSeqRef.current += 1
    setConversations([])
    conversationsRef.current = []
    setConversationId('')
    conversationIdRef.current = ''
    setHistory([])
    historyRef.current = []
    setHistoryHasMoreBefore(false)
    setHistoryHasMoreAfter(false)
    setHistoryError('')
    setRun(null)
    setLiveTurn(null)
    setStreamText('')
    setReasoningText('')
    setRunMessages([])
    setShowHistory(false)
    setHistoryAttention(null)
    setShowMore(false)
    setEphemeralTurns([])
    pendingScrollRef.current = { kind: 'bottom' }
  }, [sessionId])

  useEffect(() => {
    if (sessionId) void refreshConversations(sessionId)
  }, [sessionId, refreshConversations])

  // Load persisted conversation history when the session or selected conversation changes.
  // A live run owns the conversation while it runs (its start/finish handlers refresh history).
  const liveRunningRef = useRef(false)
  liveRunningRef.current = Boolean(run && run.status === 'running')
  useEffect(() => {
    if (!sessionId) {
      setHistory([])
      setHistoryHasMoreBefore(false)
      setHistoryHasMoreAfter(false)
      return
    }
    if (liveRunningRef.current) return
    void loadLatestHistory(sessionId, conversationId)
    if (!liveTurnRef.current || liveTurnRef.current.status !== 'running') {
      setLiveTurn(null)
      setRun(null)
    }
    pendingScrollRef.current = { kind: 'bottom' }
  }, [sessionId, conversationId, loadLatestHistory])

  // Restore the in-memory draft for the newly selected host/conversation.
  const draftKeyRef = useRef('')
  const draftSkipSaveRef = useRef(false)
  useEffect(() => {
    const nextKey = sessionId ? `${sessionId}::${conversationId}` : ''
    const prevKey = draftKeyRef.current
    const injected = injectedPromptRef.current
    const usingInjection = Boolean(injected && injected.sessionId === sessionId)
    if (prevKey && prevKey !== nextKey && !usingInjection) {
      const splitAt = prevKey.indexOf('::')
      draftStore.set(prevKey.slice(0, splitAt), prevKey.slice(splitAt + 2), promptRef.current)
      draftSkipSaveRef.current = true
    }
    draftKeyRef.current = nextKey
    if (usingInjection && injected) {
      injectedPromptRef.current = null
      draftSkipSaveRef.current = true
      setPrompt(injected.text)
      return
    }
    setPrompt(sessionId ? draftStore.get(sessionId, conversationId) : '')
  }, [sessionId, conversationId])

  // Track draft edits per host + conversation (skip the render that just loaded another key).
  useEffect(() => {
    if (!sessionId) return
    if (draftSkipSaveRef.current) {
      draftSkipSaveRef.current = false
      return
    }
    if (draftKeyRef.current !== `${sessionId}::${conversationId}`) return
    saveCurrentDraft(sessionId, conversationId, prompt)
  }, [prompt, sessionId, conversationId, saveCurrentDraft])

  // External draft injection (e.g. terminal "AI diagnose"): switch session, fill input, focus.
  useEffect(() => {
    if (!draftPrompt) return
    if (busy) {
      notify(t('请等当前 AI 任务结束后再发起诊断'), 'error')
      return
    }
    if (!sshSessions.some((s) => s.id === draftPrompt.sessionId)) {
      notify(t('目标会话已删除，已取消操作'), 'error')
      return
    }
    if (draftPrompt.sessionId === sessionIdRef.current) {
      setPrompt(draftPrompt.text)
    } else {
      // Preserve the current conversation draft before leaving for the new host.
      if (sessionIdRef.current) {
        draftStore.set(sessionIdRef.current, conversationIdRef.current, promptRef.current)
      }
      injectedPromptRef.current = { sessionId: draftPrompt.sessionId, text: draftPrompt.text }
      setSessionId(draftPrompt.sessionId)
    }
    setView('chat')
    const text = draftPrompt.text
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(text.length, text.length)
    })
    // Only re-run for a new draft; session list refreshes must not overwrite typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftPrompt?.id])

  // Close the "more" menu on outside click or Escape.
  useEffect(() => {
    if (!showMore) return
    const onDown = (e: MouseEvent): void => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setShowMore(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setShowMore(false)
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [showMore])

  function resetFinishedRunView(): void {
    if (running) return
    setRun(null)
    setRunMessages([])
    setStreamText('')
    setReasoningText('')
    runIdRef.current = null
  }

  async function sendPrompt(e?: React.FormEvent): Promise<void> {
    e?.preventDefault()
    if (starting || running) return
    if (!providerId) {
      notify(t('请先配置并选择 AI Provider'), 'error')
      setShowSettings(true)
      return
    }
    if (!sessionId) {
      notify(t('请先选择目标 SSH 会话'), 'error')
      return
    }
    if (!prompt.trim()) return
    const pendingText = prompt
    setStarting(true)
    // Remember whether the user was at the bottom so the new turn scrolls into view.
    stickToBottomRef.current = true
    // A selected conversation must exist on this host; never silently fall back
    // to another conversation if it was deleted or belongs to another host.
    const res = await window.remoteApi.ai.startRun({
      providerId,
      sessionId,
      conversationId: conversationId || undefined,
      prompt: pendingText,
      analyzeOnly,
      requireConversation: Boolean(conversationId) && saveHistoryEnabled,
      terminalId: sessionId === preferredSessionId ? activeTerminalId ?? undefined : undefined
    })
    setStarting(false)
    if (!mountedRef.current) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    setPrompt('')
    draftStore.clear(sessionId, conversationId)
    setStreamText('')
    setReasoningText('')
    setRunMessages([])
    if (res.data.conversationId) {
      conversationIdRef.current = res.data.conversationId
      setConversationId(res.data.conversationId)
      if (sessionIdRef.current) draftStore.clear(sessionIdRef.current, res.data.conversationId)
    }
    runIdRef.current = res.data.runId
    setRun(res.data)
    const previousLive = liveTurnRef.current
    if (
      previousLive &&
      previousLive.status !== 'running' &&
      previousLive.sessionId === sessionId &&
      (previousLive.error || previousLive.messages.length > 0 || previousLive.calls.length > 0)
    ) {
      setEphemeralTurns((list) =>
        list.some((item) => item.runId === previousLive.runId)
          ? list
          : [...list.slice(-19), previousLive]
      )
    }
    setLiveTurn({
      runId: res.data.runId,
      sessionId: res.data.sessionId,
      conversationId: res.data.conversationId,
      userMessageId: res.data.userMessageId ?? null,
      prompt: pendingText,
      startedAt: res.data.startedAt,
      status: 'running',
      calls: res.data.calls,
      steps: res.data.steps,
      messages: [],
      pendingApproval: null,
      pendingQuestion: null
    })
    setView('chat')
    pendingScrollRef.current = { kind: 'bottom' }
    stickToBottomRef.current = true
    // Refresh the list/title in the background; do not wipe the just-appended turn.
    void refreshConversations(sessionId, res.data.conversationId || conversationId || undefined)
    void window.remoteApi.ai
      .getMessagePage({
        sessionId,
        conversationId: res.data.conversationId || conversationId,
        limit: CHAT_PAGE_SIZE
      })
      .then((r) => {
        if (!mountedRef.current || !r.ok || !r.data.exists) return
        if (sessionIdRef.current !== sessionId) return
        if (
          res.data.conversationId &&
          conversationIdRef.current !== res.data.conversationId
        ) {
          return
        }
        upsertHistoryMessages(r.data.messages)
        setHistoryHasMoreBefore(r.data.hasMoreBefore)
        setHistoryHasMoreAfter(r.data.hasMoreAfter)
      })
  }

  function applyQuickTemplate(templatePrompt: string): void {
    setPrompt(templatePrompt)
    setView('chat')
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(templatePrompt.length, templatePrompt.length)
    })
  }

  async function stopRun(): Promise<void> {
    if (!run) return
    const res = await window.remoteApi.ai.cancelRun(run.runId)
    if (!res.ok) notify(res.error, 'error')
  }

  async function resolveApproval(decision: 'approved' | 'rejected'): Promise<void> {
    const req = run?.pendingApproval
    if (!req) return
    const res = await window.remoteApi.ai.resolveApproval({
      requestId: req.requestId,
      decision,
      argsHash: req.argsHash,
      sensitiveConfirmed: decision === 'approved' && req.sensitive ? sensitiveConfirm : undefined
    })
    if (!res.ok) notify(res.error, 'error')
  }

  async function submitQuestion(): Promise<void> {
    const req = run?.pendingQuestion
    if (!req) return
    const res = await window.remoteApi.ai.resolveQuestion({
      requestId: req.requestId,
      answer: questionAnswer
    })
    if (!res.ok) notify(res.error, 'error')
  }

  function startEditProvider(p: AiProviderRecord): void {
    setForm({
      id: p.id,
      name: p.name,
      apiProtocol: p.apiProtocol ?? 'openai-completions',
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey: '',
      supportsTools: p.supportsTools,
      stream: p.stream !== false,
      contextLimit: p.contextLimit,
      proxyMode: p.proxyMode ?? 'system',
      proxyUrl: p.proxyUrl ?? '',
      customHeadersText: headersToText(p.customHeaders ?? {})
    })
    setFormError('')
    setTestResult('')
  }

  async function saveProvider(): Promise<void> {
    if (!form.name.trim() || !form.baseUrl.trim() || !form.model.trim()) {
      setFormError(t('名称、Base URL 与模型均不能为空'))
      return
    }
    const parsedHeaders = parseHeadersText(form.customHeadersText)
    if (parsedHeaders.error) {
      setFormError(parsedHeaders.error)
      return
    }
    const input: AiProviderInput = {
      id: form.id,
      name: form.name.trim(),
      apiProtocol: form.apiProtocol,
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      apiKey: form.apiKey.trim() || null,
      supportsTools: form.supportsTools,
      stream: form.stream,
      contextLimit: form.contextLimit,
      customHeaders: parsedHeaders.headers,
      proxyMode: form.proxyMode,
      proxyUrl: form.proxyUrl.trim()
    }
    const res = await window.remoteApi.ai.saveProvider(input)
    if (!res.ok) {
      setFormError(res.error)
      return
    }
    setForm(emptyProviderForm)
    setFormError('')
    setTestResult('')
    notify(t('已保存 Provider：{name}', { name: res.data.name }))
    await refreshProviders()
  }

  async function deleteProvider(id: string): Promise<void> {
    if (!window.confirm(t('确认删除该 Provider？其 API Key 密文也会一并删除。'))) return
    const res = await window.remoteApi.ai.deleteProvider(id)
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    notify(t('已删除 Provider'))
    await refreshProviders()
  }

  async function testConnection(): Promise<void> {
    if (!form.baseUrl.trim() || !form.model.trim()) {
      setFormError(t('Base URL 与模型不能为空'))
      return
    }
    const parsedHeaders = parseHeadersText(form.customHeadersText)
    if (parsedHeaders.error) {
      setFormError(parsedHeaders.error)
      return
    }
    setTesting(true)
    setFormError('')
    setTestResult('')
    const res = await window.remoteApi.ai.testProvider({
      apiProtocol: form.apiProtocol,
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey.trim() || null,
      model: form.model.trim(),
      stream: form.stream,
      customHeaders: parsedHeaders.headers,
      proxyMode: form.proxyMode,
      proxyUrl: form.proxyUrl.trim(),
      providerId: form.id
    })
    setTesting(false)
    if (!res.ok) {
      setFormError(res.error)
      return
    }
    setTestResult(res.data.ok ? `✓ ${res.data.message}` : `✗ ${res.data.message}`)
  }

  async function clearChatHistory(): Promise<void> {
    if (!sessionId) return
    setShowMore(false)
    if (busy) return
    const hostName = sshSessions.find((s) => s.id === sessionId)?.name ?? sessionId
    if (
      !window.confirm(
        t('确认清空主机“{host}”的全部 AI 对话历史？此操作会删除该主机的所有对话和消息。', {
          host: hostName
        })
      )
    ) {
      return
    }
    const res = await window.remoteApi.ai.clearHistory(sessionId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    resetFinishedRunView()
    setLiveTurn(null)
    setHistory([])
    setConversations([])
    conversationsRef.current = []
    draftStore.clearSession(sessionId)
    setConversationId('')
    notify(t('历史已清空'))
    void refreshConversations(sessionId)
  }

  async function createNewConversation(): Promise<void> {
    if (!sessionId) return
    if (busy || starting) return
    if (!saveHistoryEnabled) {
      notify(t('已关闭对话历史保存，无法新建持久对话'), 'error')
      return
    }
    const res = await window.remoteApi.ai.createConversation(sessionId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    resetFinishedRunView()
    setLiveTurn(null)
    setHistoryAttention(null)
    setConversations((prev) => {
      const next = [res.data, ...prev.filter((c) => c.id !== res.data.id)]
      conversationsRef.current = next
      return next
    })
    conversationIdRef.current = res.data.id
    setConversationId(res.data.id)
    setHistory([])
    setHistoryHasMoreBefore(false)
    setHistoryHasMoreAfter(false)
    pendingScrollRef.current = { kind: 'bottom' }
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  async function deleteCurrentConversation(): Promise<void> {
    if (!sessionId || !conversationId) return
    setShowMore(false)
    if (busy || starting) return
    const hostName = sshSessions.find((s) => s.id === sessionId)?.name ?? sessionId
    const conv = conversations.find((c) => c.id === conversationId)
    const convTitle = conv ? conversationDisplayTitle(conv) : conversationId
    if (
      !window.confirm(
        t('确认删除主机“{host}”中的对话“{title}”及其全部消息？', {
          host: hostName,
          title: convTitle
        })
      )
    ) {
      return
    }
    const res = await window.remoteApi.ai.deleteConversation(conversationId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    draftStore.clear(sessionId, conversationId)
    resetFinishedRunView()
    setLiveTurn(null)
    setHistoryAttention(null)
    const remaining = conversations.filter((c) => c.id !== conversationId)
    setConversations(remaining)
    conversationsRef.current = remaining
    const nextId = remaining[0]?.id ?? ''
    conversationIdRef.current = nextId
    setConversationId(nextId)
    setHistory([])
    setHistoryHasMoreBefore(false)
    setHistoryHasMoreAfter(false)
    notify(t('已删除对话'))
    void refreshConversations(sessionId, nextId)
  }

  async function loadOlderHistory(): Promise<void> {
    if (!sessionId || !conversationId || historyLoadingMore) return
    const oldest = history[0]
    if (!oldest) return
    const box = transcriptRef.current
    if (box) prependAnchorRef.current = { height: box.scrollHeight, top: box.scrollTop }
    setHistoryLoadingMore(true)
    const seq = historyLoadSeqRef.current
    const sid = sessionId
    const convId = conversationId
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: convId,
      beforeId: oldest.id,
      limit: CHAT_PAGE_SIZE
    })
    if (
      !mountedRef.current ||
      seq !== historyLoadSeqRef.current ||
      sessionIdRef.current !== sid ||
      conversationIdRef.current !== convId
    ) {
      prependAnchorRef.current = null
      return
    }
    setHistoryLoadingMore(false)
    if (!res.ok) {
      prependAnchorRef.current = null
      notify(res.error, 'error')
      return
    }
    if (!res.data.exists) {
      prependAnchorRef.current = null
      notify(t('该对话已不存在或不属于当前主机'), 'error')
      return
    }
    setHistory((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of res.data.messages) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
    setHistoryHasMoreBefore(res.data.hasMoreBefore)
  }

  async function loadNewerHistory(): Promise<void> {
    if (!sessionId || !conversationId || historyLoadingMore) return
    const newest = history[history.length - 1]
    if (!newest) return
    setHistoryLoadingMore(true)
    const seq = historyLoadSeqRef.current
    const sid = sessionId
    const convId = conversationId
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: convId,
      afterId: newest.id,
      limit: CHAT_PAGE_SIZE
    })
    if (
      !mountedRef.current ||
      seq !== historyLoadSeqRef.current ||
      sessionIdRef.current !== sid ||
      conversationIdRef.current !== convId
    ) {
      return
    }
    setHistoryLoadingMore(false)
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    if (!res.data.exists) {
      notify(t('该对话已不存在或不属于当前主机'), 'error')
      return
    }
    setHistory((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of res.data.messages) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
    setHistoryHasMoreAfter(res.data.hasMoreAfter)
  }

  async function switchConversation(target: AiConversationSummary): Promise<boolean> {
    if (!sessionId || busy || starting) return false
    if (target.sessionId !== sessionId) {
      notify(t('目标对话不属于当前主机，请重新选择'), 'error')
      return false
    }
    if (!saveHistoryEnabled) {
      notify(t('已关闭对话历史保存，无法切换或继续历史对话'), 'error')
      return false
    }
    // Re-verify ownership/existence right before switching (it may have been deleted).
    const probe = await window.remoteApi.ai.getMessagePage({
      sessionId,
      conversationId: target.id,
      limit: 1
    })
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return false
    if (!probe.ok || !probe.data.exists) {
      // Keep the current conversation and draft; never fall back to another one.
      notify(probe.ok ? t('目标对话已不存在，请重新选择') : probe.error, 'error')
      return false
    }
    resetFinishedRunView()
    setLiveTurn(null)
    setHistoryAttention(null)
    setConversations((prev) => {
      const next = [target, ...prev.filter((c) => c.id !== target.id)]
      conversationsRef.current = next
      return next
    })
    setConversationId(target.id)
    conversationIdRef.current = target.id
    pendingScrollRef.current = { kind: 'bottom' }
    return true
  }

  const selectedSession = sshSessions.find((s) => s.id === sessionId)
  const sessionState = sessionId ? states[sessionId] ?? 'disconnected' : 'disconnected'
  const currentConversation = conversations.find((c) => c.id === conversationId) ?? null
  const currentTitle = currentConversation
    ? conversationDisplayTitle(currentConversation)
    : conversationId
      ? t('当前对话')
      : sessionId
        ? t('暂无对话')
        : t('未选择会话')

  // Merge persisted history with unpersisted live feedback by message ID and run boundary.
  const visibleMessages: ChatMessageRow[] = (() => {
    const persistedIds = new Set(history.map((m) => m.id))
    const rows: ChatMessageRow[] = history.map(historyToRow)
    const appendTurn = (turn: LiveTurn): void => {
      const userPersisted =
        typeof turn.userMessageId === 'number' && persistedIds.has(turn.userMessageId)
      const userBoundaryPersisted =
        turn.status !== 'running' &&
        typeof turn.userMessageId !== 'number' &&
        history.some((m) => m.role === 'user' && m.content === turn.prompt)
      if (!userPersisted && !userBoundaryPersisted) {
        rows.push({
          key: `live-user-${turn.runId}`,
          role: 'user',
          content: turn.prompt,
          createdAt: new Date(turn.startedAt).toISOString(),
          live: turn.status === 'running'
        })
      }
      for (const msg of turn.messages) {
        // Reconcile strictly by persisted message ID; identical text from a
        // different turn must never be merged away.
        if (typeof msg.messageId === 'number' && persistedIds.has(msg.messageId)) continue
        if (msg.text || msg.reasoning) {
          rows.push({
            key: `live-asst-${turn.runId}-${msg.messageId ?? Math.random().toString(36).slice(2)}`,
            role: 'assistant',
            content: msg.text,
            reasoning: msg.reasoning,
            createdAt: new Date(turn.startedAt).toISOString(),
            live: turn.status === 'running'
          })
        }
      }
      for (const call of turn.calls) {
        const failedCall =
          call.status === 'failed' || call.status === 'rejected' || call.status === 'cancelled'
        if (failedCall && call.error) {
          rows.push({
            key: `live-call-${turn.runId}-${call.toolCallId}`,
            role: 'tool',
            content: `${call.name}: ${call.error}`,
            createdAt: new Date(call.startedAt ?? turn.startedAt).toISOString(),
            failed: true
          })
        }
      }
      if (turn.error) {
        rows.push({
          key: `live-error-${turn.runId}`,
          role: 'assistant',
          content: '',
          createdAt: new Date(turn.startedAt).toISOString(),
          error: turn.error
        })
      }
    }
    const turnMatches =
      liveTurn &&
      liveTurn.sessionId === sessionId &&
      (!liveTurn.conversationId || liveTurn.conversationId === conversationId)
        ? liveTurn
        : null
    const activeLive = turnMatches && turnMatches.status === 'running' ? turnMatches : null
    for (const archived of ephemeralTurns) {
      if (archived.sessionId !== sessionId) continue
      if (archived.conversationId && archived.conversationId !== conversationId) continue
      appendTurn(archived)
    }
    if (turnMatches && turnMatches.status !== 'running') {
      appendTurn(turnMatches)
    }
    if (activeLive) {
      appendTurn(activeLive)
      if (activeLive.status === 'running' && (streamText || reasoningText)) {
        rows.push({
          key: `live-stream-${activeLive.runId}`,
          role: 'assistant',
          content: streamText,
          reasoning: reasoningText || undefined,
          createdAt: new Date().toISOString(),
          live: true
        })
      }
    }
    return rows
  })()

  const showEmptyState =
    !historyLoading &&
    !historyError &&
    visibleMessages.length === 0 &&
    !(liveTurn && liveTurn.calls.length > 0) &&
    !liveTurn?.error &&
    ephemeralTurns.length === 0

  const activeLive =
    liveTurn && liveTurn.sessionId === sessionId ? liveTurn : null

  const locked = busy
  const lockReason: 'busy' | 'approval' | 'question' | null = activeLive?.pendingApproval || run?.pendingApproval
    ? 'approval'
    : activeLive?.pendingQuestion || run?.pendingQuestion
      ? 'question'
      : busy
        ? 'busy'
        : null

  function handleHistoryContinue(target: AiConversationSummary): void {
    if (busy || starting) {
      notify(t('任务运行中，结束后可切换对话'), 'error')
      return
    }
    if (!saveHistoryEnabled) {
      notify(t('已关闭历史保存，旧记录仅供查看'), 'error')
      return
    }
    if (target.sessionId !== sessionId) {
      notify(t('目标对话不属于当前主机，请重新选择'), 'error')
      return
    }
    void switchConversation(target).then((switched) => {
      if (!switched) return
      setShowHistory(false)
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    })
  }

  return (
    <aside className="agent-panel">
      <div className="agent-head">
        <div className="agent-title">
          <strong>AI Agent</strong>
          <span className="agent-sub">{t('多协议中转 · 工具审批')}</span>
        </div>
        <div className="agent-head-tools">
          <button
            type="button"
            className={`icon-btn ${view === 'audit' ? 'active' : ''}`}
            onClick={() => {
              setView(view === 'audit' ? 'chat' : 'audit')
              if (view === 'chat') void refreshAudit()
            }}
            title={t('工具调用审计记录')}
          >
            {view === 'audit' ? t('返回对话') : t('审计')}
          </button>
          <button
            type="button"
            className={`icon-btn ${showSettings ? 'active' : ''}`}
            onClick={() => setShowSettings((v) => !v)}
            title={t('Provider 设置')}
          >
            {t('设置')}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title={t('收起 Agent 面板')}>
            ×
          </button>
        </div>
      </div>

      {showSettings && (
        <div className="agent-settings">
          <div className="agent-section-title">{t('Provider 列表')}</div>
          {providers.length === 0 && (
            <div className="agent-hint">{t('尚未配置 Provider，请在下方新增。')}</div>
          )}
          {providers.map((p) => (
            <div
              key={p.id}
              className={`agent-provider-row ${p.id === providerId ? 'is-active' : ''}`}
            >
              <div className="agent-provider-main">
                <strong>{p.name}</strong>
                <span className="mono">{p.model}</span>
                <span className="mono agent-provider-url" title={p.baseUrl}>
                  {p.baseUrl}
                </span>
                <span className="agent-tag">{t(protocolLabel[p.apiProtocol] ?? p.apiProtocol)}</span>
                <span className="agent-tag">{p.hasKey ? t('KEY 已存') : t('无 Key')}</span>
                <span className="agent-tag">
                  {p.supportsTools ? t('支持工具') : t('无工具调用')}
                </span>
                {p.proxyMode !== 'system' && (
                  <span className="agent-tag">
                    {p.proxyMode === 'custom'
                      ? `${t('自定义代理')} ${p.proxyUrl}`
                      : t('直连')}
                  </span>
                )}
              </div>
              <div className="agent-provider-actions">
                <button type="button" className="icon-btn" onClick={() => startEditProvider(p)}>
                  {t('编辑')}
                </button>
                <button
                  type="button"
                  className="icon-btn danger"
                  onClick={() => void deleteProvider(p.id)}
                >
                  {t('删除')}
                </button>
              </div>
            </div>
          ))}

          <div className="agent-section-title">
            {form.id ? t('编辑 Provider') : t('新增 Provider')}
          </div>
          <div className="agent-form">
            <label>
              {t('名称')}
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('例如 中转站-主')}
              />
            </label>
            <label>
              {t('协议')}
              <select
                value={form.apiProtocol}
                onChange={(e) =>
                  setForm({ ...form, apiProtocol: e.target.value as AiApiProtocol })
                }
              >
                <option value="openai-completions">{t('OpenAI Chat Completions')}</option>
                <option value="openai-responses">{t('OpenAI Responses')}</option>
                <option value="anthropic-messages">{t('Anthropic Messages')}</option>
              </select>
            </label>
            <label>
              Base URL
              <input
                value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                placeholder="https://example.com/v1"
              />
            </label>
            <label>
              {t('模型')}
              <input
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder="gpt-4o-mini"
              />
            </label>
            <label>
              API Key{form.id ? t('（留空保留原 Key）') : ''}
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                placeholder="sk-..."
                autoComplete="off"
              />
            </label>
            <div className="agent-form-row">
              <label className="agent-form-inline">
                <input
                  type="checkbox"
                  checked={form.supportsTools}
                  onChange={(e) => setForm({ ...form, supportsTools: e.target.checked })}
                />
                {t('模型支持工具调用')}
              </label>
              <label className="agent-form-inline">
                <input
                  type="checkbox"
                  checked={form.stream}
                  onChange={(e) => setForm({ ...form, stream: e.target.checked })}
                />
                {t('流式输出')}
              </label>
              <label className="agent-form-inline">
                {t('上下文')}
                <input
                  type="number"
                  min={4096}
                  max={2000000}
                  value={form.contextLimit}
                  onChange={(e) =>
                    setForm({ ...form, contextLimit: Number(e.target.value) || 128000 })
                  }
                />
              </label>
            </div>
            <div className="agent-form-row">
              <label className="agent-form-inline">
                {t('代理模式')}
                <select
                  value={form.proxyMode}
                  onChange={(e) => setForm({ ...form, proxyMode: e.target.value as AiProxyMode })}
                >
                  <option value="system">{t('跟随系统代理')}</option>
                  <option value="direct">{t('直连')}</option>
                  <option value="custom">{t('自定义代理')}</option>
                </select>
              </label>
            </div>
            <label>
              {t('代理地址')}
              <input
                value={form.proxyUrl}
                disabled={form.proxyMode !== 'custom'}
                onChange={(e) => setForm({ ...form, proxyUrl: e.target.value })}
                placeholder="http://127.0.0.1:7890"
              />
            </label>
            <label>
              {t('自定义请求头（每行 Header-Name: value）')}
              <textarea
                className="mono"
                rows={3}
                value={form.customHeadersText}
                onChange={(e) => setForm({ ...form, customHeadersText: e.target.value })}
                placeholder={'User-Agent: my-client\noriginator: codex_cli_rs'}
              />
            </label>
            {formError && <div className="form-error">{formError}</div>}
            {testResult && <div className="agent-test-result">{testResult}</div>}
            <div className="agent-form-actions">
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => {
                  setForm(emptyProviderForm)
                  setFormError('')
                  setTestResult('')
                }}
              >
                {t('清空')}
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={testing}
                onClick={() => void testConnection()}
              >
                {testing ? t('测试中…') : t('测试连接')}
              </button>
              <button type="button" className="btn-primary btn-xs" onClick={() => void saveProvider()}>
                {t('保存')}
              </button>
            </div>
          </div>
        </div>
      )}

      {view === 'audit' ? (
        <div className="agent-audit">
          <div className="agent-section-title">{t('最近工具调用审计')}</div>
          {audit.length === 0 && <div className="agent-hint">{t('暂无审计记录。')}</div>}
          {audit.map((a) => (
            <div key={a.id} className="agent-audit-row">
              <div className="agent-audit-top mono">
                <span>{formatTime(new Date(a.createdAt).getTime())}</span>
                <span>{a.toolName}</span>
                <span className={`agent-risk risk-${a.riskLevel}`}>
                  {t('风险 {level}', { level: t(riskLabel[a.riskLevel]) })}
                </span>
                {a.approval === 'mcp-readonly' || a.approval === 'mcp-denied' ? (
                  <span
                    className={`agent-tag mcp-origin-badge ${a.approval === 'mcp-readonly' ? 'is-readonly' : 'is-denied'}`}
                  >
                    {a.approval === 'mcp-readonly' ? t('MCP 只读') : t('MCP 已拒')}
                  </span>
                ) : (
                  <span className="agent-tag">
                    {approvalLabel[a.approval] ? t(approvalLabel[a.approval]) : a.approval || '-'}
                  </span>
                )}
              </div>
              <div className="agent-audit-command mono" title={a.command}>
                {a.command}
              </div>
              {a.resultSummary && (
                <div className="agent-audit-summary" title={a.resultSummary}>
                  {a.resultSummary}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="agent-toolbar agent-target-bar">
            <select
              className="agent-select"
              value={providerId}
              onChange={(e) => {
                const next = e.target.value
                setProviderId(next)
                rememberProvider(sessionId, next)
              }}
              title="AI Provider"
            >
              {providers.length === 0 ? (
                <option value="">{t('未配置 Provider')}</option>
              ) : (
                providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.model}
                  </option>
                ))
              )}
            </select>
            <select
              className="agent-select"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              disabled={busy || sshSessions.length === 0}
              title={t('目标 SSH 会话')}
            >
              {!sessionId && sshSessions.length > 0 && (
                <option value="" disabled>{t('请选择一个 SSH 会话')}</option>
              )}
              {sshSessions.length === 0 ? (
                <option value="">{t('无 SSH 会话')}</option>
              ) : (
                sshSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.host}:{s.port})
                  </option>
                ))
              )}
            </select>
            <span className={`agent-conn mono status-${sessionState}`}>
              {selectedSession
                ? sessionState === 'connected'
                  ? t('已连接')
                  : t('未连接')
                : t('未选择')}
            </span>
          </div>

          <div className="agent-toolbar agent-conv-bar">
            <strong className="agent-current-title" title={currentTitle}>
              {currentTitle}
            </strong>
            <div className="agent-conv-actions">
              <button
                ref={historyButtonRef}
                type="button"
                className="icon-btn agent-history-btn"
                onClick={() => {
                  setShowHistory(true)
                  setHistoryAttention(null)
                }}
                disabled={!sessionId}
                title={t('搜索并预览本机历史对话')}
              >
                {t('历史')}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void createNewConversation()}
                disabled={busy || !sessionId || !saveHistoryEnabled}
                title={t('新建对话')}
              >
                {t('新建')}
              </button>
              <div className="agent-more-wrap" ref={moreRef}>
                <button
                  type="button"
                  className={`icon-btn ${showMore ? 'active' : ''}`}
                  onClick={() => setShowMore((v) => !v)}
                  aria-haspopup="menu"
                  aria-expanded={showMore}
                  title={t('更多操作')}
                >
                  {t('更多')}
                </button>
                {showMore && (
                  <div className="agent-more-menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="agent-more-item"
                      disabled={busy || !conversationId}
                      onClick={() => void deleteCurrentConversation()}
                    >
                      {t('删除对话')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="agent-more-item danger"
                      disabled={busy || !sessionId}
                      onClick={() => void clearChatHistory()}
                    >
                      {t('清空历史')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          {!sessionId && sshSessions.length > 0 && (
            <div className="agent-hint agent-select-warn">{t('请先选择目标 SSH 会话')}</div>
          )}
          {sessionId && sshSessions.length === 0 && (
            <div className="agent-hint agent-select-warn">{t('目标 SSH 会话已失效，请重新选择')}</div>
          )}
          {!saveHistoryEnabled && (
            <div className="agent-hint agent-history-off">{t('已关闭对话历史保存')}</div>
          )}

          <div className="agent-transcript-wrap">
            <div
              className="agent-transcript"
              ref={transcriptRef}
              tabIndex={0}
              onScroll={handleTranscriptScroll}
              onMouseUp={handleTranscriptSelect}
              onKeyUp={handleTranscriptSelect}
              aria-label={t('当前对话')}
            >
              {historyHasMoreBefore && (
                <div className="agent-more-row">
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={historyLoadingMore}
                    onClick={() => void loadOlderHistory()}
                  >
                    {historyLoadingMore ? t('加载中…') : t('加载更早的消息')}
                  </button>
                </div>
              )}
              {historyLoading && visibleMessages.length === 0 && (
                <div className="agent-hint">{t('正在读取对话记录…')}</div>
              )}
              {historyError && (
                <div className="agent-run-error" role="alert">
                  {historyError}{' '}
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => void loadLatestHistory(sessionId, conversationId)}
                  >
                    {t('重试')}
                  </button>
                </div>
              )}
              {showEmptyState && (
                <div className="agent-empty">
                  <p>
                    {t(
                      '选择一个已连接的 SSH 会话，描述排查目标，Agent 会通过独立 Exec 通道执行只读诊断命令。'
                    )}
                  </p>
                  <p className="agent-empty-warn">
                    {t(
                      '写操作、服务变更、包管理、权限修改与删除行为需要逐条审批；远程输出与文件内容会被视为不可信数据，并在发送前做启发式脱敏。'
                    )}
                  </p>
                </div>
              )}
              {visibleMessages.map((m) => (
                <div
                  key={m.key}
                  data-msg-id={m.id}
                  className={`agent-msg ${m.role === 'user' ? 'user' : 'assistant'} ${m.live ? 'is-live' : ''}`}
                >
                  <div className="agent-msg-role">
                    {m.role === 'user'
                      ? t('你 · {time}', { time: formatClockTime(m.createdAt) })
                      : m.role === 'tool'
                        ? t('工具 · {time}', { time: formatClockTime(m.createdAt) })
                        : t('Agent · {time}', { time: formatClockTime(m.createdAt) })}
                  </div>
                  {m.role === 'assistant' && m.reasoning && (
                    <ReasoningBlock text={m.reasoning} streaming={Boolean(m.live)} />
                  )}
                  {m.error ? (
                    <div className="agent-run-error" role="alert">{m.error}</div>
                  ) : m.role === 'assistant' ? (
                    <div className="agent-msg-body">
                      <MarkdownView text={m.content} onFillTerminal={onFillTerminal} />
                    </div>
                  ) : m.role === 'tool' ? (
                    <pre className="agent-tool-raw mono">{m.content}</pre>
                  ) : (
                    <div className="agent-msg-body">{m.content}</div>
                  )}
                </div>
              ))}
              {activeLive && activeLive.calls.length > 0 && (
                <div className="agent-live-calls">
                  {activeLive.calls.map((call) => (
                    <div key={call.toolCallId} className={`agent-tool-card call-${call.status}`}>
                      <div className="agent-tool-head">
                        <span className="agent-tool-name mono">{call.name}</span>
                        <span className={`agent-risk risk-${call.risk}`}>
                          {t('风险 {level}', { level: t(riskLabel[call.risk]) })}
                        </span>
                        <span className="agent-tag">{t(callStatusLabel[call.status])}</span>
                        {call.approval && (
                          <span className="agent-tag">
                            {t('审批方式')}{' '}
                            {approvalLabel[call.approval] ? t(approvalLabel[call.approval]) : call.approval}
                          </span>
                        )}
                      </div>
                      <div className="agent-tool-args mono">{prettyArgs(call.arguments)}</div>
                      {call.riskReason && <div className="agent-tool-risk-reason">{call.riskReason}</div>}
                      {call.output && <ToolOutput key={call.toolCallId} output={call.output} />}
                      {call.error && <div className="agent-tool-error">{call.error}</div>}
                      {call.suggestion && (
                        <div className="agent-tool-suggestion">
                          {t('修复建议：{text}', { text: call.suggestion })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {activeLive && activeLive.steps.length > 0 && <PlanView steps={activeLive.steps} />}
              {activeLive?.error && (
                <div className="agent-run-error">{activeLive.error}</div>
              )}
              {activeLive &&
                activeLive.status !== 'running' &&
                !streamText &&
                !activeLive.error &&
                activeLive.calls.length > 0 && (
                  <div className="agent-run-finished">
                    {t('运行结束 · {status}', { status: activeLive.status })}
                  </div>
                )}
              {historyHasMoreAfter && (
                <div className="agent-more-row">
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={historyLoadingMore}
                    onClick={() => void loadNewerHistory()}
                  >
                    {historyLoadingMore ? t('加载中…') : t('加载后续消息')}
                  </button>
                </div>
              )}
            </div>
            {(showJump || hasNewMessage) && (
              <button
                type="button"
                className="agent-jump-bottom"
                onClick={() => scrollToBottom()}
              >
                {hasNewMessage ? t('有新消息 ↓') : t('回到底部 ↓')}
              </button>
            )}
          </div>

          {(run?.pendingApproval || activeLive?.pendingApproval) && (() => {
            const req = run?.pendingApproval ?? activeLive?.pendingApproval
            if (!req) return null
            const preview = req.writePreview
            const previewBlocked = Boolean(preview && !preview.canOverwrite)
            return (
              <div className="agent-approval">
                <div className="agent-approval-head">
                  <strong>{t('需要审批')}</strong>
                  <span className={`agent-risk risk-${req.risk}`}>
                    {t('风险 {level}', { level: t(riskLabel[req.risk]) })}
                  </span>
                  {req.sensitive && (
                    <span className="agent-sensitive-badge">
                      {req.sensitiveKind === 'read'
                        ? t('敏感文件读取，需二次确认')
                        : t('敏感路径，需二次确认')}
                    </span>
                  )}
                </div>
                <div className="agent-approval-tool mono">{req.toolName}</div>
                <pre className="agent-approval-args mono">
                  {req.summary || JSON.stringify(req.arguments, null, 2)}
                </pre>
                {preview && (
                  <div
                    className="agent-write-preview"
                    data-testid="write-preview"
                    data-preview-kind={preview.kind}
                    data-can-overwrite={preview.canOverwrite ? 'true' : 'false'}
                  >
                    <div className="write-preview-head">
                      <strong>
                        {preview.kind === 'create'
                          ? t('新文件')
                          : preview.kind === 'overwrite'
                            ? t('覆盖已有文件')
                            : t('无法自动比较')}
                      </strong>
                      {preview.kind === 'overwrite' && (
                        <span className="write-preview-count">
                          {t('新增 {added} 行，删除 {removed} 行', {
                            added: preview.additions,
                            removed: preview.deletions
                          })}
                        </span>
                      )}
                    </div>
                    <div className="write-preview-meta" data-testid="write-preview-meta">
                      <span>
                        {t('主机')}：{preview.sessionName ? `${preview.sessionName} · ` : ''}
                        {preview.host || '-'}
                      </span>
                      <span>
                        {t('绝对路径')}：<span className="mono">{preview.path}</span>
                      </span>
                      <span>
                        {t('编码')}：
                        {preview.kind === 'overwrite' && preview.currentEncoding
                          ? `${formatWriteEncoding(preview.currentEncoding)} → ${formatWriteEncoding(preview.encoding)}`
                          : formatWriteEncoding(preview.encoding)}
                      </span>
                      <span>
                        {t('换行')}：
                        {preview.kind === 'overwrite' && preview.currentEol
                          ? `${formatWriteEol(preview.currentEol)} → ${formatWriteEol(preview.eol)}`
                          : formatWriteEol(preview.eol)}
                      </span>
                    </div>
                    {preview.kind === 'overwrite' && (
                      <>
                        <div className="write-preview-note">
                          {t('原文件仅在本机内存中比较，不会发送给模型。')}
                        </div>
                        <div className="write-preview-diff mono" data-testid="write-preview-diff">
                          {preview.lines.map((line, idx) => (
                            <div
                              key={idx}
                              className={`diff-line diff-${line.type}`}
                              data-line-type={line.type}
                            >
                              {line.type === 'gap' ? (
                                <span className="diff-gap">
                                  {t('省略 {count} 行未变更内容', { count: line.skipped ?? 0 })}
                                </span>
                              ) : (
                                <>
                                  <span className="diff-marker">
                                    {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
                                  </span>
                                  <span className="diff-num">{line.oldLine ?? ''}</span>
                                  <span className="diff-num">{line.newLine ?? ''}</span>
                                  <span className="diff-text">{line.text}</span>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    {preview.kind !== 'overwrite' && preview.proposedText !== undefined && (
                      <div className="write-preview-proposed" data-testid="write-preview-proposed">
                        <div className="write-preview-sub">{t('拟写内容')}</div>
                        <pre className="mono">{preview.proposedText}</pre>
                      </div>
                    )}
                    {preview.kind === 'blocked' && (
                      <div className="write-preview-blocked" data-testid="write-preview-blocked">
                        <span>{blockedWriteReasonText(preview.blockedReason)}</span>
                        {onOpenSftpPath && (
                          <button
                            type="button"
                            className="btn-ghost btn-xs"
                            data-testid="write-preview-manual"
                            onClick={() => onOpenSftpPath(req.sessionId, preview.path)}
                          >
                            {t('在 SFTP 中手动处理')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <div className="agent-approval-reason">{t(req.reason)}</div>
                <div className="agent-approval-actions">
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    data-testid="approval-reject"
                    onClick={() => void resolveApproval('rejected')}
                  >
                    {t('拒绝')}
                  </button>
                  <button
                    type="button"
                    className="btn-danger btn-xs"
                    data-testid="approval-approve"
                    disabled={(Boolean(req.sensitive) && !sensitiveConfirm) || previewBlocked}
                    onClick={() => void resolveApproval('approved')}
                  >
                    {t('允许执行')}
                  </button>
                </div>
                {req.sensitive && (
                  <label className="agent-check agent-sensitive-check">
                    <input
                      type="checkbox"
                      checked={sensitiveConfirm}
                      onChange={(e) => setSensitiveConfirm(e.target.checked)}
                    />
                    {req.sensitiveKind === 'read'
                      ? t('我已确认要读取并发送该敏感文件内容')
                      : t('我已确认要写入该敏感路径')}
                  </label>
                )}
              </div>
            )
          })()}

          {(run?.pendingQuestion || activeLive?.pendingQuestion) && (() => {
            const req = run?.pendingQuestion ?? activeLive?.pendingQuestion
            if (!req) return null
            return (
              <div className="agent-approval">
                <div className="agent-approval-head">
                  <strong>{t('Agent 提问')}</strong>
                </div>
                <div className="agent-approval-reason">{req.question}</div>
                {req.options.length > 0 && (
                  <div className="agent-question-options">
                    {req.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => setQuestionAnswer(opt)}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                )}
                <div className="agent-question-input">
                  <input
                    value={questionAnswer}
                    onChange={(e) => setQuestionAnswer(e.target.value)}
                    placeholder={t('输入回答…')}
                  />
                  <button type="button" className="btn-primary btn-xs" onClick={() => void submitQuestion()}>
                    {t('回复')}
                  </button>
                </div>
              </div>
            )
          })()}

          <form className="agent-composer" onSubmit={(e) => void sendPrompt(e)}>
            <div className="agent-quick-chips">
              {QUICK_DIAGNOSTIC_TEMPLATES.map((template) => (
                <button
                  key={template.label}
                  type="button"
                  className="agent-quick-chip"
                  title={t(template.prompt)}
                  onClick={() => applyQuickTemplate(t(template.prompt))}
                >
                  {t(template.label)}
                </button>
              ))}
            </div>
            <textarea
              ref={textareaRef}
              className="agent-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              placeholder={t(
                '描述你的目标，例如：检查磁盘占用并找出最近写入的大日志文件… (Ctrl+Enter 发送)'
              )}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.code === 'Enter') {
                  e.preventDefault()
                  if (!composingRef.current) void sendPrompt()
                }
              }}
              rows={3}
            />
            <div className="agent-composer-row">
              <label
                className="agent-check"
                title={t('开启后只允许读取终端/目录/文件，不再执行任何命令')}
              >
                <input
                  type="checkbox"
                  checked={analyzeOnly}
                  onChange={(e) => setAnalyzeOnly(e.target.checked)}
                />
                {t('只分析不执行')}
              </label>
              {running ? (
                <button type="button" className="btn-danger btn-xs" onClick={() => void stopRun()}>
                  {t('停止运行')}
                </button>
              ) : (
                <button
                  type="submit"
                  className="btn-primary btn-xs"
                  disabled={starting || !sessionId || !prompt.trim()}
                >
                  {starting ? t('发送中…') : t('发送')}
                </button>
              )}
            </div>
          </form>
        </>
      )}

      {showHistory && sessionId && (
        <AgentHistoryModal
          sessionId={sessionId}
          hostName={selectedSession?.name ?? sessionId}
          activeConversationId={conversationId}
          activeConversation={currentConversation}
          saveHistoryEnabled={saveHistoryEnabled}
          locked={locked}
          lockReason={lockReason}
          attention={
            historyAttention ??
            (activeLive?.pendingApproval || run?.pendingApproval
              ? { kind: 'approval' as const, text: t('当前任务有新的审批等待处理。') }
              : activeLive?.pendingQuestion || run?.pendingQuestion
                ? { kind: 'question' as const, text: t('当前任务有新的追问等待回答。') }
                : null)
          }
          onClose={(focusInput) => {
            setShowHistory(false)
            requestAnimationFrame(() => {
              if (focusInput && !locked) textareaRef.current?.focus()
              else historyButtonRef.current?.focus({ preventScroll: true })
            })
          }}
          onContinue={(target) => handleHistoryContinue(target)}
          onReturnToTask={() => {
            setShowHistory(false)
            requestAnimationFrame(() => {
              const box = transcriptRef.current
              if (box) box.scrollTop = box.scrollHeight
              historyButtonRef.current?.focus({ preventScroll: true })
            })
          }}
        />
      )}
    </aside>
  )
}

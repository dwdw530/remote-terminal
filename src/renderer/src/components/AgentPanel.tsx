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
import { t, useLanguage } from '../i18n'
import { useSshTarget } from '../workspace/useSshTarget'

interface AgentPanelProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  activeTerminalId?: string | null
  saveHistoryEnabled?: boolean
  draftPrompt?: { id: number; sessionId: string; text: string } | null
  onFillTerminal?: (code: string) => void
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

const PROVIDER_STORAGE_KEY = 'rt:ai:lastProviderBySession'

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
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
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

export function AgentPanel({
  sessions,
  states,
  preferredSessionId,
  activeTerminalId,
  saveHistoryEnabled = true,
  draftPrompt,
  onFillTerminal,
  onClose,
  onNotice
}: AgentPanelProps): React.JSX.Element {
  useLanguage()

  const [providers, setProviders] = useState<AiProviderRecord[]>([])
  const [providerId, setProviderId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [analyzeOnly, setAnalyzeOnly] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [form, setForm] = useState<ProviderForm>(emptyProviderForm)
  const [formError, setFormError] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState('')

  const [run, setRun] = useState<AiRunSnapshot | null>(null)
  const [runMessages, setRunMessages] = useState<Array<{ text: string; reasoning?: string }>>([])
  const [streamText, setStreamText] = useState('')
  const [reasoningText, setReasoningText] = useState('')
  const [audit, setAudit] = useState<AiAuditEntry[]>([])
  const [history, setHistory] = useState<AiHistoryMessage[]>([])
  const [conversations, setConversations] = useState<AiConversationSummary[]>([])
  const [conversationId, setConversationId] = useState('')
  const [questionAnswer, setQuestionAnswer] = useState('')
  const [starting, setStarting] = useState(false)
  const running = run?.status === 'running'
  const busy = starting || running
  const { sshSessions, targetId: sessionId, setTarget: setSessionId } = useSshTarget(
    sessions, preferredSessionId, busy
  )
  const [view, setView] = useState<'chat' | 'audit'>('chat')
  const [sensitiveConfirm, setSensitiveConfirm] = useState(false)

  const mountedRef = useRef(true)
  const streamEndRef = useRef<HTMLDivElement | null>(null)
  const runIdRef = useRef<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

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
      if (!sid) {
        setConversations([])
        setConversationId('')
        return
      }
      const res = await window.remoteApi.ai.listConversations(sid)
      if (!mountedRef.current || sessionIdRef.current !== sid) return
      if (!res.ok) {
        notify(res.error, 'error')
        return
      }
      setConversations(res.data)
      setConversationId((cur) => {
        if (preferredId && res.data.some((c) => c.id === preferredId)) return preferredId
        if (cur && res.data.some((c) => c.id === cur)) return cur
        return res.data[0]?.id ?? ''
      })
    },
    [notify]
  )

  const refreshHistory = useCallback(async (sid: string, convId?: string) => {
    if (!sid) {
      setHistory([])
      return
    }
    const res = await window.remoteApi.ai.history(sid, 200, convId || undefined)
    if (sessionIdRef.current !== sid || conversationIdRef.current !== (convId ?? '')) return
    if (res.ok && mountedRef.current) setHistory(res.data.messages)
  }, [])

  const sessionIdRef = useRef('')
  sessionIdRef.current = sessionId
  const conversationIdRef = useRef('')
  conversationIdRef.current = conversationId

  useEffect(() => {
    void refreshProviders()
    void refreshAudit()
    const off = window.remoteApi.ai.onRunEvent((event: AiRunEvent) => {
      if (!mountedRef.current) return
      const activeId = runIdRef.current
      if (!activeId && event.type === 'run_started') {
        runIdRef.current = event.runId
      }
      if (activeId && 'runId' in event && event.runId !== activeId) return
      switch (event.type) {
        case 'run_started':
          setRunMessages([])
          setStreamText('')
          setReasoningText('')
          setSensitiveConfirm(false)
          void window.remoteApi.ai.getRun(event.runId).then((r) => {
            if (r.ok && r.data && mountedRef.current) setRun(r.data)
          })
          break
        case 'assistant_delta':
          setStreamText((prev) => prev + event.text)
          break
        case 'assistant_reasoning_delta':
          setReasoningText((prev) => prev + event.text)
          break
        case 'assistant_message':
          if (event.text || event.reasoning) {
            setRunMessages((prev) => [
              ...prev,
              { text: event.text, reasoning: event.reasoning }
            ])
          }
          setStreamText('')
          setReasoningText('')
          break
        case 'tool_call':
        case 'tool_update':
          setRun((prev) => {
            if (!prev) return prev
            const calls = prev.calls.slice()
            const idx = calls.findIndex((c) => c.toolCallId === event.call.toolCallId)
            if (idx === -1) calls.push(event.call)
            else calls[idx] = event.call
            return { ...prev, calls }
          })
          break
        case 'approval_request':
          setSensitiveConfirm(false)
          setRun((prev) => (prev ? { ...prev, pendingApproval: event.request } : prev))
          break
        case 'approval_resolved':
          setRun((prev) =>
            prev && prev.pendingApproval?.requestId === event.requestId
              ? { ...prev, pendingApproval: null }
              : prev
          )
          break
        case 'question_request':
          setQuestionAnswer('')
          setRun((prev) => (prev ? { ...prev, pendingQuestion: event.request } : prev))
          break
        case 'question_resolved':
          setRun((prev) =>
            prev && prev.pendingQuestion?.requestId === event.requestId
              ? { ...prev, pendingQuestion: null }
              : prev
          )
          break
        case 'plan':
          setRun((prev) => (prev ? { ...prev, steps: event.steps } : prev))
          break
        case 'run_finished':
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
          setStreamText('')
          setReasoningText('')
          runIdRef.current = null
          void refreshAudit()
          void refreshConversations(sessionIdRef.current, conversationIdRef.current || undefined)
          void refreshHistory(sessionIdRef.current, conversationIdRef.current || undefined)
          break
      }
    })
    return () => off()
  }, [refreshAudit, refreshConversations, refreshHistory])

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
  useLayoutEffect(() => {
    setConversations([])
    setConversationId('')
    setHistory([])
    setRun(null)
  }, [sessionId])

  useEffect(() => {
    if (sessionId) void refreshConversations(sessionId)
  }, [sessionId, refreshConversations])

  // Load persisted conversation history when the session or selected conversation changes.
  useEffect(() => {
    if (!run || run.sessionId !== sessionId) {
      void refreshHistory(sessionId, conversationId || undefined)
    }
  }, [sessionId, conversationId, refreshHistory, run])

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
    setSessionId(draftPrompt.sessionId)
    setPrompt(draftPrompt.text)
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

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ block: 'end' })
  }, [streamText, reasoningText, run?.calls.length])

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
    setStarting(true)
    const res = await window.remoteApi.ai.startRun({
      providerId,
      sessionId,
      conversationId: conversationId || undefined,
      prompt,
      analyzeOnly,
      terminalId: sessionId === preferredSessionId ? activeTerminalId ?? undefined : undefined
    })
    setStarting(false)
    if (!mountedRef.current) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    setPrompt('')
    setStreamText('')
    setReasoningText('')
    setRunMessages([])
    if (res.data.conversationId) {
      conversationIdRef.current = res.data.conversationId
      setConversationId(res.data.conversationId)
    }
    runIdRef.current = res.data.runId
    setRun(res.data)
    setView('chat')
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
    if (!window.confirm(t('确认清空该会话的 AI 对话历史？'))) return
    const res = await window.remoteApi.ai.clearHistory(sessionId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    resetFinishedRunView()
    setHistory([])
    setConversations([])
    setConversationId('')
    notify(t('历史已清空'))
    void refreshConversations(sessionId)
  }

  async function createNewConversation(): Promise<void> {
    if (!sessionId) return
    const res = await window.remoteApi.ai.createConversation(sessionId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    resetFinishedRunView()
    setConversations((prev) => [res.data, ...prev.filter((c) => c.id !== res.data.id)])
    setConversationId(res.data.id)
    setHistory([])
  }

  async function deleteCurrentConversation(): Promise<void> {
    if (!sessionId || !conversationId) return
    if (!window.confirm(t('确认删除该对话及其消息？'))) return
    const res = await window.remoteApi.ai.deleteConversation(conversationId)
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    resetFinishedRunView()
    const remaining = conversations.filter((c) => c.id !== conversationId)
    setConversations(remaining)
    const nextId = remaining[0]?.id ?? ''
    setConversationId(nextId)
    setHistory([])
    notify(t('已删除对话'))
    void refreshConversations(sessionId, nextId)
  }

  const selectedSession = sshSessions.find((s) => s.id === sessionId)
  const sessionState = sessionId ? states[sessionId] ?? 'disconnected' : 'disconnected'
  const showingRun = run && (run.sessionId === sessionId || run.status === 'running')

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
          <div className="agent-toolbar">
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
            <button
              type="button"
              className="icon-btn"
              onClick={() => void clearChatHistory()}
              disabled={busy || !sessionId}
              title={t('清空历史')}
            >
              {t('清空历史')}
            </button>
          </div>

          <div className="agent-toolbar agent-conv-bar">
            <select
              className="agent-select"
              value={conversationId}
              onChange={(e) => {
                resetFinishedRunView()
                setConversationId(e.target.value)
              }}
              disabled={busy || !sessionId || conversations.length === 0}
              title={t('历史对话')}
            >
              {conversations.length === 0 ? (
                <option value="">{t('暂无对话')}</option>
              ) : (
                conversations.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title || t('新对话')} ({c.messageCount})
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void createNewConversation()}
              disabled={busy || !sessionId}
              title={t('新建对话')}
            >
              {t('新建对话')}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void deleteCurrentConversation()}
              disabled={busy || !conversationId}
              title={t('删除对话')}
            >
              {t('删除对话')}
            </button>
          </div>
          {!saveHistoryEnabled && (
            <div className="agent-hint agent-history-off">{t('已关闭对话历史保存')}</div>
          )}

          <div className="agent-transcript">
            {!showingRun && history.length > 0 && (
              <div className="agent-history">
                <div className="agent-section-title">{t('对话历史')}</div>
                {history.map((m) => (
                  <div
                    key={m.id}
                    className={`agent-msg ${m.role === 'user' ? 'user' : 'assistant'}`}
                  >
                    <div className="agent-msg-role">
                      {m.role === 'user'
                        ? t('你 · {time}', { time: formatTime(new Date(m.createdAt).getTime()) })
                        : 'Agent'}
                    </div>
                    {m.role === 'assistant' && m.reasoning && (
                      <ReasoningBlock text={m.reasoning} streaming={false} />
                    )}
                    {m.role === 'assistant' ? (
                      <div className="agent-msg-body">
                        <MarkdownView text={m.content} onFillTerminal={onFillTerminal} />
                      </div>
                    ) : (
                      <div className="agent-msg-body">{m.content}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {!showingRun && history.length === 0 && (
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
            {showingRun && run && (
              <>
                <div className="agent-msg user">
                  <div className="agent-msg-role">
                    {t('你 · {time}', { time: formatTime(run.startedAt) })}
                  </div>
                  <div className="agent-msg-body">{run.prompt}</div>
                </div>
                {run.calls.map((call) => (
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
                {run.steps.length > 0 && <PlanView steps={run.steps} />}
                {runMessages.map((m, idx) => (
                  <div key={`run-msg-${idx}`} className="agent-msg assistant">
                    <div className="agent-msg-role">Agent</div>
                    {m.reasoning && <ReasoningBlock text={m.reasoning} streaming={false} />}
                    {m.text && (
                      <div className="agent-msg-body stream">
                        <MarkdownView text={m.text} onFillTerminal={onFillTerminal} />
                      </div>
                    )}
                  </div>
                ))}
                {(reasoningText || streamText) && (
                  <div className="agent-msg assistant">
                    <div className="agent-msg-role">Agent</div>
                    {reasoningText && (
                      <ReasoningBlock text={reasoningText} streaming={run.status === 'running'} />
                    )}
                    {streamText && (
                      <div className="agent-msg-body stream">
                        <MarkdownView text={streamText} onFillTerminal={onFillTerminal} />
                      </div>
                    )}
                  </div>
                )}
                {run.error && <div className="agent-run-error">{run.error}</div>}
                {run.status !== 'running' &&
                  !streamText &&
                  run.error === undefined &&
                  run.calls.length > 0 && (
                    <div className="agent-run-finished">
                      {t('运行结束 · {status}', { status: run.status })}
                    </div>
                  )}
              </>
            )}
            <div ref={streamEndRef} />
          </div>

          {run?.pendingApproval && (
            <div className="agent-approval">
              <div className="agent-approval-head">
                <strong>{t('需要审批')}</strong>
                <span className={`agent-risk risk-${run.pendingApproval.risk}`}>
                  {t('风险 {level}', { level: t(riskLabel[run.pendingApproval.risk]) })}
                </span>
                {run.pendingApproval.sensitive && (
                  <span className="agent-sensitive-badge">
                    {run.pendingApproval.sensitiveKind === 'read'
                      ? t('敏感文件读取，需二次确认')
                      : t('敏感路径，需二次确认')}
                  </span>
                )}
              </div>
              <div className="agent-approval-tool mono">{run.pendingApproval.toolName}</div>
              <pre className="agent-approval-args mono">
                {run.pendingApproval.summary ||
                  JSON.stringify(run.pendingApproval.arguments, null, 2)}
              </pre>
              <div className="agent-approval-reason">{t(run.pendingApproval.reason)}</div>
              <div className="agent-approval-actions">
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => void resolveApproval('rejected')}
                >
                  {t('拒绝')}
                </button>
                <button
                  type="button"
                  className="btn-danger btn-xs"
                  disabled={Boolean(run.pendingApproval.sensitive) && !sensitiveConfirm}
                  onClick={() => void resolveApproval('approved')}
                >
                  {t('允许执行')}
                </button>
              </div>
              {run.pendingApproval.sensitive && (
                <label className="agent-check agent-sensitive-check">
                  <input
                    type="checkbox"
                    checked={sensitiveConfirm}
                    onChange={(e) => setSensitiveConfirm(e.target.checked)}
                  />
                  {run.pendingApproval.sensitiveKind === 'read'
                    ? t('我已确认要读取并发送该敏感文件内容')
                    : t('我已确认要写入该敏感路径')}
                </label>
              )}
            </div>
          )}

          {run?.pendingQuestion && (
            <div className="agent-approval">
              <div className="agent-approval-head">
                <strong>{t('Agent 提问')}</strong>
              </div>
              <div className="agent-approval-reason">{run.pendingQuestion.question}</div>
              {run.pendingQuestion.options.length > 0 && (
                <div className="agent-question-options">
                  {run.pendingQuestion.options.map((opt) => (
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
          )}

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
              placeholder={t(
                '描述你的目标，例如：检查磁盘占用并找出最近写入的大日志文件… (Ctrl+Enter 发送)'
              )}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.code === 'Enter') {
                  e.preventDefault()
                  void sendPrompt()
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
    </aside>
  )
}

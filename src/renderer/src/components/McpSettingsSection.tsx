import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  ConnectionState,
  McpServerStatus,
  McpSessionGrant,
  SessionRecord
} from '@shared/types'
import { t, useLanguage } from '../i18n'

interface McpSettingsSectionProps {
  status: McpServerStatus | null
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  onStatus: (status: McpServerStatus) => void
  onNotice: (text: string, tone?: 'info' | 'error') => void
}

type SnippetTab = 'omp' | 'claude' | 'codex'

const TTL_OPTIONS: Array<{ value: string; minutes: number | null; label: string }> = [
  { value: '30', minutes: 30, label: '30 分钟' },
  { value: '120', minutes: 120, label: '2 小时' },
  { value: '1440', minutes: 1440, label: '24 小时' },
  { value: 'permanent', minutes: null, label: '永久' }
]

function parseTtl(value: string): number | null {
  if (value === 'permanent') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function deriveTtlValue(grant: McpSessionGrant | undefined): string {
  if (!grant || !grant.enabled) return '30'
  if (grant.expiresAt === null) return 'permanent'
  const remainingMs = Date.parse(grant.expiresAt) - Date.now()
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '30'
  const minutes = remainingMs / 60_000
  if (minutes <= 30) return '30'
  if (minutes <= 120) return '120'
  return '1440'
}

function remainingLabel(expiresAt: string | null): string {
  if (expiresAt === null) return t('永久有效')
  const ms = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(ms) || ms <= 0) return t('已过期')
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return t('剩余 {n} 分钟', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('剩余 {n} 小时', { n: hours })
  return t('剩余 {n} 天', { n: Math.floor(hours / 24) })
}

const STATE_LABEL: Record<ConnectionState, string> = {
  disconnected: '未连接',
  connecting: '连接中',
  connected: '已连接',
  'awaiting-hostkey': '待确认指纹'
}

export function McpSettingsSection({
  status,
  sessions,
  states,
  onStatus,
  onNotice
}: McpSettingsSectionProps): React.JSX.Element {
  useLanguage()
  const [enabledDraft, setEnabledDraft] = useState(status?.enabled ?? false)
  const [portDraft, setPortDraft] = useState(String(status?.port ?? 18450))
  const [saving, setSaving] = useState(false)
  const [token, setToken] = useState('')
  const [tokenEndpoint, setTokenEndpoint] = useState('')
  const [tokenError, setTokenError] = useState('')
  const [tokenLoading, setTokenLoading] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('omp')
  const [ttlBySession, setTtlBySession] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!status) return
    setEnabledDraft(status.enabled)
    setPortDraft(String(status.port))
  }, [status?.enabled, status?.port])

  const fetchToken = useCallback(async (): Promise<string | null> => {
    setTokenLoading(true)
    setTokenError('')
    const res = await window.remoteApi.mcp.getToken()
    setTokenLoading(false)
    if (!res.ok) {
      setTokenError(res.error)
      return null
    }
    setToken(res.data.token)
    setTokenEndpoint(res.data.endpoint)
    return res.data.token
  }, [])

  useEffect(() => {
    void fetchToken()
  }, [fetchToken])

  const endpoint =
    status?.endpoint ||
    tokenEndpoint ||
    `http://127.0.0.1:${status?.port ?? (Number(portDraft) || 18450)}/mcp`
  const snippetToken = token || '<TOKEN>'
  const snippets: Record<SnippetTab, string> = {
    omp: `o2ctl mcp mount remote-terminal --url ${endpoint} --token ${snippetToken}`,
    claude: `claude mcp add --transport http remote-terminal ${endpoint} --header "Authorization: Bearer ${snippetToken}"`,
    codex: JSON.stringify(
      {
        mcpServers: {
          'remote-terminal': {
            url: endpoint,
            headers: { Authorization: `Bearer ${snippetToken}` }
          }
        }
      },
      null,
      2
    )
  }

  const copyText = useCallback(
    async (text: string, label: string): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text)
        onNotice(t('已复制{label}', { label }))
      } catch {
        onNotice(t('复制失败，请手动复制'), 'error')
      }
    },
    [onNotice]
  )

  async function handleSave(): Promise<void> {
    const port = Number(portDraft)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      onNotice(t('MCP 监听端口必须在 1024-65535 之间'), 'error')
      return
    }
    setSaving(true)
    const res = await window.remoteApi.mcp.setConfig({ enabled: enabledDraft, port })
    setSaving(false)
    if (!res.ok) {
      onNotice(res.error, 'error')
      return
    }
    onStatus(res.data)
    setTokenEndpoint(res.data.endpoint)
    if (res.data.lastError) {
      onNotice(`${t('MCP 服务启动失败')}：${res.data.lastError}`, 'error')
    } else {
      onNotice(t('MCP 服务配置已保存'))
    }
  }

  async function handleToggleShowToken(): Promise<void> {
    if (!showToken && !token) {
      await fetchToken()
    }
    setShowToken((value) => !value)
  }

  async function handleCopyToken(): Promise<void> {
    const value = token || (await fetchToken()) || ''
    if (!value) {
      onNotice(tokenError || t('MCP Token 不可用'), 'error')
      return
    }
    await copyText(value, 'MCP Token')
  }

  async function handleRegenerateToken(): Promise<void> {
    if (!window.confirm(t('重置 Token 后旧接入配置将立即失效，是否继续？'))) return
    const res = await window.remoteApi.mcp.regenerateToken()
    if (!res.ok) {
      onNotice(res.error, 'error')
      return
    }
    setToken(res.data.token)
    setTokenEndpoint(res.data.endpoint)
    setTokenError('')
    onNotice(t('已重置 MCP Token，旧 Token 已失效'))
  }

  const sshSessions = useMemo(() => sessions.filter((session) => session.type === 'ssh'), [sessions])
  const grantMap = useMemo(() => {
    const map = new Map<string, McpSessionGrant>()
    for (const grant of status?.grants ?? []) map.set(grant.sessionId, grant)
    return map
  }, [status?.grants])

  async function applyGrant(sessionId: string, enabled: boolean, ttl: string): Promise<void> {
    const res = await window.remoteApi.mcp.setGrant({
      sessionId,
      enabled,
      ttlMinutes: enabled ? parseTtl(ttl) : undefined
    })
    if (!res.ok) {
      onNotice(res.error, 'error')
      return
    }
    onStatus(res.data)
    onNotice(enabled ? t('已更新 MCP 会话授权') : t('已撤销该会话的 MCP 授权'))
  }

  async function handleRevokeAll(): Promise<void> {
    if (!window.confirm(t('确认撤销全部 MCP 会话授权？'))) return
    const res = await window.remoteApi.mcp.revokeAllGrants()
    if (!res.ok) {
      onNotice(res.error, 'error')
      return
    }
    onStatus(res.data)
    onNotice(t('已撤销全部 MCP 会话授权'))
  }

  const maskedToken = token ? '•'.repeat(Math.min(64, token.length)) : '••••••••••••••••'
  const running = status?.running === true

  return (
    <div className="mcp-settings">
      <p className="mcp-security-note">
        {t(
          '仅监听本机 127.0.0.1，首版仅开放只读诊断工具，SSH 密码与私钥永不离开客户端，所有调用写入审计日志。'
        )}
      </p>

      <div className="update-section">
        <div className="update-section-head">
          <span className="update-section-title">{t('MCP 服务')}</span>
          <span className={`mcp-state-pill ${running ? 'is-running' : 'is-stopped'}`}>
            {running ? t('运行中') : t('已停止')}
          </span>
        </div>
        <label className="update-toggle">
          <input
            type="checkbox"
            checked={enabledDraft}
            onChange={(e) => setEnabledDraft(e.target.checked)}
          />
          <span>{t('启用本机只读 MCP 服务')}</span>
        </label>
        <div className="mcp-port-row">
          <label>
            {t('监听端口')}
            <input
              type="number"
              min={1024}
              max={65535}
              value={portDraft}
              onChange={(e) => setPortDraft(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn-primary btn-xs"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t('保存中…') : t('保存并应用')}
          </button>
        </div>
        <div className="mcp-status-line mono">
          <span>
            {t('端点')}：{status?.endpoint ?? `http://127.0.0.1:${portDraft}/mcp`}
          </span>
          <span>
            {t('活跃调用')}：{status?.activeCalls ?? 0} · {t('累计调用')}：
            {status?.totalCalls ?? 0}
          </span>
        </div>
        {status?.lastError && (
          <div className="mcp-error-line">
            {t('最近错误')}：{status.lastError}
          </div>
        )}
      </div>

      <div className="update-section">
        <div className="update-section-head">
          <span className="update-section-title">{t('Bearer Token')}</span>
        </div>
        <div className="mcp-token-row">
          <code className="mcp-token-value mono">{showToken ? token || t('读取中…') : maskedToken}</code>
          <div className="mcp-token-actions">
            <button type="button" className="btn-ghost btn-xs" onClick={() => void handleToggleShowToken()}>
              {showToken ? t('隐藏') : t('显示')}
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={() => void handleCopyToken()}>
              {t('复制 Token')}
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={() => void handleRegenerateToken()}>
              {t('重置 Token')}
            </button>
          </div>
        </div>
        {tokenLoading && <div className="mcp-hint">{t('正在读取 Token…')}</div>}
        {tokenError && <div className="mcp-error-line">{tokenError}</div>}
      </div>

      <div className="update-section">
        <div className="update-section-head">
          <span className="update-section-title">{t('一键接入片段')}</span>
        </div>
        <div className="mcp-snippet-tabs">
          {(
            [
              ['omp', 'omp'],
              ['claude', 'Claude Code'],
              ['codex', t('Codex / 通用 JSON')]
            ] as Array<[SnippetTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`mcp-tab ${snippetTab === key ? 'is-active' : ''}`}
              onClick={() => setSnippetTab(key)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="btn-ghost btn-xs mcp-snippet-copy"
            onClick={() => void copyText(snippets[snippetTab], t('接入片段'))}
          >
            {t('复制片段')}
          </button>
        </div>
        <pre className="mcp-snippet mono">{snippets[snippetTab]}</pre>
      </div>

      <div className="update-section">
        <div className="update-section-head">
          <span className="update-section-title">{t('会话授权管理')}</span>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => void handleRevokeAll()}
            disabled={(status?.grants?.length ?? 0) === 0}
          >
            {t('撤销全部授权')}
          </button>
        </div>
        {sshSessions.length === 0 && <div className="mcp-hint">{t('尚未配置 SSH 会话。')}</div>}
        <div className="mcp-grant-list">
          {sshSessions.map((session) => {
            const grant = grantMap.get(session.id)
            const checked = grant?.enabled === true
            const ttlValue = ttlBySession[session.id] ?? deriveTtlValue(grant)
            const state = states[session.id] ?? 'disconnected'
            const jumpName = session.jumpSessionId
              ? sessions.find((item) => item.id === session.jumpSessionId)?.name
              : null
            return (
              <div key={session.id} className="mcp-grant-row">
                <label className="mcp-grant-check">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) =>
                      void applyGrant(session.id, e.target.checked, ttlValue)
                    }
                  />
                  <span className="mcp-grant-name">
                    <strong>{session.name}</strong>
                    <span className="mono">
                      {session.host}:{session.port}
                    </span>
                    <span className={`mcp-grant-state state-${state}`}>
                      {t(STATE_LABEL[state])}
                    </span>
                    {session.jumpSessionId && (
                      <span className="agent-tag">
                        {t('跳板机')}
                        {jumpName ? ` · ${jumpName}` : ''}
                      </span>
                    )}
                  </span>
                </label>
                <div className="mcp-grant-controls">
                  <select
                    value={ttlValue}
                    onChange={(e) => {
                      const next = e.target.value
                      setTtlBySession((prev) => ({ ...prev, [session.id]: next }))
                      if (checked) void applyGrant(session.id, true, next)
                    }}
                  >
                    {TTL_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {t(option.label)}
                      </option>
                    ))}
                  </select>
                  <span className="mcp-grant-remaining">
                    {checked && grant ? remainingLabel(grant.expiresAt) : t('未授权')}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

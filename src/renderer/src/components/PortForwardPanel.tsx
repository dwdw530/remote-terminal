import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  ConnectionState,
  PortForwardRecord,
  PortForwardRuntimeState,
  PortForwardType,
  SessionRecord
} from '@shared/types'
import { t, useLanguage } from '../i18n'

interface PortForwardPanelProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
  hidden?: boolean
}

interface ForwardForm {
  id?: string
  sessionId: string
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: string
  targetHost: string
  targetPort: string
  autoStart: boolean
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`
}

function typeTag(type: PortForwardType): string {
  if (type === 'local') return '-L'
  if (type === 'remote') return '-R'
  return '-D'
}

function describeMapping(rule: PortForwardRecord): string {
  if (rule.type === 'dynamic') return `SOCKS5 ${rule.bindHost}:${rule.bindPort}`
  return `${rule.bindHost}:${rule.bindPort} → ${rule.targetHost}:${rule.targetPort}`
}

function isLoopback(host: string): boolean {
  const value = host.trim().toLowerCase()
  return value === '127.0.0.1' || value === 'localhost' || value === '::1'
}

export function PortForwardPanel({
  sessions,
  states,
  preferredSessionId,
  onClose,
  onNotice,
  hidden = false
}: PortForwardPanelProps): React.JSX.Element {
  useLanguage()
  const sshSessions = useMemo(() => sessions.filter((s) => s.type === 'ssh'), [sessions])
  const [scope, setScope] = useState<'current' | 'all'>(
    preferredSessionId ? 'current' : 'all'
  )
  const [rules, setRules] = useState<PortForwardRecord[]>([])
  const [runtimeStates, setRuntimeStates] = useState<
    Record<string, PortForwardRuntimeState>
  >({})
  const [loading, setLoading] = useState(false)
  const [form, setForm] = useState<ForwardForm | null>(null)
  const [saving, setSaving] = useState(false)

  const defaultSessionId = useMemo(() => {
    if (preferredSessionId && sshSessions.some((s) => s.id === preferredSessionId)) {
      return preferredSessionId
    }
    return sshSessions[0]?.id ?? ''
  }, [preferredSessionId, sshSessions])

  const load = useCallback(async () => {
    if (scope === 'current' && !preferredSessionId) {
      setRules([])
      setRuntimeStates({})
      return
    }
    setLoading(true)
    try {
      const res = await window.remoteApi.portForward.list(
        scope === 'current' ? preferredSessionId ?? undefined : undefined
      )
      if (!res.ok) {
        onNotice?.(res.error, 'error')
        return
      }
      setRules(res.data.rules)
      const map: Record<string, PortForwardRuntimeState> = {}
      for (const state of res.data.states) map[state.ruleId] = state
      setRuntimeStates(map)
    } finally {
      setLoading(false)
    }
  }, [scope, preferredSessionId, onNotice])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const off = window.remoteApi.portForward.onState((state) => {
      setRuntimeStates((prev) => ({ ...prev, [state.ruleId]: state }))
    })
    return () => off()
  }, [])

  const openNew = (): void => {
    setForm({
      sessionId: defaultSessionId,
      name: '',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: '',
      targetHost: '',
      targetPort: '',
      autoStart: false
    })
  }

  const openEdit = (rule: PortForwardRecord): void => {
    setForm({
      id: rule.id,
      sessionId: rule.sessionId,
      name: rule.name,
      type: rule.type,
      bindHost: rule.bindHost,
      bindPort: String(rule.bindPort),
      targetHost: rule.targetHost,
      targetPort: rule.targetPort ? String(rule.targetPort) : '',
      autoStart: rule.autoStart
    })
  }

  async function submitForm(e: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault()
    if (!form) return
    setSaving(true)
    const res = await window.remoteApi.portForward.save({
      id: form.id,
      sessionId: form.sessionId,
      name: form.name,
      type: form.type,
      bindHost: form.bindHost,
      bindPort: Number(form.bindPort),
      targetHost: form.type === 'dynamic' ? '' : form.targetHost,
      targetPort: form.type === 'dynamic' ? 0 : Number(form.targetPort),
      autoStart: form.autoStart
    })
    setSaving(false)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    setForm(null)
    onNotice?.(t('已保存端口转发规则'))
    await load()
  }

  async function handleStart(rule: PortForwardRecord): Promise<void> {
    const res = await window.remoteApi.portForward.start(rule.id)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
    } else {
      setRuntimeStates((prev) => ({ ...prev, [res.data.ruleId]: res.data }))
    }
    await load()
  }

  async function handleStop(rule: PortForwardRecord): Promise<void> {
    const res = await window.remoteApi.portForward.stop(rule.id)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
    } else {
      setRuntimeStates((prev) => ({ ...prev, [res.data.ruleId]: res.data }))
    }
    await load()
  }

  async function handleDelete(rule: PortForwardRecord): Promise<void> {
    const label = rule.name || describeMapping(rule)
    if (!window.confirm(t('确认删除端口转发规则“{name}”？', { name: label }))) return
    const res = await window.remoteApi.portForward.delete(rule.id)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    onNotice?.(t('已删除端口转发规则：{name}', { name: label }))
    await load()
  }

  const sessionName = (id: string): string => {
    const found = sessions.find((s) => s.id === id)
    return found ? found.name : id
  }

  const formNonLoopback = Boolean(form && !isLoopback(form.bindHost))

  return (
    <section
      className={`portforward-drawer${hidden ? ' is-dock-hidden' : ''}`}
      aria-label={t('端口转发')}
    >
      <div className="drawer-header pf-header">
        <div className="drawer-title">{t('端口转发')}</div>
        <div className="eff-scope-toggle pf-scope">
          <button
            type="button"
            className={`eff-tab ${scope === 'current' ? 'is-active' : ''}`}
            onClick={() => setScope('current')}
          >
            {t('当前会话')}
          </button>
          <button
            type="button"
            className={`eff-tab ${scope === 'all' ? 'is-active' : ''}`}
            onClick={() => setScope('all')}
          >
            {t('全部会话')}
          </button>
        </div>
        <button
          type="button"
          className="btn-primary btn-xs"
          onClick={openNew}
          disabled={sshSessions.length === 0}
        >
          {t('+ 新建规则')}
        </button>
        <button type="button" className="icon-btn" onClick={onClose} title={t('关闭')}>
          ×
        </button>
      </div>

      {form && (
        <form className="pf-form" onSubmit={submitForm}>
          <div className="pf-form-grid">
            <label>
              {t('所属会话')}
              <select
                value={form.sessionId}
                onChange={(e) => setForm({ ...form, sessionId: e.target.value })}
                required
              >
                {sshSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.host}:{s.port})
                    {states[s.id] === 'connected' ? ` · ${t('已连接')}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('名称')}
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('例如：数据库隧道')}
              />
            </label>
            <label>
              {t('转发类型')}
              <select
                value={form.type}
                onChange={(e) =>
                  setForm({ ...form, type: e.target.value as PortForwardType })
                }
              >
                <option value="local">{t('本地转发 (-L)')}</option>
                <option value="remote">{t('远程转发 (-R)')}</option>
                <option value="dynamic">{t('动态 SOCKS5 (-D)')}</option>
              </select>
            </label>
            <label>
              {t('监听地址')}
              <input
                className="mono"
                value={form.bindHost}
                onChange={(e) => setForm({ ...form, bindHost: e.target.value })}
                placeholder="127.0.0.1"
                required
              />
            </label>
            <label>
              {t('监听端口')}
              <input
                type="number"
                min={1}
                max={65535}
                value={form.bindPort}
                onChange={(e) => setForm({ ...form, bindPort: e.target.value })}
                required
              />
            </label>
            {form.type !== 'dynamic' && (
              <>
                <label>
                  {t('目标主机')}
                  <input
                    className="mono"
                    value={form.targetHost}
                    onChange={(e) => setForm({ ...form, targetHost: e.target.value })}
                    placeholder="10.0.0.5"
                    required
                  />
                </label>
                <label>
                  {t('目标端口')}
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={form.targetPort}
                    onChange={(e) => setForm({ ...form, targetPort: e.target.value })}
                    required
                  />
                </label>
              </>
            )}
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={form.autoStart}
                onChange={(e) => setForm({ ...form, autoStart: e.target.checked })}
              />
              <span>{t('会话连接后自动启动')}</span>
            </label>
          </div>
          {formNonLoopback && (
            <div className="pf-warn">
              {t('绑定非回环地址将允许局域网/外部访问该转发端口')}
            </div>
          )}
          <div className="pf-form-actions">
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => setForm(null)}
              disabled={saving}
            >
              {t('取消')}
            </button>
            <button type="submit" className="btn-primary btn-xs" disabled={saving}>
              {saving ? t('保存中…') : t('保存规则')}
            </button>
          </div>
        </form>
      )}

      <div className="pf-list">
        {loading && rules.length === 0 ? (
          <div className="pf-empty">{t('加载中…')}</div>
        ) : rules.length === 0 ? (
          <div className="pf-empty">{t('暂无端口转发规则')}</div>
        ) : (
          rules.map((rule) => {
            const state: PortForwardRuntimeState = runtimeStates[rule.id] ?? {
              ruleId: rule.id,
              sessionId: rule.sessionId,
              status: 'stopped',
              activeConnections: 0,
              bytesIn: 0,
              bytesOut: 0,
              error: null,
              startedAt: null
            }
            const busy = state.status === 'starting'
            const running = state.status === 'active'
            const statusText =
              state.status === 'active'
                ? t('运行中')
                : state.status === 'starting'
                  ? t('启动中')
                  : state.status === 'error'
                    ? t('错误')
                    : t('已停止')
            return (
              <div key={rule.id} className={`pf-card status-${state.status}`}>
                <div className="pf-card-top">
                  <span className="pf-type-tag mono">{typeTag(rule.type)}</span>
                  <span className="pf-name">{rule.name || describeMapping(rule)}</span>
                  <span className={`pf-status-badge pf-status-${state.status}`}>
                    {statusText}
                  </span>
                  {rule.autoStart && <span className="pf-auto-tag">{t('连后自启')}</span>}
                </div>
                <div className="pf-card-mapping mono">{describeMapping(rule)}</div>
                <div className="pf-card-meta mono">
                  <span>{sessionName(rule.sessionId)}</span>
                  <span>{t('连接 {count}', { count: state.activeConnections })}</span>
                  <span>
                    ↑ {formatBytes(state.bytesOut)} · ↓ {formatBytes(state.bytesIn)}
                  </span>
                </div>
                {state.error && <div className="pf-card-error">{state.error}</div>}
                <div className="pf-card-actions">
                  {running || busy ? (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => void handleStop(rule)}
                      disabled={busy}
                    >
                      {t('停止')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-primary btn-xs"
                      onClick={() => void handleStart(rule)}
                    >
                      {t('启动')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => openEdit(rule)}
                  >
                    {t('编辑')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs danger"
                    onClick={() => void handleDelete(rule)}
                  >
                    {t('删除')}
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

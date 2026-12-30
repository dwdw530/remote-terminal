import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  CommandHistoryEntry,
  QuickCommandRecord,
  SessionRecord
} from '@shared/types'
import {
  extractCommandPlaceholders,
  renderCommandTemplate
} from '@shared/quickCommand'
import { analyzeSendText, type SendSnapshot } from '@shared/sendGuard'
import { t, useLanguage } from '../i18n'

interface EfficiencyPanelProps {
  sessions: SessionRecord[]
  activeSessionId: string | null
  syncTargetCount: number
  onSend: (
    text: string,
    execute: boolean,
    options?: { snapshot?: SendSnapshot; previewed?: boolean; origin?: string }
  ) => boolean
  captureSendSnapshot: () => SendSnapshot | null
  describeSendTargets: (snapshot: SendSnapshot) => {
    targetCount: number
    hostCount: number
    labels: string[]
    sourceLabel: string
  }
  sendSnapshotStaleReason: (snapshot: SendSnapshot) => string | null
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
  hidden?: boolean
}

interface QuickFormState {
  id?: string
  groupName: string
  name: string
  command: string
  autoEnter: boolean
  sortOrder: string
}

const emptyQuickForm: QuickFormState = {
  groupName: '',
  name: '',
  command: '',
  autoEnter: true,
  sortOrder: '0'
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function renderHighlightedTemplate(template: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const re = /\{\{[a-zA-Z0-9_\u4e00-\u9fa5.-]{1,40}(?::[^{}]*)?\}\}/g
  let last = 0
  let match: RegExpExecArray | null
  let idx = 0
  while ((match = re.exec(template)) !== null) {
    if (match.index > last) nodes.push(template.slice(last, match.index))
    nodes.push(
      <span key={`ph-${idx}`} className="eff-placeholder">
        {match[0]}
      </span>
    )
    idx += 1
    last = match.index + match[0].length
  }
  if (last < template.length) nodes.push(template.slice(last))
  return nodes
}

export function EfficiencyPanel({
  sessions,
  activeSessionId,
  syncTargetCount,
  onSend,
  captureSendSnapshot,
  describeSendTargets,
  sendSnapshotStaleReason,
  onClose,
  onNotice,
  hidden = false
}: EfficiencyPanelProps): React.JSX.Element {
  useLanguage()
  const [tab, setTab] = useState<'quick' | 'history'>('quick')

  const [commands, setCommands] = useState<QuickCommandRecord[]>([])
  const [commandsLoading, setCommandsLoading] = useState(false)
  const [groupFilter, setGroupFilter] = useState('')
  const [commandQuery, setCommandQuery] = useState('')
  const [quickForm, setQuickForm] = useState<QuickFormState | null>(null)
  const [savingQuick, setSavingQuick] = useState(false)

  const [placeholderAction, setPlaceholderAction] = useState<{
    command: QuickCommandRecord
    execute: boolean
    snapshot: SendSnapshot | null
  } | null>(null)
  const [placeholderValues, setPlaceholderValues] = useState<Record<string, string>>({})
  const [placeholderExpanded, setPlaceholderExpanded] = useState(false)

  const [history, setHistory] = useState<CommandHistoryEntry[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyScope, setHistoryScope] = useState<'current' | 'all'>('all')

  const sessionNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of sessions) map.set(s.id, s.name)
    return map
  }, [sessions])

  const loadCommands = useCallback(async () => {
    setCommandsLoading(true)
    try {
      const res = await window.remoteApi.efficiency.listQuickCommands()
      if (res.ok) setCommands(res.data)
      else onNotice?.(res.error, 'error')
    } finally {
      setCommandsLoading(false)
    }
  }, [onNotice])

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true)
    try {
      const res = await window.remoteApi.efficiency.listHistory({
        sessionId:
          historyScope === 'current' && activeSessionId ? activeSessionId : undefined,
        query: historyQuery.trim() || undefined,
        limit: 200
      })
      if (res.ok) setHistory(res.data)
      else onNotice?.(res.error, 'error')
    } finally {
      setHistoryLoading(false)
    }
  }, [activeSessionId, historyQuery, historyScope, onNotice])

  useEffect(() => {
    void loadCommands()
  }, [loadCommands])

  useEffect(() => {
    if (tab === 'history') void loadHistory()
  }, [tab, loadHistory])

  const groups = useMemo(() => {
    const set = new Set<string>()
    for (const c of commands) set.add(c.groupName || '')
    return [...set]
  }, [commands])

  const filteredCommands = useMemo(() => {
    const q = commandQuery.trim().toLowerCase()
    return commands.filter((c) => {
      if (groupFilter === '__none__' && c.groupName) return false
      if (groupFilter && groupFilter !== '__none__' && c.groupName !== groupFilter) return false
      if (!q) return true
      return (
        c.name.toLowerCase().includes(q) ||
        c.command.toLowerCase().includes(q) ||
        c.groupName.toLowerCase().includes(q)
      )
    })
  }, [commands, commandQuery, groupFilter])

  function openPlaceholderModal(command: QuickCommandRecord, execute: boolean): void {
    const placeholders = extractCommandPlaceholders(command.command)
    if (placeholders.length === 0) {
      onSend(command.command, execute, { origin: 'quick-command' })
      return
    }
    const values: Record<string, string> = {}
    for (const p of placeholders) values[p.key] = p.defaultValue ?? ''
    setPlaceholderValues(values)
    setPlaceholderExpanded(false)
    setPlaceholderAction({ command, execute, snapshot: captureSendSnapshot() })
  }

  const placeholderPreview = useMemo(() => {
    if (!placeholderAction) return { text: '', error: '' }
    try {
      return {
        text: renderCommandTemplate(placeholderAction.command.command, placeholderValues),
        error: ''
      }
    } catch (err) {
      return { text: '', error: err instanceof Error ? err.message : String(err) }
    }
  }, [placeholderAction, placeholderValues])

  const placeholderFields = useMemo(() => {
    if (!placeholderAction) return []
    return extractCommandPlaceholders(placeholderAction.command.command)
  }, [placeholderAction])

  const placeholderAnalysis = useMemo(() => {
    if (!placeholderAction || placeholderPreview.error) return null
    return analyzeSendText(placeholderPreview.text)
  }, [placeholderAction, placeholderPreview])

  const placeholderSummary = useMemo(() => {
    if (!placeholderAction?.snapshot) return null
    return describeSendTargets(placeholderAction.snapshot)
  }, [placeholderAction, describeSendTargets])

  const placeholderStale = placeholderAction?.snapshot
    ? sendSnapshotStaleReason(placeholderAction.snapshot)
    : null

  async function handleSaveQuick(): Promise<void> {
    if (!quickForm || savingQuick) return
    setSavingQuick(true)
    try {
      const sortOrder = Number(quickForm.sortOrder)
      const res = await window.remoteApi.efficiency.saveQuickCommand({
        id: quickForm.id,
        groupName: quickForm.groupName,
        name: quickForm.name,
        command: quickForm.command,
        autoEnter: quickForm.autoEnter,
        sortOrder: Number.isFinite(sortOrder) ? Math.trunc(sortOrder) : 0
      })
      if (!res.ok) {
        onNotice?.(res.error, 'error')
        return
      }
      setQuickForm(null)
      await loadCommands()
    } finally {
      setSavingQuick(false)
    }
  }

  async function handleDeleteQuick(command: QuickCommandRecord): Promise<void> {
    if (!window.confirm(t('确认删除快捷命令“{name}”？', { name: command.name }))) return
    const res = await window.remoteApi.efficiency.deleteQuickCommand(command.id)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    await loadCommands()
  }

  async function handleDeleteHistory(entry: CommandHistoryEntry): Promise<void> {
    const res = await window.remoteApi.efficiency.deleteHistory(entry.id)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    await loadHistory()
  }

  async function handleClearHistory(): Promise<void> {
    const currentOnly = historyScope === 'current' && activeSessionId
    const prompt = currentOnly
      ? t('确认清空当前会话的命令历史？')
      : t('确认清空全部命令历史？')
    if (!window.confirm(prompt)) return
    const res = await window.remoteApi.efficiency.clearHistory(currentOnly ? activeSessionId : null)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    await loadHistory()
  }

  async function handleCopy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      onNotice?.(t('已复制到剪贴板'))
    } catch {
      onNotice?.(t('复制失败'), 'error')
    }
  }

  return (
    <section
      className={`efficiency-drawer${hidden ? ' is-dock-hidden' : ''}`}
      aria-label={t('效率工具')}
    >
      <header className="drawer-header">
        <div className="drawer-title">
          <strong>{t('效率工具')}</strong>
          <div className="eff-tabs">
            <button
              type="button"
              className={`eff-tab ${tab === 'quick' ? 'is-active' : ''}`}
              onClick={() => setTab('quick')}
            >
              {t('快捷命令')}
            </button>
            <button
              type="button"
              className={`eff-tab ${tab === 'history' ? 'is-active' : ''}`}
              onClick={() => setTab('history')}
            >
              {t('命令历史')}
            </button>
          </div>
          {syncTargetCount > 1 && (
            <span className="eff-sync-hint">
              {t('同步输入已开启：将发送到 {count} 个终端', { count: syncTargetCount })}
            </span>
          )}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title={t('收起效率面板')}>
          ×
        </button>
      </header>

      {tab === 'quick' && (
        <div className="eff-body">
          <div className="eff-toolbar">
            <select
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              className="eff-select"
              title={t('按分组筛选')}
            >
              <option value="">{t('全部分组')}</option>
              <option value="__none__">{t('未分组')}</option>
              {groups
                .filter((g) => g)
                .map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
            </select>
            <input
              className="eff-search"
              value={commandQuery}
              onChange={(e) => setCommandQuery(e.target.value)}
              placeholder={t('搜索快捷命令名称或内容…')}
            />
            <button
              type="button"
              className="btn-primary btn-xs"
              onClick={() => setQuickForm({ ...emptyQuickForm })}
            >
              {t('新建快捷命令')}
            </button>
          </div>

          <div className="eff-list">
            {commandsLoading && <div className="eff-empty">{t('加载中…')}</div>}
            {!commandsLoading && filteredCommands.length === 0 && (
              <div className="eff-empty">{t('暂无快捷命令，点击“新建快捷命令”添加。')}</div>
            )}
            {filteredCommands.map((command) => (
              <div key={command.id} className="eff-card">
                <div className="eff-card-main">
                  <div className="eff-card-head">
                    <strong className="eff-card-name">{command.name}</strong>
                    {command.groupName && (
                      <span className="eff-group-tag">{command.groupName}</span>
                    )}
                    <span className="eff-auto-tag">
                      {command.autoEnter ? t('直接执行') : t('仅填入')}
                    </span>
                  </div>
                  <code className="eff-command-preview">
                    {renderHighlightedTemplate(command.command)}
                  </code>
                </div>
                <div className="eff-card-actions">
                  <button
                    type="button"
                    className={`btn-xs ${command.autoEnter ? 'btn-ghost' : 'btn-primary'}`}
                    onClick={() => openPlaceholderModal(command, false)}
                  >
                    {t('填入终端')}
                  </button>
                  <button
                    type="button"
                    className={`btn-xs ${command.autoEnter ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => openPlaceholderModal(command, true)}
                  >
                    {t('直接执行')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() =>
                      setQuickForm({
                        id: command.id,
                        groupName: command.groupName,
                        name: command.name,
                        command: command.command,
                        autoEnter: command.autoEnter,
                        sortOrder: String(command.sortOrder)
                      })
                    }
                  >
                    {t('编辑')}
                  </button>
                  <button
                    type="button"
                    className="btn-danger btn-xs"
                    onClick={() => void handleDeleteQuick(command)}
                  >
                    {t('删除')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'history' && (
        <div className="eff-body">
          <div className="eff-toolbar">
            <input
              className="eff-search"
              value={historyQuery}
              onChange={(e) => setHistoryQuery(e.target.value)}
              placeholder={t('搜索命令历史…')}
            />
            <div className="eff-scope-toggle">
              <button
                type="button"
                className={`toggle-chip ${historyScope === 'current' ? 'on' : ''}`}
                disabled={!activeSessionId}
                onClick={() => setHistoryScope('current')}
              >
                {t('仅当前会话')}
              </button>
              <button
                type="button"
                className={`toggle-chip ${historyScope === 'all' ? 'on' : ''}`}
                onClick={() => setHistoryScope('all')}
              >
                {t('全部会话')}
              </button>
            </div>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => void loadHistory()}
            >
              {t('刷新')}
            </button>
            <button
              type="button"
              className="btn-danger btn-xs"
              onClick={() => void handleClearHistory()}
            >
              {t('清空历史')}
            </button>
          </div>
          <div className="eff-list">
            {historyLoading && <div className="eff-empty">{t('加载中…')}</div>}
            {!historyLoading && history.length === 0 && (
              <div className="eff-empty">{t('暂无命令历史。')}</div>
            )}
            {history.map((entry) => (
              <div key={entry.id} className="eff-card">
                <div className="eff-card-main">
                  <code className="eff-command-preview">{entry.command}</code>
                  <div className="eff-history-meta">
                    <span>{formatTime(entry.executedAt)}</span>
                    <span>
                      {entry.sessionId
                        ? sessionNameMap.get(entry.sessionId) ?? entry.sessionId
                        : t('未知会话')}
                    </span>
                  </div>
                </div>
                <div className="eff-card-actions">
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => void handleCopy(entry.command)}
                  >
                    {t('复制')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => onSend(entry.command, false, { origin: 'history' })}
                  >
                    {t('填入终端')}
                  </button>
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => {
                      if (onSend(entry.command, true, { origin: 'history' })) void loadHistory()
                    }}
                  >
                    {t('重新执行')}
                  </button>
                  <button
                    type="button"
                    className="btn-danger btn-xs"
                    onClick={() => void handleDeleteHistory(entry)}
                  >
                    {t('删除')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {quickForm && (
        <div className="modal-backdrop eff-modal-backdrop" onMouseDown={() => setQuickForm(null)}>
          <div className="modal eff-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{quickForm.id ? t('编辑快捷命令') : t('新建快捷命令')}</h2>
              <button type="button" className="icon-btn" onClick={() => setQuickForm(null)}>
                ×
              </button>
            </div>
            <div className="modal-form">
              <div className="form-grid">
                <label>
                  {t('名称')}
                  <input
                    value={quickForm.name}
                    maxLength={100}
                    onChange={(e) => setQuickForm({ ...quickForm, name: e.target.value })}
                  />
                </label>
                <label>
                  {t('分组')}
                  <input
                    value={quickForm.groupName}
                    maxLength={60}
                    onChange={(e) => setQuickForm({ ...quickForm, groupName: e.target.value })}
                  />
                </label>
                <label className="span-2">
                  {t('命令模板（支持 {{param}} 与 {{param:默认值}}）')}
                  <textarea
                    value={quickForm.command}
                    rows={4}
                    maxLength={4000}
                    onChange={(e) => setQuickForm({ ...quickForm, command: e.target.value })}
                  />
                </label>
                <label>
                  {t('排序值')}
                  <input
                    value={quickForm.sortOrder}
                    inputMode="numeric"
                    onChange={(e) => setQuickForm({ ...quickForm, sortOrder: e.target.value })}
                  />
                </label>
                <label className="eff-check-label">
                  <input
                    type="checkbox"
                    checked={quickForm.autoEnter}
                    onChange={(e) =>
                      setQuickForm({ ...quickForm, autoEnter: e.target.checked })
                    }
                  />
                  <span>{t('执行时自动回车')}</span>
                </label>
              </div>
              <div className="modal-actions">
                <button type="button" className="btn-ghost" onClick={() => setQuickForm(null)}>
                  {t('取消')}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={savingQuick}
                  onClick={() => void handleSaveQuick()}
                >
                  {t('保存')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {placeholderAction && (
        <div
          className="modal-backdrop eff-modal-backdrop"
          onMouseDown={() => setPlaceholderAction(null)}
        >
          <div className="modal eff-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{placeholderAction.command.name}</h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPlaceholderAction(null)}
              >
                ×
              </button>
            </div>
            <div className="modal-form">
              <div className="form-grid">
                {placeholderFields.map((field) => (
                  <label key={field.key}>
                    {field.key}
                    <input
                      value={placeholderValues[field.key] ?? ''}
                      placeholder={field.defaultValue ?? ''}
                      onChange={(e) =>
                        setPlaceholderValues((prev) => ({
                          ...prev,
                          [field.key]: e.target.value
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
              <div className="eff-target-summary" data-testid="eff-target-summary">
                {placeholderSummary ? (
                  <>
                    <strong>
                      {t('将发送到 {hosts} 台主机的 {targets} 个终端。', {
                        hosts: placeholderSummary.hostCount,
                        targets: placeholderSummary.targetCount
                      })}
                    </strong>
                    <div className="eff-target-list" data-testid="eff-target-list">
                      {placeholderSummary.labels.join('　')}
                    </div>
                  </>
                ) : (
                  <span className="eff-target-missing">{t('当前没有已连接的终端，连接后才能发送。')}</span>
                )}
              </div>
              {placeholderStale && (
                <div className="send-preview-stale" role="alert" data-testid="eff-send-stale">
                  {t('原确认已失效：{reason}。请取消并重新选择。', { reason: placeholderStale })}
                </div>
              )}
              {placeholderAnalysis && (
                <ul className="send-preview-warnings eff-send-warnings" role="alert">
                  {(placeholderAction.execute || placeholderAnalysis.trailingNewline) && (
                    <li>{t('内容末尾有换行，粘贴后可能立即执行。')}</li>
                  )}
                  {placeholderAnalysis.hasNewline && !placeholderAnalysis.trailingNewline && (
                    <li>{t('内容包含换行，可能分多行执行。')}</li>
                  )}
                  {placeholderAnalysis.hasAbnormalControls && (
                    <li>{t('内容包含控制字符，发送后可能触发终端动作。')}</li>
                  )}
                  {placeholderAnalysis.oversized && (
                    <li>
                      {t('内容超过 5 KiB（{bytes} 字节），请确认内容。', {
                        bytes: placeholderAnalysis.bytes
                      })}
                    </li>
                  )}
                  {placeholderAnalysis.sensitive && (
                    <li>{t('内容可能包含敏感信息；预览仅在本机暂存，不写入历史、审计正文或发送给模型。')}</li>
                  )}
                </ul>
              )}
              <div className="eff-preview-box">
                <div className="eff-preview-label">
                  <span>{t('最终命令预览')}</span>
                  {placeholderAnalysis?.sensitive && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => setPlaceholderExpanded((v) => !v)}
                    >
                      {placeholderExpanded ? t('折叠内容') : t('显示内容')}
                    </button>
                  )}
                </div>
                {placeholderAnalysis?.sensitive && !placeholderExpanded ? (
                  <div className="send-preview-collapsed">
                    <span>{t('敏感内容已折叠')}</span>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => setPlaceholderExpanded(true)}
                    >
                      {t('显示内容')}
                    </button>
                  </div>
                ) : (
                  <code className="eff-preview-command">
                    {placeholderPreview.error
                      ? t(placeholderPreview.error)
                      : placeholderPreview.text}
                  </code>
                )}
              </div>
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setPlaceholderAction(null)}
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  data-testid="eff-placeholder-send"
                  disabled={
                    Boolean(placeholderPreview.error) ||
                    !placeholderAction.snapshot ||
                    Boolean(placeholderStale)
                  }
                  onClick={() => {
                    if (!placeholderPreview.text) return
                    const ok = onSend(placeholderPreview.text, placeholderAction.execute, {
                      snapshot: placeholderAction.snapshot ?? undefined,
                      previewed: Boolean(placeholderAction.snapshot),
                      origin: 'template'
                    })
                    if (ok) setPlaceholderAction(null)
                  }}
                >
                  {placeholderAction.execute ? t('发送并回车') : t('填入终端')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

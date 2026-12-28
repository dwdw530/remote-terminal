import { useEffect, useMemo, useRef, useState } from 'react'
import type { QuickCommandRecord, SessionRecord } from '@shared/types'
import {
  extractCommandPlaceholders,
  renderCommandTemplate
} from '@shared/quickCommand'
import {
  actionDescription,
  actionLabel,
  actionScopeLabel,
  actionSearchText,
  type AppActionDef
} from '../workspace/appActions'
import {
  filterQuickFindItems,
  type QuickFindCategory,
  type QuickFindItemLike
} from '../workspace/quickFind'
import { getLanguage, t, useLanguage } from '../i18n'

export interface QuickFindPaneEntry {
  tabId: string
  paneId: string
  session: SessionRecord
  groupPath: string
  tabTitle: string
  paneNumber: number
  status: string
}

export interface QuickFindSessionEntry {
  session: SessionRecord
  groupPath: string
}

export interface QuickFindActionEntry {
  action: AppActionDef
  disabledReason: string | null
}

interface QuickFindModalProps {
  panes: QuickFindPaneEntry[]
  sessions: QuickFindSessionEntry[]
  actions: QuickFindActionEntry[]
  activeSendSummary: { targetCount: number; hostCount: number; labels: string[] } | null
  loadCommands: () => Promise<QuickCommandRecord[]>
  onSwitchPane: (tabId: string, paneId: string) => void
  onOpenSession: (session: SessionRecord) => void
  onRunAction: (actionId: string) => void
  onSendCommand: (text: string, execute: boolean) => boolean
  onNotice: (text: string, tone?: 'info' | 'error') => void
  onClose: () => void
}

interface CommandEditorState {
  id: string
  template: string
  values: Record<string, string>
}

interface PaneItem extends QuickFindItemLike {
  kind: 'pane'
  entry: QuickFindPaneEntry
}
interface SessionItem extends QuickFindItemLike {
  kind: 'session'
  entry: QuickFindSessionEntry
}
interface ActionItem extends QuickFindItemLike {
  kind: 'action'
  entry: QuickFindActionEntry
}
interface CommandItem extends QuickFindItemLike {
  kind: 'command'
  entry: QuickCommandRecord
}
type FindItem = PaneItem | SessionItem | ActionItem | CommandItem

const CATEGORY_LABELS: Record<QuickFindCategory, { zh: string; en: string }> = {
  all: { zh: '全部', en: 'All' },
  panes: { zh: '已打开窗格', en: 'Open panes' },
  sessions: { zh: '已保存会话', en: 'Saved sessions' },
  actions: { zh: '操作与快捷键', en: 'Actions & shortcuts' },
  commands: { zh: '快捷命令', en: 'Quick commands' }
}

function statusText(status: string, lang: 'zh' | 'en'): string {
  const map: Record<string, { zh: string; en: string }> = {
    idle: { zh: '准备就绪', en: 'Ready' },
    pending: { zh: '待连接', en: 'Pending connection' },
    connecting: { zh: '正在连接…', en: 'Connecting…' },
    connected: { zh: '已连接', en: 'Connected' },
    disconnected: { zh: '已断开', en: 'Disconnected' },
    error: { zh: '连接失败', en: 'Connection failed' }
  }
  const item = map[status] ?? map.idle
  return lang === 'en' ? item.en : item.zh
}

export function QuickFindModal({
  panes,
  sessions,
  actions,
  activeSendSummary,
  loadCommands,
  onSwitchPane,
  onOpenSession,
  onRunAction,
  onSendCommand,
  onNotice,
  onClose
}: QuickFindModalProps): React.JSX.Element {
  useLanguage()
  const lang = getLanguage()
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<QuickFindCategory>('all')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [commands, setCommands] = useState<QuickCommandRecord[]>([])
  const [commandsLoading, setCommandsLoading] = useState(false)
  const [commandsLoaded, setCommandsLoaded] = useState(false)
  const [commandEditor, setCommandEditor] = useState<CommandEditorState | null>(null)
  const [connectFocusToken, setConnectFocusToken] = useState(0)

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const connectRef = useRef<HTMLButtonElement | null>(null)
  const templateRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => {
      cancelAnimationFrame(id)
      const previous = previousFocusRef.current
      if (previous && previous.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    if (category !== 'commands' || commandsLoaded || commandsLoading) return
    let cancelled = false
    setCommandsLoading(true)
    void loadCommands()
      .then((list) => {
        if (cancelled) return
        setCommands(list)
        setCommandsLoaded(true)
      })
      .catch(() => {
        if (!cancelled) {
          setCommands([])
          setCommandsLoaded(true)
        }
      })
      .finally(() => {
        if (!cancelled) setCommandsLoading(false)
      })
    return () => {
      cancelled = true
    }
    // commandsLoading is intentionally excluded: setting it inside this effect
    // must not re-run the effect and cancel its own in-flight request.
  }, [category, commandsLoaded, loadCommands])

  const items = useMemo<FindItem[]>(() => {
    const list: FindItem[] = []
    for (const entry of panes) {
      const session = entry.session
      const hostLine = `${session.username || '-'}@${session.host}:${session.port}`
      const title = session.name
      const subtitleParts = [
        entry.groupPath,
        entry.tabTitle,
        t('窗格 {n}', { n: entry.paneNumber }),
        statusText(entry.status, lang)
      ].filter(Boolean)
      list.push({
        id: `pane:${entry.paneId}`,
        kind: 'pane',
        title,
        subtitle: subtitleParts.join(' · '),
        detail: hostLine,
        searchText: [
          title,
          hostLine,
          session.host,
          session.username || '',
          entry.groupPath,
          entry.tabTitle,
          `窗格 ${entry.paneNumber}`,
          `pane ${entry.paneNumber}`,
          statusText(entry.status, 'zh'),
          statusText(entry.status, 'en'),
          '已打开窗格 pane open'
        ].join(' '),
        entry
      })
    }
    for (const entry of sessions) {
      const session = entry.session
      const hostLine =
        session.type === 'ssh'
          ? `${session.username || '-'}@${session.host}:${session.port}`
          : `${session.host}:${session.port}`
      list.push({
        id: `session:${session.id}`,
        kind: 'session',
        title: session.name,
        subtitle: [session.type.toUpperCase(), hostLine, entry.groupPath]
          .filter(Boolean)
          .join(' · '),
        detail: hostLine,
        searchText: [
          session.name,
          session.host,
          session.username || '',
          String(session.port),
          session.type,
          entry.groupPath,
          session.note || '',
          '会话 已保存 session saved'
        ].join(' '),
        entry
      })
    }
    for (const entry of actions) {
      const action = entry.action
      const keys = action.keys || t('无快捷键')
      list.push({
        id: `action:${action.id}`,
        kind: 'action',
        title: actionLabel(action, lang),
        subtitle: `${keys} · ${actionScopeLabel(action.scope, lang)}`,
        detail: actionDescription(action, lang),
        searchText: actionSearchText(action),
        entry
      })
    }
    for (const command of commands) {
      list.push({
        id: `command:${command.id}`,
        kind: 'command',
        title: command.name,
        subtitle: command.command,
        detail: command.groupName,
        searchText: [
          command.name,
          command.command,
          command.groupName,
          '快捷命令 命令 command quick'
        ].join(' '),
        entry: command
      })
    }
    return list
  }, [panes, sessions, actions, commands, lang])

  const filtered = useMemo(
    () => filterQuickFindItems(items, query, category),
    [items, query, category]
  )

  useEffect(() => {
    setSelectedIndex(0)
  }, [query, category, commands])

  useEffect(() => {
    if (selectedIndex >= filtered.length) {
      setSelectedIndex(filtered.length === 0 ? 0 : filtered.length - 1)
    }
  }, [filtered.length, selectedIndex])

  useEffect(() => {
    if (connectFocusToken > 0) connectRef.current?.focus()
  }, [connectFocusToken])

  const selected = filtered[selectedIndex] ?? null

  useEffect(() => {
    if (!selected) return
    if (selected.kind === 'command') {
      if (!commandEditor || commandEditor.id !== selected.entry.id) {
        setCommandEditor({
          id: selected.entry.id,
          template: selected.entry.command,
          values: Object.fromEntries(
            extractCommandPlaceholders(selected.entry.command).map((p) => [
              p.key,
              p.defaultValue ?? ''
            ])
          )
        })
      }
    }
    // Only reset when the selected command identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id])

  function runPrimary(item: FindItem | null): void {
    if (!item) return
    if (item.kind === 'pane') {
      onSwitchPane(item.entry.tabId, item.entry.paneId)
      onClose()
      return
    }
    if (item.kind === 'session') {
      setConnectFocusToken((n) => n + 1)
      return
    }
    if (item.kind === 'action') {
      if (item.entry.disabledReason) {
        onNotice(item.entry.disabledReason, 'error')
        return
      }
      onRunAction(item.entry.action.id)
      onClose()
      return
    }
    if (item.kind === 'command') {
      setCommandEditor({
        id: item.entry.id,
        template: item.entry.command,
        values: Object.fromEntries(
          extractCommandPlaceholders(item.entry.command).map((p) => [
            p.key,
            p.defaultValue ?? ''
          ])
        )
      })
      requestAnimationFrame(() => templateRef.current?.focus())
    }
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filtered.length > 0) setSelectedIndex((i) => Math.min(filtered.length - 1, i + 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length > 0) setSelectedIndex((i) => Math.max(0, i - 1))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      runPrimary(selected)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  function handleDialogKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape') {
      if (composingRef.current) return
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'Tab') {
      const root = dialogRef.current
      if (!root) return
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (e.shiftKey) {
        if (active === first || !root.contains(active)) {
          e.preventDefault()
          last.focus()
        }
      } else if (active === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  useEffect(() => {
    if (!selected || !listRef.current) return
    const row = listRef.current.querySelector<HTMLElement>(
      `[data-quick-find-index="${selectedIndex}"]`
    )
    row?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex, selected])

  const placeholderFields = useMemo(
    () =>
      commandEditor ? extractCommandPlaceholders(commandEditor.template) : [],
    [commandEditor]
  )
  const commandPreview = useMemo(() => {
    if (!commandEditor) return { text: '', error: '' }
    try {
      return {
        text: renderCommandTemplate(commandEditor.template, commandEditor.values),
        error: ''
      }
    } catch (err) {
      return { text: '', error: err instanceof Error ? err.message : String(err) }
    }
  }, [commandEditor])

  const selectedPane = selected?.kind === 'pane' ? selected.entry : null
  const selectedSession = selected?.kind === 'session' ? selected.entry : null
  const selectedAction = selected?.kind === 'action' ? selected.entry : null
  const selectedCommand = selected?.kind === 'command' ? selected.entry : null

  return (
    <div
      className="modal-backdrop quick-find-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="modal quick-find-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-find-title"
        data-testid="quick-find-modal"
        onKeyDown={handleDialogKeyDown}
      >
        <div className="quick-find-head">
          <h2 id="quick-find-title">{t('快速查找')}</h2>
          <button
            type="button"
            className="icon-btn"
            title={t('关闭 (Esc)')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="quick-find-search-row">
          <span className="quick-find-search-icon" aria-hidden="true">
            ⌕
          </span>
          <input
            ref={inputRef}
            className="quick-find-input"
            data-testid="quick-find-input"
            value={query}
            placeholder={t('搜索已打开窗格、已保存会话、操作与快捷键…')}
            aria-label={t('快速查找')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
          />
        </div>
        <div className="quick-find-categories" role="tablist" aria-label={t('搜索类别')}>
          {(Object.keys(CATEGORY_LABELS) as QuickFindCategory[]).map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              className={`quick-find-category ${category === cat ? 'is-active' : ''}`}
              data-testid={`quick-find-category-${cat}`}
              onClick={() => setCategory(cat)}
            >
              {lang === 'en' ? CATEGORY_LABELS[cat].en : CATEGORY_LABELS[cat].zh}
            </button>
          ))}
        </div>

        <div className="quick-find-body">
          <div className="quick-find-results" ref={listRef} role="listbox">
            {category === 'commands' && commandsLoading && (
              <div className="quick-find-empty">{t('正在读取快捷命令…')}</div>
            )}
            {!commandsLoading && filtered.length === 0 && (
              <div className="quick-find-empty" data-testid="quick-find-empty">
                {t('没有匹配结果')}
              </div>
            )}
            {filtered.map((item, index) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={index === selectedIndex}
                className={`quick-find-result is-${item.kind} ${index === selectedIndex ? 'is-selected' : ''}`}
                data-testid="quick-find-result"
                data-kind={item.kind}
                data-id={item.id}
                data-quick-find-index={index}
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={() => {
                  setSelectedIndex(index)
                  runPrimary(item)
                }}
              >
                <span className={`quick-find-kind is-${item.kind}`}>
                  {item.kind === 'pane'
                    ? t('窗格')
                    : item.kind === 'session'
                      ? t('会话')
                      : item.kind === 'action'
                        ? t('操作')
                        : t('命令')}
                </span>
                <span className="quick-find-result-main">
                  <strong className="quick-find-result-title">{item.title}</strong>
                  <span className="quick-find-result-sub">{item.subtitle}</span>
                </span>
              </button>
            ))}
          </div>

          <div className="quick-find-detail" data-testid="quick-find-detail">
            {!selected && <div className="quick-find-empty">{t('使用方向键选择结果，Enter 打开，Esc 关闭。')}</div>}
            {selectedPane && (
              <div className="quick-find-detail-pane">
                <h3>{selectedPane.session.name}</h3>
                <div className="quick-find-kv mono">
                  <span>{t('地址')}</span>
                  <strong>
                    {selectedPane.session.type === 'ssh'
                      ? `${selectedPane.session.username || '-'}@${selectedPane.session.host}:${selectedPane.session.port}`
                      : `${selectedPane.session.host}:${selectedPane.session.port}`}
                  </strong>
                  <span>{t('分组')}</span>
                  <strong>{selectedPane.groupPath || t('未分组')}</strong>
                  <span>{t('位置')}</span>
                  <strong>
                    {selectedPane.tabTitle} · {t('窗格 {n}', { n: selectedPane.paneNumber })}
                  </strong>
                  <span>{t('状态')}</span>
                  <strong>{statusText(selectedPane.status, lang)}</strong>
                </div>
                <div className="quick-find-detail-actions">
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    data-testid="quick-find-switch-pane"
                    onClick={() => {
                      onSwitchPane(selectedPane.tabId, selectedPane.paneId)
                      onClose()
                    }}
                  >
                    {t('切换到此窗格')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    data-testid="quick-find-open-another"
                    onClick={() => {
                      onOpenSession(selectedPane.session)
                      onClose()
                    }}
                  >
                    {t('另开连接')}
                  </button>
                </div>
                <p className="quick-find-hint">
                  {t('切换不会新建 SSH 连接；“另开连接”才会新建。')}
                </p>
              </div>
            )}
            {selectedSession && (
              <div className="quick-find-detail-session">
                <h3>{selectedSession.session.name}</h3>
                <div className="quick-find-kv mono">
                  <span>{t('协议')}</span>
                  <strong>{selectedSession.session.type.toUpperCase()}</strong>
                  <span>{t('地址')}</span>
                  <strong>
                    {selectedSession.session.type === 'ssh'
                      ? `${selectedSession.session.username || '-'}@${selectedSession.session.host}:${selectedSession.session.port}`
                      : `${selectedSession.session.host}:${selectedSession.session.port}`}
                  </strong>
                  <span>{t('分组')}</span>
                  <strong>{selectedSession.groupPath || t('未分组')}</strong>
                  {selectedSession.session.note && (
                    <>
                      <span>{t('备注')}</span>
                      <strong>{selectedSession.session.note}</strong>
                    </>
                  )}
                </div>
                <div className="quick-find-detail-actions">
                  <button
                    ref={connectRef}
                    type="button"
                    className="btn-primary btn-xs"
                    data-testid="quick-find-connect-session"
                    onClick={() => {
                      onOpenSession(selectedSession.session)
                      onClose()
                    }}
                  >
                    {selectedSession.session.type === 'rdp'
                      ? t('启动 RDP')
                      : t('连接')}
                  </button>
                </div>
                <p className="quick-find-hint">
                  {t('查找与预览不会连接主机；明确点击“连接”才会建立连接。')}
                </p>
              </div>
            )}
            {selectedAction && (
              <div className="quick-find-detail-action">
                <h3>{actionLabel(selectedAction.action, lang)}</h3>
                <div className="quick-find-action-meta">
                  <kbd>{selectedAction.action.keys || t('无快捷键')}</kbd>
                  <span>{actionScopeLabel(selectedAction.action.scope, lang)}</span>
                </div>
                <p className="quick-find-action-desc">
                  {actionDescription(selectedAction.action, lang)}
                </p>
                {selectedAction.disabledReason && (
                  <p className="quick-find-disabled" role="alert" data-testid="quick-find-disabled">
                    {t('当前不可用：{reason}', { reason: selectedAction.disabledReason })}
                  </p>
                )}
                <div className="quick-find-detail-actions">
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    disabled={Boolean(selectedAction.disabledReason)}
                    data-testid="quick-find-action-run"
                    onClick={() => runPrimary(selected)}
                  >
                    {t('打开')}
                  </button>
                </div>
              </div>
            )}
            {selectedCommand && (
              <div className="quick-find-detail-command">
                <h3>{selectedCommand.name}</h3>
                {commandEditor?.id === selectedCommand.id ? (
                  <>
                    {placeholderFields.length > 0 && (
                      <div className="quick-find-command-fields">
                        {placeholderFields.map((field) => (
                          <label key={field.key}>
                            {field.key}
                            <input
                              value={commandEditor.values[field.key] ?? ''}
                              placeholder={field.defaultValue ?? ''}
                              onChange={(e) =>
                                setCommandEditor((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        values: { ...prev.values, [field.key]: e.target.value }
                                      }
                                    : prev
                                )
                              }
                            />
                          </label>
                        ))}
                      </div>
                    )}
                    <label className="quick-find-command-template-label">
                      {t('命令内容（本地编辑不会发送到远端）')}
                      <textarea
                        ref={templateRef}
                        className="quick-find-command-template mono"
                        data-testid="quick-find-command-template"
                        rows={3}
                        value={commandEditor.template}
                        onChange={(e) =>
                          setCommandEditor((prev) =>
                            prev ? { ...prev, template: e.target.value } : prev
                          )
                        }
                      />
                    </label>
                    <div className="quick-find-command-preview-box">
                      <span>{t('最终命令预览')}</span>
                      <code data-testid="quick-find-command-preview">
                        {commandPreview.error
                          ? t(commandPreview.error)
                          : commandPreview.text}
                      </code>
                    </div>
                    <div className="quick-find-target-hint" data-testid="quick-find-target-hint">
                      {activeSendSummary
                        ? t('将发送到 {hosts} 台主机的 {targets} 个终端：{labels}', {
                            hosts: activeSendSummary.hostCount,
                            targets: activeSendSummary.targetCount,
                            labels: activeSendSummary.labels.join('、')
                          })
                        : t('当前没有已连接的终端，连接后才能发送快捷命令。')}
                    </div>
                    <div className="quick-find-detail-actions">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        data-testid="quick-find-command-fill"
                        disabled={Boolean(commandPreview.error) || !activeSendSummary}
                        onClick={() => {
                          if (!commandPreview.text) return
                          if (onSendCommand(commandPreview.text, false)) onClose()
                        }}
                      >
                        {t('填入终端')}
                      </button>
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        data-testid="quick-find-command-execute"
                        disabled={Boolean(commandPreview.error) || !activeSendSummary}
                        onClick={() => {
                          if (!commandPreview.text) return
                          if (onSendCommand(commandPreview.text, true)) onClose()
                        }}
                      >
                        {t('直接执行')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <code className="quick-find-command-text">{selectedCommand.command}</code>
                    <p className="quick-find-hint">{t('按 Enter 打开本地编辑与发送预览。')}</p>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

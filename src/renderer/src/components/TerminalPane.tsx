import { useEffect, useRef, useState } from 'react'
import type { SessionRecord, TerminalLogState } from '@shared/types'
import { terminalRegistry, type PaneSnapshot } from '../terminal/registry'
import type { SplitDirection } from '../workspace/layout'
import { Icon } from './Icons'
import { PopMenu, PopMenuItem } from './PopMenu'
import { t, useLanguage } from '../i18n'

interface TerminalPaneProps {
  paneId: string
  session: SessionRecord | undefined
  sessionId: string
  fallbackTitle: string
  isActive: boolean
  isTabVisible: boolean
  searchOpen: boolean
  /** Restored panes start in a pending state until the user explicitly connects. */
  pendingConnect?: boolean
  onConnectPending?: () => void
  onFocus: () => void
  onToggleSearch: (open?: boolean) => void
  onSplit: (direction: SplitDirection) => void
  onClose: () => void
  onSnapshot?: (paneId: string, snap: PaneSnapshot) => void
  onNotice?: (text: string) => void
  onAiDiagnose?: (selectedText: string | null) => void
  onAdjustTerminalFontSize?: (steps: number) => void
  onPasteClipboard?: (paneId: string) => void
  onPasteText?: (paneId: string, text: string) => void
  onQuickFind?: () => void
  /** Opens the shared global appearance settings (terminal settings apply to all panes). */
  onOpenTerminalSettings?: () => void
  /** New-terminal scrollback default currently confirmed in settings. */
  newTerminalScrollback?: number
  isSyncTarget?: boolean
}

const statusLabel: Record<PaneSnapshot['status'], string> = {
  idle: '准备就绪',
  connecting: '正在连接…',
  connected: '已连接',
  disconnected: '已断开',
  error: '连接失败'
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`
}

function PendingConnectView({
  paneId,
  title,
  endpoint,
  isActive,
  isSyncTarget,
  onFocus,
  onConnect,
  onClose
}: {
  paneId: string
  title: string
  endpoint: string
  isActive: boolean
  isSyncTarget: boolean
  onFocus: () => void
  onConnect: () => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <div
      className={`term-pane term-pane-pending ${isActive ? 'is-active' : ''} ${isSyncTarget ? 'is-sync-target' : ''}`}
      data-pane-id={paneId}
      onMouseDown={onFocus}
    >
      <div className="pane-bar">
        <div className="pane-bar-left">
          <span className="status-dot status-idle" title={t('待连接')} />
          {isSyncTarget && (
            <span className="sync-badge" title={t('同步输入目标')}>
              SYNC
            </span>
          )}
          <span className="pane-title" title={title}>{title}</span>
          {endpoint && <span className="pane-endpoint mono" title={endpoint}>{endpoint}</span>}
          <span className="pane-chip mono">{t('待连接')}</span>
        </div>
        <div className="pane-bar-right">
          <button
            type="button"
            className="icon-btn danger pane-close-btn"
            title={t('关闭窗格')}
            aria-label={t('关闭窗格')}
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="pane-pending">
        <div className="pane-pending-glyph" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false">
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <path d="m6 9 3 3-3 3m6 0h5" />
          </svg>
        </div>
        <h2>{title}</h2>
        {endpoint && <div className="pane-pending-endpoint mono">{endpoint}</div>}
        <div className="pane-pending-state">{t('待连接 · 不会自动建立 SSH 连接')}</div>
        <button type="button" className="btn-primary" onClick={onConnect}>
          {t('连接此窗格')}
        </button>
      </div>
    </div>
  )
}

export function TerminalPane({
  paneId,
  session,
  sessionId,
  fallbackTitle,
  isActive,
  isTabVisible,
  searchOpen,
  pendingConnect = false,
  onConnectPending,
  onFocus,
  onToggleSearch,
  onSplit,
  onClose,
  onSnapshot,
  onNotice,
  onAiDiagnose,
  onAdjustTerminalFontSize,
  onPasteClipboard,
  onPasteText,
  onQuickFind,
  onOpenTerminalSettings,
  newTerminalScrollback = 0,
  isSyncTarget = false
}: TerminalPaneProps): React.JSX.Element {
  useLanguage()
  const slotRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const findButtonRef = useRef<HTMLButtonElement | null>(null)
  const connectingRef = useRef(false)
  const [showInfo, setShowInfo] = useState(false)

  const pending = pendingConnect === true
  const instance = pending ? null : terminalRegistry.getOrCreate(paneId, sessionId)
  const [snap, setSnap] = useState<PaneSnapshot>(() =>
    instance
      ? instance.getSnapshot()
      : {
          status: 'idle',
          message: '',
          renderer: 'dom',
          cols: 80,
          rows: 24,
          terminalId: null,
          searchResultIndex: -1,
          searchResultCount: 0,
          hasOutput: false,
          scrollbackLines: newTerminalScrollback
        }
  )
  const [logState, setLogState] = useState<TerminalLogState | null>(null)

  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regex, setRegex] = useState(false)

  // Keep latest callbacks bound for xterm keyboard shortcuts.
  useEffect(() => {
    if (!instance) return
    instance.setHooks({
      onToggleSearch: () => onToggleSearch(true),
      onSplitHorizontal: () => onSplit('horizontal'),
      onSplitVertical: () => onSplit('vertical'),
      onAiDiagnose: () => onAiDiagnose?.(instance.term.getSelection() || null),
      onAdjustTerminalFontSize: (steps) => onAdjustTerminalFontSize?.(steps),
      onPasteClipboard: () => onPasteClipboard?.(paneId),
      onPasteText: (text) => onPasteText?.(paneId, text),
      onQuickFind: () => onQuickFind?.()
    })
    return () => instance.setHooks(null)
  }, [
    instance,
    paneId,
    onToggleSearch,
    onSplit,
    onAiDiagnose,
    onAdjustTerminalFontSize,
    onPasteClipboard,
    onPasteText,
    onQuickFind
  ])

  // Subscribe to snapshot updates.
  useEffect(() => {
    if (!instance) return
    return instance.subscribe((next) => {
      setSnap(next)
      onSnapshot?.(paneId, next)
    })
  }, [instance, paneId, onSnapshot])

  // Mount detached xterm host element and connect once if idle.
  useEffect(() => {
    if (!instance) return
    const slot = slotRef.current
    if (!slot) return
    instance.mount(slot)
    if (instance.getSnapshot().status === 'idle') {
      void instance.connect(false)
    }

    let rafId = 0
    const observer = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        instance.fit()
      })
    })
    observer.observe(slot)

    return () => {
      observer.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [instance])

  // Refit when the tab becomes visible; focus the terminal only when the user
  // actively returns to this pane (never on search/settings/background updates).
  const wasActiveRef = useRef(false)
  useEffect(() => {
    if (!instance || !isTabVisible) return
    const id = requestAnimationFrame(() => instance.fit())
    return () => cancelAnimationFrame(id)
  }, [instance, isTabVisible])

  useEffect(() => {
    if (!instance || !isTabVisible) {
      wasActiveRef.current = false
      return
    }
    const wasActive = wasActiveRef.current
    wasActiveRef.current = isActive
    if (!isActive || wasActive || searchOpen) return
    const active = document.activeElement as HTMLElement | null
    const pane = slotRef.current?.closest('.term-pane')
    // Do not steal focus from a control inside this pane (toolbar, search bar).
    if (active && pane && pane.contains(active)) return
    const id = requestAnimationFrame(() => {
      if (isActive && !searchOpen) instance.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [instance, isTabVisible, isActive, searchOpen])

  // Auto-focus search input when search bar opens.
  useEffect(() => {
    if (!instance) return
    if (searchOpen) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      })
    } else {
      instance.clearSearch()
    }
  }, [searchOpen, instance])

  // Incremental search on query / option change.
  useEffect(() => {
    if (!instance || !searchOpen) return
    if (!query) {
      instance.clearSearch()
      return
    }
    instance.find(query, 'next', { caseSensitive, wholeWord, regex, incremental: true })
  }, [searchOpen, query, caseSensitive, wholeWord, regex, instance])

  function runFind(direction: 'next' | 'prev'): void {
    if (!query || !instance) return
    instance.find(query, direction, { caseSensitive, wholeWord, regex })
  }

  function closeSearch(): void {
    onToggleSearch(false)
    instance?.clearSearch()
    // Return focus to the control that opened search instead of the terminal.
    requestAnimationFrame(() => {
      if (findButtonRef.current?.isConnected) findButtonRef.current.focus({ preventScroll: true })
    })
  }

  function handleContextMenu(e: React.MouseEvent): void {
    e.preventDefault()
    onFocus()
    if (!instance) return
    if (instance.copySelection()) {
      instance.term.clearSelection()
      onNotice?.(t('已复制选中内容'))
    } else {
      void instance.pasteFromClipboard()
    }
  }

  // Track terminal log state for the active terminal channel.
  useEffect(() => {
    const terminalId = snap.terminalId
    if (!terminalId) {
      // Keep the last valid log state so the folder button stays usable after disconnect.
      setLogState((prev) => (prev && prev.recording ? { ...prev, recording: false } : prev))
      return
    }
    let cancelled = false
    void window.remoteApi.terminal.logState(terminalId).then((res) => {
      if (!cancelled && res.ok) setLogState(res.data)
    })
    const off = window.remoteApi.terminal.onLogState((state) => {
      if (state.terminalId !== terminalId) return
      setLogState(state)
      if (state.error) onNotice?.(state.error)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [snap.terminalId])

  // Poll bytesWritten while recording so the title bar shows live file size.
  useEffect(() => {
    if (!snap.terminalId || !logState?.recording) return
    const terminalId = snap.terminalId
    const timer = window.setInterval(() => {
      void window.remoteApi.terminal.logState(terminalId).then((res) => {
        if (res.ok && res.data) setLogState(res.data)
      })
    }, 1500)
    return () => window.clearInterval(timer)
  }, [snap.terminalId, logState?.recording])

  async function toggleLog(): Promise<void> {
    const terminalId = snap.terminalId
    if (!terminalId) return
    if (logState?.recording) {
      const res = await window.remoteApi.terminal.logStop(terminalId)
      if (!res.ok) {
        onNotice?.(res.error)
        return
      }
      if (res.data) setLogState(res.data)
      onNotice?.(t('已停止终端日志记录'))
      return
    }
    const res = await window.remoteApi.terminal.logStart(terminalId)
    if (!res.ok) {
      onNotice?.(res.error)
      return
    }
    setLogState(res.data)
    if (res.data.error) onNotice?.(res.data.error)
    else onNotice?.(t('已开始终端日志记录'))
  }

  async function openLogDir(): Promise<void> {
    const target = logState?.filePath ?? snap.terminalId
    if (!target) return
    const res = await window.remoteApi.terminal.logOpenDir(target)
    if (!res.ok) onNotice?.(res.error)
  }

  const title = session ? session.name : fallbackTitle
  const endpoint = session ? `${session.username || '-'}@${session.host}:${session.port}` : ''

  function connectPendingPane(): void {
    if (connectingRef.current) return
    connectingRef.current = true
    // Clear pending first; the next render mounts a single TerminalInstance and
    // its mount effect opens exactly one connection. Repeated clicks are ignored.
    onConnectPending?.()
  }

  if (pending) {
    return (
      <PendingConnectView
        paneId={paneId}
        title={title}
        endpoint={endpoint}
        isActive={isActive}
        isSyncTarget={isSyncTarget}
        onFocus={onFocus}
        onConnect={() => connectPendingPane()}
        onClose={onClose}
      />
    )
  }
  if (!instance) {
    return <div className="term-pane" data-pane-id={paneId} />
  }

  return (
    <div
      className={`term-pane ${isActive ? 'is-active' : ''} ${isSyncTarget ? 'is-sync-target' : ''}`}
      data-pane-id={paneId}
      onMouseDown={onFocus}
    >
      <div className="pane-bar">
        <div className="pane-bar-left">
          <span className={`status-dot status-${snap.status}`} title={t(statusLabel[snap.status])} />
          {isSyncTarget && (
            <span className="sync-badge" title={t('同步输入目标')}>
              SYNC
            </span>
          )}
          <span className="pane-title" title={title}>{title}</span>
          {endpoint && <span className="pane-endpoint mono" title={endpoint}>{endpoint}</span>}
          {logState?.recording && (
            <span
              className="pane-rec-badge"
              role="status"
              title={t('正在记录终端日志：{path}', { path: logState.filePath ?? '' })}
            >
              ● REC {formatBytes(logState.bytesWritten)}
            </span>
          )}
          {logState?.error && (
            <span className="pane-rec-badge is-error" role="status" title={logState.error}>
              {t('日志失败')}
            </span>
          )}
        </div>
        <div className="pane-bar-right">
          <button
            ref={findButtonRef}
            type="button"
            className={`icon-btn pane-tool-btn ${searchOpen ? 'active' : ''}`}
            title={t('查找 (Ctrl+Shift+F)')}
            aria-label={t('查找')}
            aria-expanded={searchOpen}
            onClick={(e) => {
              e.stopPropagation()
              onFocus()
              onToggleSearch(!searchOpen)
            }}
          >
            <Icon name="search" />
            <span className="pane-label">{t('查找')}</span>
          </button>
          <PopMenu label={t('分屏')} icon="split" title={t('分屏')} testId="pane-split-menu">
            <PopMenuItem
              icon="split"
              label="左右分屏"
              title={t('左右分屏 (Ctrl+Shift+D)')}
              testId="pane-split-horizontal"
              onClick={() => {
                onFocus()
                onSplit('horizontal')
              }}
            />
            <PopMenuItem
              icon="split"
              label="上下分屏"
              title={t('上下分屏 (Ctrl+Shift+E)')}
              testId="pane-split-vertical"
              onClick={() => {
                onFocus()
                onSplit('vertical')
              }}
            />
          </PopMenu>
          <button
            type="button"
            className="icon-btn pane-tool-btn"
            title={t('终端设置（对所有终端生效）')}
            aria-label={t('终端设置')}
            data-testid="pane-terminal-settings"
            onClick={(e) => {
              e.stopPropagation()
              onOpenTerminalSettings?.()
            }}
          >
            <Icon name="settings" />
            <span className="pane-label">{t('终端设置')}</span>
          </button>
          <PopMenu
            label={t('更多终端操作')}
            icon="more"
            iconOnly
            title={t('更多终端操作')}
            testId="pane-more-menu"
          >
            <PopMenuItem
              icon="agent"
              label="AI 诊断"
              title={t('AI 诊断 (Ctrl+Shift+A)')}
              testId="pane-ai-diagnose"
              onClick={() => {
                onFocus()
                onAiDiagnose?.(instance.term.getSelection() || null)
              }}
            />
            <PopMenuItem
              icon="file"
              label={logState?.recording ? '停止日志记录' : '开始记录终端日志'}
              title={
                logState?.error
                  ? t('日志记录失败：{error}', { error: logState.error })
                  : t('记录当前终端输出到本地日志文件')
              }
              disabled={!snap.terminalId}
              testId="pane-toggle-log"
              onClick={() => {
                onFocus()
                void toggleLog()
              }}
            />
            {logState?.filePath && (
              <PopMenuItem
                icon="folder"
                label="打开日志目录"
                testId="pane-open-log-dir"
                onClick={() => void openLogDir()}
              />
            )}
            <PopMenuItem
              icon="server"
              label={showInfo ? '隐藏连接信息' : '连接与渲染信息'}
              testId="pane-toggle-info"
              onClick={() => setShowInfo((v) => !v)}
            />
            {(snap.status === 'disconnected' || snap.status === 'error') && (
              <PopMenuItem
                icon="refresh"
                label="重连"
                title={t('保留历史滚动并重新连接')}
                testId="pane-reconnect"
                onClick={() => void instance.connect(true)}
              />
            )}
          </PopMenu>
          <span className="pane-divider" aria-hidden="true" />
          <button
            type="button"
            className="icon-btn pane-tool-btn pane-close-btn danger"
            title={t('关闭窗格')}
            aria-label={t('关闭窗格')}
            data-testid="pane-close"
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
          >
            <Icon name="close" />
            <span className="pane-label">{t('关闭')}</span>
          </button>
        </div>
      </div>

      {showInfo && (
        <div className="pane-info-strip mono" role="status" data-testid="pane-info-strip">
          <span>{t('会话')}：{title}</span>
          {endpoint && <span>{t('连接')}：{endpoint}</span>}
          <span>{t('状态')}：{t(statusLabel[snap.status])}</span>
          <span>{t('渲染器')}：{snap.renderer.toUpperCase()} · {snap.cols}×{snap.rows}</span>
          {newTerminalScrollback > 0 && (
            <span data-testid="pane-scrollback-info">
              {t('本窗格上限 {current} 行 · 新终端默认 {next} 行', {
                current: snap.scrollbackLines.toLocaleString('en-US'),
                next: newTerminalScrollback.toLocaleString('en-US')
              })}
            </span>
          )}
          {logState?.filePath && <span>{t('日志')}：{logState.filePath}</span>}
        </div>
      )}

      {(snap.status === 'disconnected' || snap.status === 'error') && (
        <div className={`pane-banner banner-${snap.status}`}>
          <span>
            {snap.status === 'error' ? t('连接失败：') : t('会话已断开：')}
            {snap.message || t('请检查网络或凭据')}
          </span>
          <div className="pane-banner-actions">
            <button type="button" className="btn-primary btn-xs" onClick={() => void instance.connect(true)}>
              {t('重新连接')}
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
              {t('关闭窗格')}
            </button>
          </div>
        </div>
      )}

      {snap.status === 'connecting' && (
        <div className="pane-banner banner-connecting">
          <span>{t('正在与远程主机建立 SSH Shell 通道…')}</span>
        </div>
      )}

      <div className="pane-body" onContextMenu={handleContextMenu}>
        {searchOpen && (
          <div
            className="search-overlay"
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                closeSearch()
              }
            }}
          >
            <input
              ref={searchInputRef}
              value={query}
              placeholder={t('搜索终端输出…')}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  runFind(e.shiftKey ? 'prev' : 'next')
                }
              }}
            />
            <span className="search-count mono">
              {query
                ? snap.searchResultCount > 0
                  ? `${snap.searchResultIndex >= 0 ? snap.searchResultIndex + 1 : 0}/${snap.searchResultCount}`
                  : '0/0'
                : ''}
            </span>
            <button
              type="button"
              className={`toggle-chip ${caseSensitive ? 'on' : ''}`}
              title={t('区分大小写')}
              onClick={() => setCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <button
              type="button"
              className={`toggle-chip ${wholeWord ? 'on' : ''}`}
              title={t('全词匹配')}
              onClick={() => setWholeWord((v) => !v)}
            >
              W
            </button>
            <button
              type="button"
              className={`toggle-chip ${regex ? 'on' : ''}`}
              title={t('正则表达式')}
              onClick={() => setRegex((v) => !v)}
            >
              .*
            </button>
            <button type="button" className="icon-btn" title={t('上一个 (Shift+Enter)')} onClick={() => runFind('prev')}>
              ↑
            </button>
            <button type="button" className="icon-btn" title={t('下一个 (Enter)')} onClick={() => runFind('next')}>
              ↓
            </button>
            <button type="button" className="icon-btn" title={t('关闭 (Esc)')} onClick={closeSearch}>
              ×
            </button>
          </div>
        )}
        <div ref={slotRef} className="term-slot" />
      </div>
    </div>
  )
}

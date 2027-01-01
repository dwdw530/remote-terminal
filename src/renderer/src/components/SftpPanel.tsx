import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { bookmarkTargetFingerprint, changedSftpTargets } from '@shared/sftpTargets'
import type {
  ConflictAction,
  ConflictPolicy,
  ConflictRequest,
  ConnectionState,
  SessionRecord,
  SftpBookmark,
  SftpEntry,
  SftpListing,
  TransferItem
} from '@shared/types'
import { SftpFileEditor } from './SftpFileEditor'
import { SftpBookmarksPanel, type BookmarkOpenOutcome } from './SftpBookmarksPanel'
import { SftpCompareDialog, type SftpCompareTarget } from './SftpCompareDialog'
import { PanelResizer } from './PanelResizer'
import { Icon } from './Icons'
import {
  filterExistingSelection,
  normalizeRemotePath,
  remoteBreadcrumbs,
  rememberScroll,
  restoreSftpSessionView,
  saveSftpSessionView,
  sftpSessionReadPath,
  sftpRemoteLoadBlockReason,
  sftpRefreshResultIsCurrent,
  bookmarkJumpResultIsCurrent,
  scrollForPath,
  sftpGoBack,
  sftpNavigate,
  type SftpNavState,
  type SftpScrollMemory,
  type SftpSessionView
} from '../workspace/sftpView'
import { summarizeTransfers, type TransferSummary } from '../workspace/dockLayout'
import {
  SFTP_SPLIT_DEFAULT,
  SFTP_SPLIT_DIVIDER,
  nextSftpSplitLeftForKey,
  readSftpSplitRatio,
  resolveSftpSplit,
  sftpSplitRatioForLeft,
  sftpSplitWidthsForLeft,
  writeSftpSplitRatio
} from '../workspace/sftpSplit'
import { t, useLanguage } from '../i18n'

interface SftpPanelProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  /** Sessions whose only restored pane is still waiting for a manual connect. */
  pendingOnlySessionIds?: string[]
  menuTarget?: { id: string; path?: string } | null
  /** Latest terminal cwd reported via OSC 7, keyed by SSH session ID. */
  remoteCwdBySession?: Record<string, string>
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
  onEditorDirtyChange?: (dirty: boolean) => void
  /** Explicit user action from the remote editor: attach a line range (or whole file) to the Agent. */
  onAttachFileSnippet?: (
    sessionId: string,
    path: string,
    startLine?: number,
    endLine?: number
  ) => void
  /** Resolved drawer height in pixels (0 keeps the CSS fallback). */
  height?: number
  /** Hidden but still mounted so per-session state and background transfers survive tool switching. */
  hidden?: boolean
  /** Incremented by the bottom tool area to reveal the transfer queue. */
  queueOpenRequest?: number
  /** Reports active/failed transfer counts for the always-visible tool entry. */
  onTransferSummary?: (summary: TransferSummary) => void
}

interface ContextMenuState {
  x: number
  y: number
  entry: SftpEntry | null
}

interface PromptState {
  mode: 'mkdir' | 'rename'
  targetPath: string
  initial: string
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

function formatTime(ms: number | null): string {
  if (!ms || ms <= 0) return '-'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return ''
  if (seconds <= 0) return t('完成')
  if (seconds < 60) return `${Math.ceil(seconds)}s`
  const m = Math.floor(seconds / 60)
  const s = Math.ceil(seconds % 60)
  return `${m}m ${s}s`
}

const connectionText: Record<ConnectionState, string> = {
  disconnected: '未连接',
  connecting: '连接中',
  connected: '已连接',
  'awaiting-hostkey': '待确认指纹'
}

const stateText: Record<TransferItem['state'], string> = {
  queued: '排队中',
  running: '传输中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  skipped: '已跳过'
}

interface BrowserProps {
  side: 'local' | 'remote'
  listing: SftpListing | null
  loading: boolean
  error: string
  selected: Set<string>
  showHidden: boolean
  disabled: boolean
  canBack: boolean
  scrollScope: string
  scrollMemory: SftpScrollMemory
  onRememberScroll: (key: string, top: number) => void
  onPathSubmit: (path: string) => void
  onNavigate: (path: string) => void
  onBack: () => void
  onRefresh: () => void
  listFocusRef?: React.RefObject<HTMLDivElement | null>
  onToggleSelect: (path: string, mode: 'single' | 'toggle' | 'range') => void
  onDropPaths?: (paths: string[], targetDir: string, draggedSide: 'local' | 'remote') => void
  onDropFiles?: (files: File[], targetDir: string) => void
  onOpenEntry?: (entry: SftpEntry) => void
  onEntryContextMenu?: (e: React.MouseEvent, entry: SftpEntry | null) => void
}

function FileBrowser(props: BrowserProps): React.JSX.Element {
  const {
    side,
    listing,
    loading,
    error,
    selected,
    showHidden,
    disabled,
    canBack,
    scrollScope,
    scrollMemory,
    onRememberScroll,
    onPathSubmit,
    onNavigate,
    onBack,
    onRefresh,
    onToggleSelect,
    onDropPaths,
    onDropFiles,
    onOpenEntry,
    onEntryContextMenu
  } = props
  const [pathInput, setPathInput] = useState('')
  const [activeDir, setActiveDir] = useState('')
  const [dropActive, setDropActive] = useState(false)
  const ownListRef = useRef<HTMLDivElement | null>(null)
  const listRef = props.listFocusRef ?? ownListRef
  const [scrollbarWidth, setScrollbarWidth] = useState(0)

  useEffect(() => {
    if (loading) return
    setPathInput(listing?.path ?? '')
    setActiveDir('')
  }, [scrollScope, listing?.path, loading])

  // Reserve the list scrollbar's width in the header so columns stay aligned
  // whether or not each pane currently overflows vertically.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const measure = (): void => {
      const next = Math.max(0, list.offsetWidth - list.clientWidth)
      setScrollbarWidth((prev) => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  })

  const entries = useMemo(() => {
    if (!listing) return []
    if (showHidden) return listing.entries
    return listing.entries.filter((e) => !e.name.startsWith('.'))
  }, [listing, showHidden])

  // Restore the remembered scroll position when a directory (re)opens.
  const scrollKey = `${scrollScope}:${listing?.path ?? ''}`
  const scrollKeyRef = useRef(scrollKey)
  scrollKeyRef.current = scrollKey
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    list.scrollTop = scrollForPath(scrollMemory, scrollKey)
    // Only restore when the visible directory or scope changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey, entries.length])

  function effectiveTargetDir(): string {
    if (!listing) return ''
    if (activeDir && entries.some((e) => e.path === activeDir && e.isDirectory)) return activeDir
    return listing.path
  }

  function handleDragOver(e: React.DragEvent): void {
    if (disabled) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!dropActive) setDropActive(true)
  }

  function handleDragLeave(e: React.DragEvent): void {
    const next = e.relatedTarget as Node | null
    if (!next || !(e.currentTarget as Node).contains(next)) setDropActive(false)
  }

  function handleDrop(e: React.DragEvent): void {
    e.preventDefault()
    setDropActive(false)
    if (disabled) return
    const targetDir = effectiveTargetDir()
    if (!targetDir) return
    const raw = e.dataTransfer.getData('application/x-remote-path')
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { side?: string; paths?: string[] }
        const paths = Array.isArray(parsed.paths) ? parsed.paths : []
        if (parsed.side === 'local' || parsed.side === 'remote') {
          if (parsed.side !== side && paths.length > 0 && onDropPaths) {
            onDropPaths(paths, targetDir, parsed.side)
          }
        }
      } catch {
        // Ignore malformed drag payload.
      }
      return
    }
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0 && onDropFiles) {
      onDropFiles([...e.dataTransfer.files], targetDir)
    }
  }

  const title = side === 'local' ? t('本地') : t('远端')
  const path = listing?.path ?? ''
  const breadcrumbs = side === 'remote' ? remoteBreadcrumbs(path || '/') : []

  return (
    <div
      className={`sftp-pane ${dropActive ? 'is-drop' : ''}`}
      style={{ '--sftp-scrollbar': `${scrollbarWidth}px` } as React.CSSProperties}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="sftp-pane-head">
        <span className="sftp-side-tag">{title}</span>
        <div className="sftp-nav">
          <button
            type="button"
            className="icon-btn sftp-nav-btn"
            disabled={disabled || !canBack}
            title={t('返回上一目录')}
            aria-label={t('返回上一目录')}
            onClick={onBack}
          >
            <Icon name="back" />
          </button>
          <button
            type="button"
            className="icon-btn sftp-nav-btn"
            disabled={disabled || !listing?.parent}
            title={t('上一级')}
            aria-label={t('上一级')}
            onClick={() => listing?.parent && onNavigate(listing.parent)}
          >
            <Icon name="up" />
          </button>
          <form
            className="sftp-path-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (pathInput.trim()) onPathSubmit(pathInput.trim())
            }}
          >
            <input
              className="sftp-path-input mono"
              value={pathInput}
              disabled={disabled}
              onChange={(e) => setPathInput(e.target.value)}
              aria-label={`${title} ${t('路径')}`}
            />
            <button type="submit" className="icon-btn" disabled={disabled} title={t('前往路径')}>
              {t('跳转')}
            </button>
          </form>
          <button
            type="button"
            className="icon-btn sftp-nav-btn"
            disabled={disabled}
            title={t('刷新')}
            aria-label={t('刷新')}
            onClick={onRefresh}
          >
            <Icon name="refresh" />
          </button>
        </div>
        {breadcrumbs.length > 0 && (
          <nav className="sftp-breadcrumbs" aria-label={`${title} ${t('当前路径')}`}>
            {breadcrumbs.map((crumb, index) => (
              <span key={crumb.path} className="sftp-crumb-wrap">
                {index > 0 && (
                  <span className="sftp-crumb-sep" aria-hidden="true">
                    /
                  </span>
                )}
                <button
                  type="button"
                  className="sftp-crumb"
                  disabled={disabled}
                  title={crumb.path}
                  onClick={() => onNavigate(crumb.path)}
                >
                  {crumb.label}
                </button>
              </span>
            ))}
          </nav>
        )}
      </div>
      <div className="sftp-columns mono">
        <span>{t('名称')}</span>
        <span className="sftp-col-size">{t('大小')}</span>
        <span className="sftp-col-time">{t('修改时间')}</span>
      </div>
      <div
        className="sftp-list"
        ref={listRef}
        tabIndex={-1}
        role="listbox"
        aria-multiselectable="true"
        aria-label={`${title} ${t('文件列表')}`}
        onScroll={(e) => onRememberScroll(scrollKeyRef.current, e.currentTarget.scrollTop)}
        onContextMenu={(e) => {
          e.preventDefault()
          onEntryContextMenu?.(e, null)
        }}
      >
        {loading && <div className="sftp-hint">{t('正在读取目录…')}</div>}
        {!loading && error && <div className="sftp-hint sftp-error-text">{error}</div>}
        {!loading && !error && entries.length === 0 && (
          <div className="sftp-hint">{t('目录为空')}</div>
        )}
        {!loading &&
          !error &&
          entries.map((entry) => {
            const isSelected = selected.has(entry.path)
            const isDropTarget = activeDir === entry.path && entry.isDirectory
            const sizeText = entry.isDirectory ? '-' : formatBytes(entry.size)
            const timeText = formatTime(entry.mtime)
            return (
              <div
                key={entry.path}
                className={`sftp-row ${isSelected ? 'is-selected' : ''} ${
                  isDropTarget ? 'is-drop-target' : ''
                }`}
                draggable={!disabled}
                role="option"
                aria-selected={isSelected}
                tabIndex={0}
                title={`${entry.path}\n${t('大小')}: ${sizeText} · ${t('修改时间')}: ${timeText}`}
                aria-label={`${entry.name}，${t('大小')}: ${sizeText}，${t('修改时间')}: ${timeText}，${entry.path}`}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey) onToggleSelect(entry.path, 'toggle')
                  else if (e.shiftKey) onToggleSelect(entry.path, 'range')
                  else onToggleSelect(entry.path, 'single')
                }}
                onDoubleClick={() => {
                  if (entry.isDirectory) onNavigate(entry.path)
                  else onOpenEntry?.(entry)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (entry.isDirectory) onNavigate(entry.path)
                    else onOpenEntry?.(entry)
                  } else if (e.key === ' ') {
                    e.preventDefault()
                    onToggleSelect(entry.path, e.ctrlKey || e.metaKey ? 'toggle' : 'single')
                  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    const sibling =
                      e.key === 'ArrowDown'
                        ? (e.currentTarget.nextElementSibling as HTMLElement | null)
                        : (e.currentTarget.previousElementSibling as HTMLElement | null)
                    const row = sibling?.closest<HTMLElement>('.sftp-row')
                    if (row) {
                      row.focus()
                      const nextPath = row.dataset.path
                      if (nextPath) onToggleSelect(nextPath, 'single')
                    }
                  }
                }}
                data-path={entry.path}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!selected.has(entry.path)) onToggleSelect(entry.path, 'single')
                  onEntryContextMenu?.(e, entry)
                }}
                onDragStart={(e) => {
                  const paths = selected.has(entry.path)
                    ? entries.filter((it) => selected.has(it.path)).map((it) => it.path)
                    : [entry.path]
                  e.dataTransfer.setData(
                    'application/x-remote-path',
                    JSON.stringify({ side, paths })
                  )
                  e.dataTransfer.effectAllowed = 'copy'
                }}
                onDragOver={(e) => {
                  if (entry.isDirectory && !disabled) {
                    e.preventDefault()
                    e.stopPropagation()
                    setActiveDir(entry.path)
                  }
                }}
              >
                <span className="sftp-name">
                  <Icon
                    name={entry.isDirectory ? 'folder' : 'file'}
                    className={`sftp-icon ${entry.isDirectory ? 'is-folder' : 'is-file'}`}
                  />
                  <span className="sftp-name-text">{entry.name}</span>
                  {entry.isSymlink && <span className="sftp-tag">LNK</span>}
                </span>
                <span className="sftp-col-size mono">{sizeText}</span>
                <span className="sftp-col-time mono">{timeText}</span>
              </div>
            )
          })}
      </div>
      <div className="sftp-pane-foot">
        <span>{t('{count} 项', { count: entries.length })}</span>
        <span className="sftp-foot-hint">{t('单击选择 · 双击或 Enter 打开')}</span>
        <span>{selected.size > 0 ? t('已选 {count} 项', { count: selected.size }) : t('未选择')}</span>
      </div>
    </div>
  )
}

function ConflictDialog(props: {
  request: ConflictRequest
  onResolve: (action: ConflictAction, applyAll: boolean) => void
}): React.JSX.Element {
  useLanguage()
  const { request, onResolve } = props
  const [applyAll, setApplyAll] = useState(false)
  const dirLabel = request.direction === 'upload' ? t('远端') : t('本地')

  return (
    <div className="modal-backdrop">
      <div className="modal conflict-modal">
        <div className="modal-header">
          <h2>{t('目标文件已存在')}</h2>
        </div>
        <div className="hostkey-body">
          <p className="hostkey-lead">
            {t('{where}已存在同名文件，请选择处理方式：', { where: dirLabel })}
          </p>
          <div className="hostkey-kv mono">
            <div>
              <span>{t('文件名')}</span>
              <strong>{request.name}</strong>
            </div>
            <div>
              <span>{t('已有文件')}</span>
              <strong>
                {formatBytes(request.existingSize)} · {formatTime(request.existingMtime)}
              </strong>
            </div>
            <div>
              <span>{t('待传输文件')}</span>
              <strong>{formatBytes(request.incomingSize)}</strong>
            </div>
          </div>
          <label className="conflict-apply">
            <input
              type="checkbox"
              checked={applyAll}
              onChange={(e) => setApplyAll(e.target.checked)}
            />
            {t('对本次剩余冲突应用同样处理')}
          </label>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={() => onResolve('cancel', applyAll)}>
            {t('取消传输')}
          </button>
          <button type="button" className="btn-ghost" onClick={() => onResolve('skip', applyAll)}>
            {t('跳过')}
          </button>
          <button type="button" className="btn-ghost" onClick={() => onResolve('rename', applyAll)}>
            {t('重命名')}
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={() => onResolve('overwrite', applyAll)}
          >
            {t('覆盖')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function SftpPanel({
  sessions,
  states,
  preferredSessionId,
  pendingOnlySessionIds,
  menuTarget,
  remoteCwdBySession,
  onClose,
  onNotice,
  onEditorDirtyChange,
  onAttachFileSnippet,
  height = 0,
  hidden = false,
  queueOpenRequest = 0,
  onTransferSummary
}: SftpPanelProps): React.JSX.Element {
  useLanguage()
  const sshSessions = useMemo(() => sessions.filter((s) => s.type === 'ssh'), [sessions])
  const [sessionId, setSessionId] = useState('')
  const [policy, setPolicy] = useState<ConflictPolicy>('ask')
  const [showHidden, setShowHidden] = useState(false)

  const [localListing, setLocalListing] = useState<SftpListing | null>(null)
  const localListingRef = useRef(localListing)
  localListingRef.current = localListing
  const [localLoading, setLocalLoading] = useState(false)
  const [localError, setLocalError] = useState('')
  const [localSelected, setLocalSelected] = useState<Set<string>>(new Set())
  const localSelectedRef = useRef(localSelected)
  localSelectedRef.current = localSelected

  const [remoteResult, setRemoteResult] = useState<{ id: string; listing: SftpListing } | null>(null)
  const remoteListing = remoteResult?.id === sessionId ? remoteResult.listing : null
  const remoteRequest = useRef(0)
  const manualRead = useRef<number | null>(null)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState('')
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(new Set())
  const remoteSelectedRef = useRef(remoteSelected)
  remoteSelectedRef.current = remoteSelected
  const [localNav, setLocalNav] = useState<SftpNavState>(() => ({ path: '/', history: [] }))
  const localNavRef = useRef(localNav)
  localNavRef.current = localNav
  const [remoteNav, setRemoteNav] = useState<SftpNavState>(() => ({ path: '/', history: [] }))
  const remoteNavRef = useRef(remoteNav)
  remoteNavRef.current = remoteNav
  const scrollMemoryRef = useRef<SftpScrollMemory>({})
  const remoteViewsRef = useRef<Record<string, SftpSessionView>>({})
  const previousSessionsRef = useRef(sshSessions)
  const pendingRemoteSelectionRef = useRef<Record<string, string[] | null>>({})
  const activeRemoteSessionRef = useRef('')
  const invalidatedCwds = useRef(new Map<string, string>())
  const followedCwd = remoteCwdBySession?.[sessionId]
  const lastPathTargetRef = useRef<typeof menuTarget>(null)

  const [transfers, setTransfers] = useState<TransferItem[]>([])
  const [conflicts, setConflicts] = useState<ConflictRequest[]>([])
  const [queueOpen, setQueueOpen] = useState(true)
  const [followCwd, setFollowCwd] = useState(true)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [promptValue, setPromptValue] = useState('')
  const [promptError, setPromptError] = useState('')
  const [promptBusy, setPromptBusy] = useState(false)
  const [editor, setEditor] = useState<{ sessionId: string; path: string; detached?: boolean } | null>(null)
  const editorDirty = useRef(false)
  const handleEditorDirty = useCallback((dirty: boolean) => {
    editorDirty.current = dirty
    onEditorDirtyChange?.(dirty)
  }, [onEditorDirtyChange])
  const lastFollowedCwdRef = useRef<string>('')
  const localRequest = useRef(0)
  const [bookmarksOpen, setBookmarksOpen] = useState(false)
  const [bookmarkOpening, setBookmarkOpening] = useState(false)
  const bookmarkButtonRef = useRef<HTMLButtonElement>(null)
  const remoteListRef = useRef<HTMLDivElement>(null)
  const localListRef = useRef<HTMLDivElement>(null)
  const [compareTarget, setCompareTarget] = useState<SftpCompareTarget | null>(null)
  const compareButtonRef = useRef<HTMLButtonElement>(null)
  const bookmarkOpeningRef = useRef(false)
  const bookmarkSeqRef = useRef(0)
  const [followPaused, setFollowPaused] = useState(false)
  const stateRef = useRef(states)
  stateRef.current = states
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const localLoadedRef = useRef(false)
  const explicitConnectRef = useRef<string | null>(null)
  const transferRefreshTimer = useRef<number | null>(null)
  const transferRefreshSeq = useRef(0)
  const [transferRefreshPending, setTransferRefreshPending] = useState(false)
  const currentSessionState = sessionId ? states[sessionId] ?? 'disconnected' : 'disconnected'

  // Local/remote split width preferences are independent from the drawer height.
  const [splitRatio, setSplitRatio] = useState(() => readSftpSplitRatio())
  const splitRatioRef = useRef(splitRatio)
  splitRatioRef.current = splitRatio
  const [splitDragLeft, setSplitDragLeft] = useState<number | null>(null)
  const splitDragBaseRef = useRef<number | null>(null)
  const splitPersistTimer = useRef<number | null>(null)
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [splitContainerWidth, setSplitContainerWidth] = useState(0)

  useLayoutEffect(() => {
    const container = splitContainerRef.current
    if (!container) return
    const measure = (width: number): void => {
      const next = Number.isFinite(width) && width > 0 ? width : 0
      setSplitContainerWidth((prev) => (Math.abs(prev - next) < 0.5 ? prev : next))
    }
    measure(container.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') {
      const handleResize = (): void => measure(container.getBoundingClientRect().width)
      window.addEventListener('resize', handleResize)
      return () => window.removeEventListener('resize', handleResize)
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) measure(entry.contentRect.width)
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  const split = useMemo(() => {
    const base = resolveSftpSplit(splitContainerWidth, splitRatio)
    if (splitDragLeft === null) return base
    return { metrics: base.metrics, ...sftpSplitWidthsForLeft(base.metrics, splitDragLeft) }
  }, [splitContainerWidth, splitRatio, splitDragLeft])
  const splitMetricsRef = useRef(split.metrics)
  splitMetricsRef.current = split.metrics
  const splitLeftRef = useRef(split.left)
  splitLeftRef.current = split.left

  const queueSplitRatio = useCallback((ratio: number, immediate: boolean): void => {
    const next = Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : SFTP_SPLIT_DEFAULT
    splitRatioRef.current = next
    setSplitRatio(next)
    if (splitPersistTimer.current !== null) {
      window.clearTimeout(splitPersistTimer.current)
      splitPersistTimer.current = null
    }
    if (immediate) {
      writeSftpSplitRatio(next)
    } else {
      // Keyboard nudges arrive rapidly; coalesce their writes.
      splitPersistTimer.current = window.setTimeout(() => {
        splitPersistTimer.current = null
        writeSftpSplitRatio(splitRatioRef.current)
      }, 250)
    }
  }, [])

  useEffect(
    () => () => {
      if (splitPersistTimer.current !== null) {
        window.clearTimeout(splitPersistTimer.current)
        splitPersistTimer.current = null
        writeSftpSplitRatio(splitRatioRef.current)
      }
    },
    []
  )

  const previewSplitLeft = useCallback((nextLeft: number): void => {
    if (splitDragBaseRef.current === null) splitDragBaseRef.current = splitLeftRef.current
    setSplitDragLeft(nextLeft)
  }, [])

  const commitSplitLeft = useCallback(
    (nextLeft: number): void => {
      const dragBase = splitDragBaseRef.current
      splitDragBaseRef.current = null
      setSplitDragLeft(null)
      const baseLeft = dragBase ?? splitLeftRef.current
      // A plain click (or dragging back to the exact start) must not overwrite the preference.
      if (baseLeft === nextLeft) return
      const ratio = sftpSplitRatioForLeft(splitMetricsRef.current, nextLeft)
      if (ratio === null) return
      queueSplitRatio(ratio, true)
    },
    [queueSplitRatio]
  )

  const cancelSplitLeft = useCallback((): void => {
    splitDragBaseRef.current = null
    setSplitDragLeft(null)
  }, [])

  const stepSplitLeft = useCallback(
    (key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'): void => {
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
      const metrics = splitMetricsRef.current
      const current = splitLeftRef.current
      const next = nextSftpSplitLeftForKey(current, key, metrics)
      if (next === null || next === current) return
      const ratio = sftpSplitRatioForLeft(metrics, next)
      if (ratio === null) return
      queueSplitRatio(ratio, false)
    },
    [queueSplitRatio]
  )

  const resetSplitLeft = useCallback((): void => {
    splitDragBaseRef.current = null
    setSplitDragLeft(null)
    queueSplitRatio(SFTP_SPLIT_DEFAULT, true)
  }, [queueSplitRatio])

  const localAnchorRef = useRef<string | null>(null)
  const remoteAnchorRef = useRef<string | null>(null)
  const completedSeenRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)
  const pathsRef = useRef<{ local?: string; remote?: string; sessionId: string }>({
    local: undefined,
    remote: undefined,
    sessionId: ''
  })

  const notify = useCallback(
    (text: string, tone: 'info' | 'error' = 'info') => {
      onNotice?.(text, tone)
    },
    [onNotice]
  )

  /** Any manual navigation or session change invalidates an in-flight bookmark jump. */
  const cancelBookmarkJump = useCallback((): void => {
    bookmarkSeqRef.current += 1
    if (bookmarkOpeningRef.current) {
      bookmarkOpeningRef.current = false
      setBookmarkOpening(false)
    }
  }, [])

  const closeBookmarks = useCallback((): void => {
    cancelBookmarkJump()
    setBookmarksOpen(false)
  }, [cancelBookmarkJump])

  function dismissBookmarks(): void {
    closeBookmarks()
    bookmarkButtonRef.current?.focus()
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const pendingOnlySet = useMemo(
    () => new Set(pendingOnlySessionIds ?? []),
    [pendingOnlySessionIds]
  )
  const pendingOnlySetRef = useRef(pendingOnlySet)
  pendingOnlySetRef.current = pendingOnlySet
  const pendingOnlySelected = Boolean(sessionId && pendingOnlySet.has(sessionId))

  useLayoutEffect(() => {
    for (const [id, path] of invalidatedCwds.current) {
      if (remoteCwdBySession?.[id] !== path) invalidatedCwds.current.delete(id)
    }
  }, [remoteCwdBySession])

  // Session IDs survive edits/imports. A new host must never inherit a path
  // from the previous host, including a cached view in a collapsed drawer.
  useLayoutEffect(() => {
    const changed = changedSftpTargets(previousSessionsRef.current, sshSessions)
    previousSessionsRef.current = sshSessions
    if (!changed.size) return
    for (const id of changed) {
      delete remoteViewsRef.current[id]
      delete pendingRemoteSelectionRef.current[id]
      const cwd = remoteCwdBySession?.[id]
      if (cwd) invalidatedCwds.current.set(id, cwd)
    }
    if (menuTarget?.path && changed.has(menuTarget.id)) lastPathTargetRef.current = menuTarget
    setEditor((prev) => prev && changed.has(prev.sessionId) ? { ...prev, detached: true } : prev)
    for (const key of Object.keys(scrollMemoryRef.current)) {
      if (key.startsWith('remote:') && changed.has(key.split(':', 2)[1])) {
        delete scrollMemoryRef.current[key]
      }
    }
    if (!changed.has(activeRemoteSessionRef.current)) return
    activeRemoteSessionRef.current = ''
    explicitConnectRef.current = null
    remoteRequest.current += 1
    remoteNavRef.current = { path: '/', history: [] }
    pathsRef.current.remote = undefined
    remoteAnchorRef.current = null
    lastFollowedCwdRef.current = ''
    closeBookmarks()
    setRemoteNav(remoteNavRef.current)
    setRemoteResult(null)
    setRemoteSelected(new Set())
    setRemoteError('')
    setRemoteLoading(false)
    setContextMenu(null)
    setPrompt(null)
    setFollowPaused(false)
  }, [sshSessions, closeBookmarks])

  // Hiding the dock unmounts the compare dialog, which cancels any active
  // read. The snapshot is dropped so a later reveal starts from fresh roots.
  useEffect(() => {
    if (hidden && compareTarget) setCompareTarget(null)
  }, [hidden, compareTarget])

  // A menu request selects once. Subsequent manual choices survive list refreshes and editor close.
  const previousTarget = useRef<typeof menuTarget>(undefined)
  const previousPane = useRef<string | null>(null)
  useEffect(() => {
    if (hidden) return
    if (editor || prompt) return
    const requested = menuTarget !== previousTarget.current ? menuTarget?.id : undefined
    const next = requested ?? (preferredSessionId !== previousPane.current ? preferredSessionId : null)
    previousTarget.current = menuTarget
    previousPane.current = preferredSessionId
    if (next && sshSessions.some((s) => s.id === next)) {
      setSessionId(next)
    } else if (!sshSessions.some((s) => s.id === sessionId)) {
      // Reuse an already connected host when possible. While restored panes are
      // pending, never fall back to an unrelated disconnected host that would
      // auto-connect; show the pending prompt instead.
      const connectedHost = sshSessions.find(
        (s) => states[s.id] === 'connected' && !pendingOnlySet.has(s.id)
      )
      const fallback =
        connectedHost ??
        (pendingOnlySet.size > 0
          ? sshSessions.find((s) => pendingOnlySet.has(s.id)) ?? sshSessions[0]
          : sshSessions[0])
      setSessionId(preferredSessionId || menuTarget ? '' : fallback?.id ?? '')
    }
  }, [sshSessions, sessionId, preferredSessionId, menuTarget, editor, prompt, pendingOnlySet, states, hidden])

  const loadLocal = useCallback(
    async (target?: string) => {
      const request = ++localRequest.current
      const previousPath = localListingRef.current?.path
      setLocalLoading(true)
      setLocalError('')
      const res = await window.remoteApi.sftp.listLocal(target)
      if (!mountedRef.current || request !== localRequest.current) return
      setLocalLoading(false)
      if (!res.ok) {
        setLocalError(res.error)
        return
      }
      setLocalListing(res.data)
      const existingPaths = res.data.entries.map((entry) => entry.path)
      const keepSelection = res.data.path === previousPath ? [...localSelectedRef.current] : []
      setLocalSelected(new Set(filterExistingSelection(keepSelection, existingPaths)))
      localAnchorRef.current = null
      setLocalNav((prev) => (prev.path === res.data.path ? prev : { ...prev, path: res.data.path }))
    },
    []
  )

  const loadRemote = useCallback(
    async (target?: string, sid?: string, options?: { allowConnect?: boolean }) => {
      const useSession = sid ?? pathsRef.current.sessionId
      if (useSession !== pathsRef.current.sessionId) return
      const request = ++remoteRequest.current
      if (!useSession) {
        if (!hiddenRef.current) {
          setRemoteResult(null)
          setRemoteError('')
        }
        return
      }
      const blockReason = sftpRemoteLoadBlockReason({
        hidden: hiddenRef.current,
        pendingOnly: pendingOnlySetRef.current.has(useSession),
        connected: stateRef.current[useSession] === 'connected',
        allowConnect: options?.allowConnect === true
      })
      if (blockReason) {
        setRemoteLoading(false)
        return
      }
      const previousPath = pathsRef.current.remote
      setRemoteLoading(true)
      setRemoteError('')
      const allowConnect = options?.allowConnect === true
      if (allowConnect) manualRead.current = request
      const res = await window.remoteApi.sftp.listRemote(useSession, target, allowConnect)
        .catch(() => ({ ok: false as const, error: t('读取远端目录失败，请重试') }))
      if (manualRead.current === request) manualRead.current = null
      if (
        !mountedRef.current ||
        hiddenRef.current ||
        useSession !== pathsRef.current.sessionId ||
        request !== remoteRequest.current
      ) {
        return
      }
      setRemoteLoading(false)
      if (!res.ok) {
        setRemoteResult(null)
        setRemoteError(res.error)
        return
      }
      setRemoteError('')
      setRemoteResult({ id: useSession, listing: res.data })
      const existingPaths = res.data.entries.map((entry) => entry.path)
      const pendingSelection = pendingRemoteSelectionRef.current[useSession]
      pendingRemoteSelectionRef.current[useSession] = null
      const keepSelection = pendingSelection
        ? pendingSelection
        : res.data.path === previousPath
          ? [...remoteSelectedRef.current]
          : []
      setRemoteSelected(new Set(filterExistingSelection(keepSelection, existingPaths)))
      remoteAnchorRef.current = null
      setRemoteNav((prev) =>
        prev.path === res.data.path ? prev : { ...prev, path: res.data.path }
      )
    },
    []
  )

  // Refresh in place. Entering the foreground loading state unmounts the
  // focused rows and resets both scroll offsets, even on a same-path refresh.
  useEffect(() => {
    if (!transferRefreshPending || hidden || bookmarkOpening || localLoading || remoteLoading) return
    setTransferRefreshPending(false)
    const cur = pathsRef.current
    transferRefreshSeq.current += 1
    const refresh = async (side: 'local' | 'remote'): Promise<void> => {
      const target = () => ({
        sessionId: pathsRef.current.sessionId,
        path: pathsRef.current[side],
        refreshSeq: transferRefreshSeq.current,
        jumpSeq: bookmarkSeqRef.current,
        readSeq: side === 'local' ? localRequest.current : remoteRequest.current
      })
      const start = target()
      if (!start.path) return
      const result = await (side === 'local'
        ? window.remoteApi.sftp.listLocal(start.path)
        : window.remoteApi.sftp.listRemote(start.sessionId, start.path, false)
      ).catch(() => null)
      if (!mountedRef.current || hiddenRef.current || !sftpRefreshResultIsCurrent(start, target())) return
      if (!result?.ok || result.data.path !== start.path) {
        notify(t('目录自动刷新失败，已保留原列表，请手动刷新'), 'error')
        return
      }
      const listing = result.data
      const paths = listing.entries.map((entry) => entry.path)
      const keepSelection = (prev: Set<string>): Set<string> =>
        new Set(filterExistingSelection([...prev], paths))
      if (side === 'local') {
        setLocalListing(listing)
        setLocalSelected(keepSelection)
      } else {
        setRemoteResult({ id: start.sessionId, listing })
        setRemoteSelected(keepSelection)
      }
    }
    void refresh('local')
    if (
      cur.sessionId &&
      stateRef.current[cur.sessionId] === 'connected' &&
      !pendingOnlySetRef.current.has(cur.sessionId)
    ) {
      void refresh('remote')
    }
  }, [transferRefreshPending, hidden, bookmarkOpening, localLoading, remoteLoading, notify])

  const scheduleTransferRefresh = useCallback((): void => {
    if (transferRefreshTimer.current !== null) return
    transferRefreshTimer.current = window.setTimeout(() => {
      transferRefreshTimer.current = null
      if (mountedRef.current && !hiddenRef.current) setTransferRefreshPending(true)
    }, 120)
  }, [])

  const navigateLocal = useCallback(
    (path: string) => {
      cancelBookmarkJump()
      setLocalNav((prev) =>
        prev.path === path
          ? prev
          : { path, history: [...prev.history, prev.path].slice(-50) }
      )
      void loadLocal(path)
    },
    [loadLocal, cancelBookmarkJump]
  )

  const backLocal = useCallback(() => {
    const res = sftpGoBack(localNavRef.current)
    if (!res.path) return
    cancelBookmarkJump()
    setLocalNav(res.state)
    void loadLocal(res.path)
  }, [loadLocal, cancelBookmarkJump])

  const navigateRemote = useCallback(
    (path: string) => {
      const sid = pathsRef.current.sessionId
      if (!sid) return
      cancelBookmarkJump()
      setRemoteNav((prev) => sftpNavigate(prev, path))
      void loadRemote(path, sid, { allowConnect: true })
    },
    [loadRemote, cancelBookmarkJump]
  )

  const backRemote = useCallback(() => {
    const sid = pathsRef.current.sessionId
    if (!sid) return
    const res = sftpGoBack(remoteNavRef.current)
    if (!res.path) return
    cancelBookmarkJump()
    setRemoteNav(res.state)
    void loadRemote(res.path, sid, { allowConnect: true })
  }, [loadRemote, cancelBookmarkJump])

  const rememberScrollFor = useCallback((key: string, top: number) => {
    scrollMemoryRef.current = rememberScroll(scrollMemoryRef.current, key, top)
  }, [])

  // Initial load: transfers snapshot and listeners. Local/remote listings load
  // only when the panel becomes visible; a hidden panel never dials SSH.
  useEffect(() => {
    void window.remoteApi.sftp.openPanel().then((res) => {
      if (!mountedRef.current || !res.ok) return
      if (res.data.conflicts.length > 0) closeBookmarks()
      setTransfers(res.data.transfers)
      setConflicts(res.data.conflicts)
      for (const t of res.data.transfers) {
        if (t.state === 'completed') completedSeenRef.current.add(t.id)
      }
    })
    const offTransfer = window.remoteApi.sftp.onTransfer((item) => {
      if (!mountedRef.current) return
      setTransfers((prev) => {
        const idx = prev.findIndex((t) => t.id === item.id)
        if (idx === -1) return [...prev, item]
        const next = prev.slice()
        next[idx] = item
        return next
      })
      if (item.state === 'completed' && !completedSeenRef.current.has(item.id)) {
        completedSeenRef.current.add(item.id)
        if (!hiddenRef.current && item.sessionId === pathsRef.current.sessionId) scheduleTransferRefresh()
      }
    })
    const offConflict = window.remoteApi.sftp.onConflict((event) => {
      if (!mountedRef.current) return
      if (event.kind === 'open' && event.request) {
        // Revoke the jump before a directory response can race the dialog render.
        closeBookmarks()
        const request = event.request
        setConflicts((prev) =>
          prev.some((c) => c.requestId === request.requestId) ? prev : [...prev, request]
        )
      } else if (event.kind === 'closed' && event.requestId) {
        setConflicts((prev) => prev.filter((c) => c.requestId !== event.requestId))
      }
    })
    return () => {
      offTransfer()
      offConflict()
    }
  }, [scheduleTransferRefresh, closeBookmarks])

  useEffect(
    () => () => {
      if (transferRefreshTimer.current !== null) {
        window.clearTimeout(transferRefreshTimer.current)
        transferRefreshTimer.current = null
      }
    },
    []
  )

  // Load the local home directory lazily on first visibility (never remote).
  useEffect(() => {
    if (hidden || localLoadedRef.current) return
    localLoadedRef.current = true
    void loadLocal()
  }, [hidden, loadLocal])

  // Load/refresh remote listing whenever the chosen session changes, keeping
  // each host's directory, history, selection and scroll state. Refs keep this
  // effect keyed only to the selected session, so OSC 7 updates do not reset it.
  const followCwdRef = useRef(followCwd)
  followCwdRef.current = followCwd
  const followedCwdRef = useRef(followedCwd)
  followedCwdRef.current = followedCwd
  const loadRemoteRef = useRef(loadRemote)
  loadRemoteRef.current = loadRemote
  const sessionPendingOnly = pendingOnlySelected
  const agentPathPending = Boolean(
    menuTarget?.path && menuTarget.id === sessionId && menuTarget !== lastPathTargetRef.current
  )
  useEffect(() => {
    if (hidden) return
    const previous = activeRemoteSessionRef.current
    const switching = previous !== sessionId
    const allowConnect = explicitConnectRef.current === sessionId
    explicitConnectRef.current = null
    if (switching) {
      // Only cache a directory that this host actually returned. In particular,
      // visiting a pending pane must not copy the preceding host's navigation.
      if (previous && remoteResult?.id === previous) {
        const path = remoteResult.listing.path
        remoteViewsRef.current = saveSftpSessionView(remoteViewsRef.current, previous, {
          path,
          history: remoteNavRef.current.history,
          selected: [...remoteSelectedRef.current],
          scrollTop: scrollForPath(scrollMemoryRef.current, `remote:${previous}:${path}`)
        })
      }
      activeRemoteSessionRef.current = sessionId
      remoteRequest.current += 1
      const restored = restoreSftpSessionView(remoteViewsRef.current, sessionId)
      remoteNavRef.current = { path: restored.path, history: restored.history }
      setRemoteNav(remoteNavRef.current)
      setRemoteResult(null)
      setRemoteError('')
      setRemoteSelected(new Set())
      setContextMenu(null)
      remoteAnchorRef.current = null
      pendingRemoteSelectionRef.current[sessionId] = restored.selected.length ? restored.selected : null
      const scrollKey = `remote:${sessionId}:${restored.path}`
      if (restored.scrollTop && !scrollMemoryRef.current[scrollKey]) {
        scrollMemoryRef.current = rememberScroll(scrollMemoryRef.current, scrollKey, restored.scrollTop)
      }
      // Don't immediately override a restored directory with an old OSC 7 path.
      const cwd = followedCwdRef.current
      lastFollowedCwdRef.current = remoteViewsRef.current[sessionId] && cwd && followCwdRef.current
        ? `${sessionId}:${cwd}`
        : ''
    }
    if (!sessionId || sessionPendingOnly) {
      setRemoteLoading(false)
      return
    }
    if (agentPathPending) return
    // Standalone browsing temporarily acquires SSH. Its own connecting,
    // connected and disconnected events must not supersede the user's read.
    if (!switching && manualRead.current === remoteRequest.current) return
    if (currentSessionState !== 'connected' && !allowConnect) {
      setRemoteLoading(false)
      return
    }
    // An unvisited session starts at its own home, including after manual connect.
    const target = sftpSessionReadPath(sessionId, switching ? null : remoteResult, remoteViewsRef.current)
    void loadRemoteRef.current(target, sessionId, { allowConnect })
  }, [sessionId, sessionPendingOnly, hidden, currentSessionState])

  // Manual handling entry: open a specific remote file in the editor once per request.
  useLayoutEffect(() => {
    if (hidden || !menuTarget?.path) return
    if (menuTarget === lastPathTargetRef.current) return
    if (!sshSessions.some((s) => s.id === menuTarget.id)) return
    if (editorDirty.current || editor?.detached || prompt || conflicts.length) {
      lastPathTargetRef.current = menuTarget
      previousTarget.current = menuTarget
      notify(t('请先处理未保存的文件或当前文件操作，再重新定位'), 'error')
      return
    }
    // Agent navigation supersedes the bookmark even on the very same host.
    closeBookmarks()
    setSessionId(menuTarget.id)
  }, [hidden, menuTarget, sshSessions, closeBookmarks, editor?.detached, prompt, conflicts, notify])

  useEffect(() => {
    if (hidden || !agentPathPending || !menuTarget?.path || menuTarget === lastPathTargetRef.current) return
    lastPathTargetRef.current = menuTarget
    if (sessionPendingOnly || !sshSessions.some((s) => s.id === sessionId)) return
    pendingRemoteSelectionRef.current[sessionId] = null
    if (followedCwd) lastFollowedCwdRef.current = `${sessionId}:${followedCwd}`
    setEditor({ sessionId, path: menuTarget.path })
    const dir = menuTarget.path.includes('/')
      ? menuTarget.path.slice(0, menuTarget.path.lastIndexOf('/')) || '/'
      : '/'
    setRemoteNav((prev) => sftpNavigate(prev, normalizeRemotePath(dir)))
    void loadRemote(dir, menuTarget.id, { allowConnect: true })
  }, [hidden, agentPathPending, menuTarget, sessionId, sessionPendingOnly, sshSessions, followedCwd, loadRemote])

  // Follow the terminal's current directory reported through OSC 7.
  useEffect(() => {
    if (!followedCwd || !sessionId || hidden || sessionPendingOnly || currentSessionState !== 'connected') return
    if (invalidatedCwds.current.get(sessionId) === followedCwd) return
    const key = `${sessionId}:${followedCwd}`
    if (bookmarkOpeningRef.current) {
      // Remember OSC 7 notifications that arrive mid-jump so a failed jump
      // does not replay the stale directory afterwards.
      lastFollowedCwdRef.current = key
      return
    }
    if (!followCwd || followPaused) return
    if (lastFollowedCwdRef.current === key) return
    lastFollowedCwdRef.current = key
    cancelBookmarkJump()
    setRemoteNav((prev) => sftpNavigate(prev, followedCwd))
    void loadRemote(followedCwd, sessionId)
  }, [followCwd, followPaused, followedCwd, sessionId, sessionPendingOnly, currentSessionState, hidden, loadRemote, cancelBookmarkJump])

  // A queued refresh belongs to the host visible when the transfer completed.
  useLayoutEffect(() => {
    setTransferRefreshPending(false)
    if (transferRefreshTimer.current !== null) {
      window.clearTimeout(transferRefreshTimer.current)
      transferRefreshTimer.current = null
    }
  }, [hidden, sessionId])

  // Pausing follow and any in-flight jump belong to one session only.
  useLayoutEffect(() => {
    setFollowPaused(false)
    closeBookmarks()
  }, [sessionId, closeBookmarks])

  // A disconnect or new connection generation invalidates an in-flight jump
  // and never inherits the paused follow state of the previous connection.
  useLayoutEffect(() => {
    if (currentSessionState === 'connected' && !sessionPendingOnly) return
    cancelBookmarkJump()
    setFollowPaused(false)
    lastFollowedCwdRef.current = ''
  }, [currentSessionState, sessionPendingOnly, sessionId, cancelBookmarkJump])

  // Collapsing the file area cancels an uncommitted bookmark jump.
  useLayoutEffect(() => {
    if (!hidden) return
    closeBookmarks()
    remoteRequest.current += 1
    setRemoteLoading(false)
  }, [hidden, closeBookmarks])

  function resumeFollow(): void {
    cancelBookmarkJump()
    setFollowPaused(false)
    lastFollowedCwdRef.current = ''
    if (!followCwd || !followedCwd || !sessionId) return
    if (invalidatedCwds.current.get(sessionId) === followedCwd) return
    // Only jump to the latest valid OSC 7 directory of the current connection.
    lastFollowedCwdRef.current = `${sessionId}:${followedCwd}`
    setRemoteNav((prev) => sftpNavigate(prev, followedCwd))
    void loadRemote(followedCwd, sessionId)
  }

  async function openBookmark(
    bookmark: SftpBookmark,
    includeLocal: boolean
  ): Promise<BookmarkOpenOutcome> {
    const sid = pathsRef.current.sessionId
    if (hiddenRef.current || bookmarkOpeningRef.current || conflicts.length || editor || prompt) {
      return { ok: false, error: t('打开书签已取消') }
    }
    if (!sid || sid !== bookmark.sessionId) {
      return { ok: false, error: t('书签不属于当前会话，请在对应的文件面板中打开') }
    }
    if (pendingOnlySetRef.current.has(sid)) {
      return { ok: false, error: t('该窗格待连接，请先点击“连接此窗格”后再打开书签') }
    }
    if (stateRef.current[sid] !== 'connected') {
      return { ok: false, error: t('连接已断开，未切换目录。重新连接后请再次打开书签') }
    }
    const seq = ++bookmarkSeqRef.current
    bookmarkOpeningRef.current = true
    setBookmarkOpening(true)
    // Invalidate any automatic load started before this explicit jump.
    remoteRequest.current += 1
    if (includeLocal && bookmark.localPath) localRequest.current += 1
    const res = await window.remoteApi.bookmarks.open({
      id: bookmark.id,
      version: bookmark.version,
      includeLocal: Boolean(bookmark.localPath) && includeLocal
    }).catch(() => ({ ok: false as const, error: t('打开书签失败') }))
    if (!mountedRef.current) {
      return { ok: false, error: t('打开书签已取消') }
    }
    const currentSeq = bookmarkJumpResultIsCurrent({
      requestSeq: seq,
      activeSeq: bookmarkSeqRef.current,
      hidden: hiddenRef.current,
      currentSessionId: pathsRef.current.sessionId,
      requestSessionId: sid
    })
    if (currentSeq) {
      bookmarkOpeningRef.current = false
      setBookmarkOpening(false)
    }
    if (!currentSeq) return { ok: false, cancelled: true }
    if (!res.ok) {
      if (!stateRef.current[sid] || stateRef.current[sid] !== 'connected') {
        return {
          ok: false,
          error: t('连接已断开，未切换目录。重新连接后请再次打开书签')
        }
      }
      return { ok: false, error: res.error, localFailed: 'failedSide' in res && res.failedSide === 'local' }
    }
    const result = res.data
    if (result.sessionId !== pathsRef.current.sessionId) {
      return { ok: false, error: t('当前会话已变化，未切换目录') }
    }
    const previousRemotePath = remoteNavRef.current.path
    const nextRemote = {
      path: result.remote.path,
      history:
        previousRemotePath === result.remote.path
          ? remoteNavRef.current.history
          : [...remoteNavRef.current.history, previousRemotePath].slice(-50)
    }
    if (previousRemotePath === result.remote.path) {
      const existing = result.remote.entries.map((entry) => entry.path)
      setRemoteSelected((prev) => new Set(filterExistingSelection([...prev], existing)))
    } else {
      setRemoteSelected(new Set())
    }
    remoteAnchorRef.current = null
    setRemoteNav(nextRemote)
    remoteNavRef.current = nextRemote
    setRemoteResult({ id: sid, listing: result.remote })
    setRemoteError('')
    setRemoteLoading(false)
    pendingRemoteSelectionRef.current[sid] = null

    if (result.local) {
      const previousLocalPath = localNavRef.current.path
      const nextLocal = {
        path: result.local.path,
        history:
          previousLocalPath === result.local.path
            ? localNavRef.current.history
            : [...localNavRef.current.history, previousLocalPath].slice(-50)
      }
      if (previousLocalPath === result.local.path) {
        const existing = result.local.entries.map((entry) => entry.path)
        setLocalSelected((prev) => new Set(filterExistingSelection([...prev], existing)))
      } else {
        setLocalSelected(new Set())
      }
      localAnchorRef.current = null
      setLocalNav(nextLocal)
      localNavRef.current = nextLocal
      setLocalListing(result.local)
      setLocalError('')
      setLocalLoading(false)
    }

    if (followCwdRef.current) {
      setFollowPaused(true)
      if (followedCwdRef.current) {
        lastFollowedCwdRef.current = `${sid}:${followedCwdRef.current}`
      }
    }
    return { ok: true }
  }

  // Reveal the transfer queue when the bottom tool entry asks for it.
  useEffect(() => {
    if (queueOpenRequest > 0) setQueueOpen(true)
  }, [queueOpenRequest])

  // Report active/failed transfer counts for the always-visible tool entry.
  useEffect(() => {
    onTransferSummary?.(summarizeTransfers(transfers))
  }, [transfers, onTransferSummary])

  // Dismiss context menus on outside click / Escape.
  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [contextMenu])

  pathsRef.current = {
    local: localListing?.path,
    remote: remoteListing?.path,
    sessionId
  }

  const upload = useCallback(
    async (localPaths: string[], remoteDir: string) => {
      if (!sessionId) {
        notify(t('请先选择 SSH 会话'), 'error')
        return
      }
      if (!remoteDir) {
        notify(t('请先打开远端目录'), 'error')
        return
      }
      const res = await window.remoteApi.sftp.upload({
        sessionId,
        localPaths,
        remoteDir,
        conflictPolicy: policy
      })
      if (!res.ok) notify(res.error, 'error')
      else notify(t('已加入上传队列：{count} 项', { count: res.data.length }))
    },
    [sessionId, policy, notify]
  )

  const download = useCallback(
    async (remotePaths: string[], localDir: string) => {
      if (!sessionId) {
        notify(t('请先选择 SSH 会话'), 'error')
        return
      }
      if (!localDir) {
        notify(t('请先打开本地目录'), 'error')
        return
      }
      const res = await window.remoteApi.sftp.download({
        sessionId,
        remotePaths,
        localDir,
        conflictPolicy: policy
      })
      if (!res.ok) notify(res.error, 'error')
      else notify(t('已加入下载队列：{count} 项', { count: res.data.length }))
    },
    [sessionId, policy, notify]
  )

  const handleLocalToggle = useCallback(
    (path: string, mode: 'single' | 'toggle' | 'range') => {
      const entries = localListing?.entries ?? []
      setLocalSelected((prev) => {
        if (mode === 'single') {
          localAnchorRef.current = path
          return new Set([path])
        }
        if (mode === 'toggle') {
          const next = new Set(prev)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          localAnchorRef.current = path
          return next
        }
        const anchor = localAnchorRef.current
        if (!anchor) return new Set([path])
        const from = entries.findIndex((e) => e.path === anchor)
        const to = entries.findIndex((e) => e.path === path)
        if (from === -1 || to === -1) return new Set([path])
        const [start, end] = from <= to ? [from, to] : [to, from]
        const next = new Set(prev)
        for (let i = start; i <= end; i++) next.add(entries[i].path)
        return next
      })
    },
    [localListing]
  )

  const handleRemoteToggle = useCallback(
    (path: string, mode: 'single' | 'toggle' | 'range') => {
      const entries = remoteListing?.entries ?? []
      setRemoteSelected((prev) => {
        if (mode === 'single') {
          remoteAnchorRef.current = path
          return new Set([path])
        }
        if (mode === 'toggle') {
          const next = new Set(prev)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          remoteAnchorRef.current = path
          return next
        }
        const anchor = remoteAnchorRef.current
        if (!anchor) return new Set([path])
        const from = entries.findIndex((e) => e.path === anchor)
        const to = entries.findIndex((e) => e.path === path)
        if (from === -1 || to === -1) return new Set([path])
        const [start, end] = from <= to ? [from, to] : [to, from]
        const next = new Set(prev)
        for (let i = start; i <= end; i++) next.add(entries[i].path)
        return next
      })
    },
    [remoteListing]
  )

  async function pickAndUpload(kind: 'files' | 'folder'): Promise<void> {
    if (!sessionId) {
      notify(t('请先选择 SSH 会话'), 'error')
      return
    }
    const res = await window.remoteApi.sftp.pickPaths({ mode: kind, multiple: kind === 'files' })
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    if (res.data.length === 0) return
    const targetDir = remoteListing?.path
    if (!targetDir) {
      notify(t('请先打开远端目录'), 'error')
      return
    }
    await upload(res.data, targetDir)
  }

  async function pickAndDownload(): Promise<void> {
    const paths = [...remoteSelected]
    if (paths.length === 0) {
      notify(t('请先在远端列表中选中文件或目录'), 'error')
      return
    }
    if (!localListing?.path) {
      notify(t('请先打开本地目录'), 'error')
      return
    }
    await download(paths, localListing.path)
  }

  async function handleResolveConflict(
    request: ConflictRequest,
    action: ConflictAction,
    applyAll: boolean
  ): Promise<void> {
    const res = await window.remoteApi.sftp.resolveConflict({
      requestId: request.requestId,
      action,
      applyAll
    })
    if (!res.ok) notify(res.error, 'error')
    else setConflicts((prev) => prev.filter((c) => c.requestId !== request.requestId))
  }

  async function handleCancel(id: string): Promise<void> {
    const res = await window.remoteApi.sftp.cancelTransfer(id)
    if (!res.ok) notify(res.error, 'error')
  }

  async function handleRetry(id: string): Promise<void> {
    const res = await window.remoteApi.sftp.retryTransfer(id)
    if (!res.ok) notify(res.error, 'error')
  }

  async function handleClearFinished(): Promise<void> {
    const res = await window.remoteApi.sftp.clearFinished()
    if (!res.ok) notify(res.error, 'error')
    else setTransfers((prev) => prev.filter((t) => t.state === 'queued' || t.state === 'running'))
  }

  function openPrompt(mode: PromptState['mode'], targetPath: string, initial: string): void {
    setContextMenu(null)
    setPrompt({ mode, targetPath, initial })
    setPromptValue(initial)
    setPromptError('')
  }

  async function submitPrompt(): Promise<void> {
    if (!prompt || promptBusy) return
    if (!sessionId) {
      notify(t('请先选择 SSH 会话'), 'error')
      return
    }
    const value = promptValue.trim()
    if (!value) {
      setPromptError(prompt.mode === 'mkdir' ? t('目录名不能为空') : t('新名称不能为空'))
      return
    }
    if (value.includes('/') || value.includes('\\')) {
      setPromptError(t('名称不能包含路径分隔符'))
      return
    }
    setPromptBusy(true)
    setPromptError('')
    const res =
      prompt.mode === 'mkdir'
        ? await window.remoteApi.sftp.createDir({
            sessionId,
            dir: prompt.targetPath,
            name: value
          })
        : await window.remoteApi.sftp.rename({
            sessionId,
            path: prompt.targetPath,
            newName: value
          })
    setPromptBusy(false)
    if (!mountedRef.current) return
    if (!res.ok) {
      setPromptError(res.error)
      return
    }
    setPrompt(null)
    notify(
      prompt.mode === 'mkdir'
        ? t('已新建目录：{name}', { name: value })
        : t('已重命名为：{name}', { name: value })
    )
    await loadRemote(remoteListing?.path, sessionId, { allowConnect: true })
  }

  async function handleDeleteEntries(entries: SftpEntry[]): Promise<void> {
    if (!sessionId) {
      notify(t('请先选择 SSH 会话'), 'error')
      return
    }
    if (entries.length === 0) return
    const names = entries.map((e) => e.name)
    const sep = t('、')
    const label =
      entries.length <= 3 ? names.join(sep) : `${names.slice(0, 3).join(sep)} ${t('等 {count} 项', { count: entries.length })}`
    const extra = entries.some((e) => e.isDirectory) ? t('（目录会连同其中的所有内容递归删除）') : ''
    if (!window.confirm(t('确认删除远端 {label}？{extra}\n此操作不可恢复。', { label, extra }))) return
    const res = await window.remoteApi.sftp.delete({
      sessionId,
      paths: entries.map((e) => e.path)
    })
    if (!res.ok) {
      notify(res.error, 'error')
      return
    }
    notify(t('已删除 {count} 项', { count: res.data }))
    setRemoteSelected(new Set())
    await loadRemote(remoteListing?.path, sessionId, { allowConnect: true })
  }

  function handleRemoteContextMenu(e: React.MouseEvent, entry: SftpEntry | null): void {
    setContextMenu({ x: e.clientX, y: e.clientY, entry })
  }

  function selectedRemoteEntries(): SftpEntry[] {
    const entries = remoteListing?.entries ?? []
    return entries.filter((e) => remoteSelected.has(e.path))
  }

  function contextMenuEntries(): SftpEntry[] {
    if (!contextMenu) return []
    if (contextMenu.entry) {
      if (remoteSelected.has(contextMenu.entry.path)) {
        const picked = selectedRemoteEntries()
        if (picked.length > 0) return picked
      }
      return [contextMenu.entry]
    }
    return []
  }

  const selectedSession = sshSessions.find((s) => s.id === sessionId)
  const sessionState = currentSessionState
  // A one-shot SSH connection can close before React commits its listing.
  // Derive the empty-state prompt from this render so it cannot hide a successful read.
  const remoteHint = !sessionId
    ? t('请先选择一个 SSH 会话')
    : sessionPendingOnly
      ? t('该窗格待连接，请先点击“连接此窗格”后再浏览远程文件')
      : remoteError || (!remoteListing && sessionState === 'disconnected'
          ? t('会话未连接。点击刷新可临时连接并浏览目录。')
          : '')
  const activeTransfers = transfers.filter((t) => t.state === 'running' || t.state === 'queued').length
  const currentConflict = conflicts[0] ?? null
  const bookmarkSession = selectedSession
  const bookmarkCanOpen = Boolean(
    bookmarkSession &&
      bookmarkSession.id === sessionId &&
      !pendingOnlySelected &&
      !remoteLoading && !localLoading &&
      sessionState === 'connected' &&
      remoteListing
  )
  const bookmarkUnavailableReason = pendingOnlySelected
    ? t('该窗格待连接，请先点击“连接此窗格”后再打开书签')
    : sessionState !== 'connected'
      ? t('连接已断开，未切换目录。重新连接后请再次打开书签')
      : !remoteListing
        ? t('请先成功读取当前目录后再打开书签')
        : undefined

  let compareBlockedReason = ''
  if (!selectedSession) compareBlockedReason = t('请先选择一个 SSH 会话')
  else if (pendingOnlySelected) compareBlockedReason = t('该窗格待连接，请先点击“连接此窗格”后再比较目录')
  else if (sessionState !== 'connected') compareBlockedReason = t('会话未连接，请先连接后再比较目录')
  else if (bookmarkOpening) compareBlockedReason = t('正在打开书签，请稍候再比较目录')
  else if (bookmarksOpen) compareBlockedReason = t('请先关闭书签或当前弹窗后再比较目录')
  else if (localLoading || remoteLoading) compareBlockedReason = t('正在读取目录，请等待读取完成后再比较目录')
  else if (editor || prompt || currentConflict) {
    compareBlockedReason = t('请先关闭当前编辑、输入或冲突弹窗后再比较目录')
  } else if (localError) compareBlockedReason = t('请先刷新本地目录')
  else if (!localListing) compareBlockedReason = t('请先加载本地目录后再比较')
  else if (remoteError) compareBlockedReason = t('请先刷新远端目录')
  else if (!remoteListing) compareBlockedReason = t('请先加载远端目录后再比较')

  const compareTargetValid = Boolean(
    compareTarget &&
      selectedSession &&
      selectedSession.id === compareTarget.sessionId &&
      sessionState === 'connected' &&
      !pendingOnlySelected &&
      bookmarkTargetFingerprint(selectedSession) === compareTarget.targetFingerprint &&
      localListing?.path === compareTarget.localRoot &&
      remoteListing?.path === compareTarget.remoteRoot
  )

  const openCompareDialog = (): void => {
    if (
      compareBlockedReason ||
      !selectedSession ||
      !localListing ||
      !remoteListing
    ) {
      return
    }
    setCompareTarget({
      sessionId: selectedSession.id,
      sessionName: selectedSession.name,
      userHostPort: `${selectedSession.username}@${selectedSession.host}:${selectedSession.port}`,
      localRoot: localListing.path,
      remoteRoot: remoteListing.path,
      targetFingerprint: bookmarkTargetFingerprint(selectedSession)
    })
    setBookmarksOpen(false)
  }

  const closeCompareDialog = (): void => {
    setCompareTarget(null)
    requestAnimationFrame(() => {
      const button = compareButtonRef.current
      if (button && !button.disabled) {
        button.focus()
      } else if (localListingRef.current && localListRef.current) {
        localListRef.current.focus()
      } else {
        remoteListRef.current?.focus()
      }
    })
  }

  const localDropPaths = (paths: string[], targetDir: string, draggedSide: 'local' | 'remote'): void => {
    if (bookmarkOpening) return
    if (draggedSide === 'remote') void download(paths, targetDir)
    else void upload(paths, targetDir)
  }
  const remoteDropPaths = (paths: string[], targetDir: string, draggedSide: 'local' | 'remote'): void => {
    if (bookmarkOpening) return
    if (draggedSide === 'local') void upload(paths, targetDir)
    else void download(paths, targetDir)
  }

  return (
    <section
      className={`sftp-drawer${hidden ? ' is-dock-hidden' : ''}`}
      style={height === undefined ? undefined : { height: `${height}px` }}
    >
      {bookmarkSession && bookmarksOpen && !hidden && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            event.preventDefault()
            dismissBookmarks()
          }}
        >
          <SftpBookmarksPanel
            session={bookmarkSession}
            mode="panel"
            canOpen={bookmarkCanOpen && !bookmarkOpening}
            unavailableReason={bookmarkUnavailableReason}
            currentRemotePath={bookmarkCanOpen ? remoteListing?.path : null}
            currentLocalPath={localListing?.path ?? null}
            onOpen={openBookmark}
            onCancelOpen={cancelBookmarkJump}
            onOpenSuccess={() => {
              setBookmarksOpen(false)
              remoteListRef.current?.focus()
            }}
            onClose={dismissBookmarks}
            onNotice={notify}
          />
        </div>
      )}
      <div className="drawer-header">
        <div className="drawer-title">
          <strong>{t('文件传输 · SFTP')}</strong>
          <span className="drawer-sub">
            {t('双栏浏览 · 拖拽上传下载 · 传输队列与冲突处理')}
          </span>
        </div>
        <div className="sftp-head-tools">
          <label className="sftp-check">
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => setShowHidden(e.target.checked)}
            />
            {t('显示隐藏文件')}
          </label>
          {followPaused && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              data-testid="sftp-follow-paused"
              title={t('终端目录跟随已暂停，点击恢复并转到最新目录')}
              onClick={resumeFollow}
            >
              {t('已暂停跟随 · 恢复')}
            </button>
          )}
          <label className="sftp-check" title={t('根据终端 OSC 7 序列自动切换到终端当前目录')}>
            <input
              type="checkbox"
              checked={followCwd}
              onChange={(e) => {
                setFollowPaused(false)
                lastFollowedCwdRef.current = ''
                setFollowCwd(e.target.checked)
              }}
            />
            {t('跟随终端目录')}
          </label>
          <select
            className="sftp-policy-select"
            value={policy}
            onChange={(e) => setPolicy(e.target.value as ConflictPolicy)}
            title={t('覆盖冲突处理策略')}
          >
            <option value="ask">{t('冲突时询问')}</option>
            <option value="overwrite">{t('直接覆盖')}</option>
            <option value="skip">{t('跳过已存在')}</option>
            <option value="rename">{t('自动重命名')}</option>
          </select>
          <button type="button" className="icon-btn" onClick={onClose} title={t('收起文件面板')}>
            {t('收起 ×')}
          </button>
        </div>
      </div>

      <div className="sftp-toolbar">
        <select
          className="sftp-session-select"
          value={sessionId}
          onChange={(e) => {
            cancelBookmarkJump()
            explicitConnectRef.current = e.target.value
            setSessionId(e.target.value)
          }}
          disabled={sshSessions.length === 0}
        >
          {sshSessions.length === 0 ? (
            <option value="">{t('无可用 SSH 会话')}</option>
          ) : (
            sshSessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.host}:{s.port})
                {states[s.id] === 'connected' ? t(' · 已连接') : ''}
              </option>
            ))
          )}
        </select>
        <span
          className={`sftp-conn-badge status-${pendingOnlySelected ? 'disconnected' : sessionState}`}
          title={pendingOnlySelected ? t('该窗格待连接，请先点击“连接此窗格”') : undefined}
        >
          {selectedSession
            ? pendingOnlySelected
              ? t('待连接')
              : t(connectionText[sessionState])
            : t('未选择会话')}
        </span>
        <button
          type="button"
          ref={bookmarkButtonRef}
          className={`btn-ghost btn-xs bookmark-btn${bookmarksOpen ? ' is-active' : ''}`}
          disabled={!selectedSession || Boolean(editor || prompt || currentConflict)}
          aria-expanded={bookmarksOpen}
          title={
            selectedSession
              ? t('按会话保存和打开常用远端目录')
              : t('请先选择一个 SSH 会话')
          }
          data-testid="sftp-bookmarks"
          onClick={() => {
            if (bookmarksOpen) closeBookmarks()
            else setBookmarksOpen(true)
          }}
        >
          {t('书签')}
        </button>
        <span
          className="sftp-compare-trigger"
          title={
            compareBlockedReason ||
            t('只读比较本地与远端目录的名称、类型、大小和修改时间')
          }
        >
          <button
            type="button"
            ref={compareButtonRef}
            className={`btn-ghost btn-xs${compareTarget ? ' is-active' : ''}`}
            disabled={Boolean(compareBlockedReason)}
            aria-label={
              compareBlockedReason
                ? t('目录比较：{reason}', { reason: compareBlockedReason })
                : t('目录比较')
            }
            data-testid="sftp-compare-open"
            onClick={openCompareDialog}
          >
            {t('目录比较')}
          </button>
        </span>
        <div className="sftp-actions">
          <button
            type="button"
            className="btn-primary btn-xs"
            onClick={() => void pickAndUpload('files')}
          >
            {t('上传文件…')}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => void pickAndUpload('folder')}
          >
            {t('上传文件夹…')}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => void pickAndDownload()}
          >
            {t('下载选中 ({count})', { count: remoteSelected.size })}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!remoteListing}
            onClick={() => remoteListing && openPrompt('mkdir', remoteListing.path, '')}
          >
            {t('新建目录')}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={remoteSelected.size === 0}
            onClick={() => void handleDeleteEntries(selectedRemoteEntries())}
          >
            {t('删除选中 ({count})', { count: remoteSelected.size })}
          </button>
          <button
            type="button"
            className="btn-primary btn-xs"
            disabled={localSelected.size === 0 || !remoteListing}
            onClick={() =>
              remoteListing && void upload([...localSelected], remoteListing.path)
            }
          >
            {t('上传选中 ({count})', { count: localSelected.size })}
          </button>
        </div>
      </div>

      <div
        className="sftp-split"
        ref={splitContainerRef}
        style={
          split.metrics.measured
            ? {
                gridTemplateColumns: `${split.left}px ${SFTP_SPLIT_DIVIDER}px ${split.right}px`
              }
            : undefined
        }
      >
        <FileBrowser
          side="local"
          listFocusRef={localListRef}
          listing={localListing}
          loading={localLoading}
          error={localError}
          selected={localSelected}
          showHidden={showHidden}
          disabled={false}
          canBack={localNav.history.length > 0}
          scrollScope="local"
          scrollMemory={scrollMemoryRef.current}
          onRememberScroll={rememberScrollFor}
          onPathSubmit={(p) => navigateLocal(p)}
          onNavigate={(p) => navigateLocal(p)}
          onBack={backLocal}
          onRefresh={() => {
            cancelBookmarkJump()
            void loadLocal(localListing?.path)
          }}
          onToggleSelect={handleLocalToggle}
          onDropPaths={localDropPaths}
          onDropFiles={(files) => {
            const paths = files
              .map((f) => window.remoteApi.sftp.getPathForFile(f))
              .filter((p) => p.length > 0)
            if (paths.length > 0 && remoteListing) void upload(paths, remoteListing.path)
          }}
        />
        <PanelResizer
          side="sftp-split"
          value={split.left}
          min={split.metrics.min}
          max={split.metrics.max}
          disabled={!split.metrics.measured || !split.metrics.resizable}
          onPreview={previewSplitLeft}
          onCommit={commitSplitLeft}
          onCancel={cancelSplitLeft}
          onStep={stepSplitLeft}
          onReset={resetSplitLeft}
        />
        <FileBrowser
          side="remote"
          listFocusRef={remoteListRef}
          listing={remoteListing}
          loading={remoteLoading}
          error={remoteHint}
          selected={remoteSelected}
          showHidden={showHidden}
          disabled={!sessionId}
          canBack={remoteNav.history.length > 0}
          scrollScope={`remote:${sessionId}`}
          scrollMemory={scrollMemoryRef.current}
          onRememberScroll={rememberScrollFor}
          onPathSubmit={(p) => navigateRemote(normalizeRemotePath(p))}
          onNavigate={(p) => navigateRemote(p)}
          onBack={backRemote}
          onRefresh={() => {
            cancelBookmarkJump()
            void loadRemote(remoteListing?.path, sessionId, { allowConnect: true })
          }}
          onToggleSelect={handleRemoteToggle}
          onDropPaths={remoteDropPaths}
          onOpenEntry={(entry) => {
            if (!entry.isDirectory) setEditor({ sessionId, path: entry.path })
          }}
          onEntryContextMenu={handleRemoteContextMenu}
          onDropFiles={(files, targetDir) => {
            const paths = files
              .map((f) => window.remoteApi.sftp.getPathForFile(f))
              .filter((p) => p.length > 0)
            if (paths.length > 0) void upload(paths, targetDir)
          }}
        />
      </div>

      <div className="sftp-queue">
        <div className="sftp-queue-head">
          <button
            type="button"
            className="queue-toggle"
            onClick={() => setQueueOpen((v) => !v)}
          >
            {queueOpen ? '▾' : '▸'} {t('传输队列')} {activeTransfers > 0 ? t('· 进行中 {count}', { count: activeTransfers }) : ''}
            {transfers.length > 0 ? t(' · 共 {count} 项', { count: transfers.length }) : ''}
          </button>
          <div className="queue-tools">
            <button
              type="button"
              className="icon-btn"
              disabled={!transfers.some((t) => !['queued', 'running'].includes(t.state))}
              onClick={() => void handleClearFinished()}
            >
              {t('清空已完成')}
            </button>
          </div>
        </div>
        {queueOpen && (
          <div className="sftp-queue-list">
            {transfers.length === 0 && <div className="sftp-hint">{t('暂无传输任务')}</div>}
            {transfers.map((item) => {
              const pct =
                item.state === 'completed'
                  ? 100
                  : item.size > 0
                    ? Math.min(100, Math.floor((item.transferred / item.size) * 100))
                    : 0
              return (
                <div key={item.id} className={`queue-item state-${item.state}`}>
                  <span className="queue-dir" title={item.direction === 'upload' ? t('上传') : t('下载')}>
                    {item.direction === 'upload' ? '↑' : '↓'}
                  </span>
                  <span className="queue-name" title={`${item.localPath} ↔ ${item.remotePath}`}>
                    {item.name}
                    {item.kind === 'directory' && <span className="sftp-tag">DIR</span>}
                  </span>
                  <div className="queue-progress">
                    <div className="queue-bar" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="queue-meta mono">
                    {item.kind === 'directory'
                      ? t(stateText[item.state])
                      : `${pct}% · ${formatBytes(item.transferred)}/${formatBytes(item.size)}`}
                    {item.state === 'running' && item.speedBps > 0
                      ? ` · ${formatBytes(item.speedBps)}/s · ${formatEta(item.etaSeconds)}`
                      : ''}
                  </span>
                  <span className={`queue-state state-${item.state}`}>{t(stateText[item.state])}</span>
                  {item.error && (
                    <span className="queue-error" title={item.error}>
                      {item.error}
                    </span>
                  )}
                  <span className="queue-actions">
                    {(item.state === 'running' || item.state === 'queued') && (
                      <button
                        type="button"
                        className="icon-btn danger"
                        onClick={() => void handleCancel(item.id)}
                        title={t('取消传输')}
                      >
                        {t('取消')}
                      </button>
                    )}
                    {(item.state === 'failed' || item.state === 'cancelled') && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void handleRetry(item.id)}
                        title={t('重新传输')}
                      >
                        {t('重试')}
                      </button>
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {contextMenu.entry?.isDirectory && (
            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                const entry = contextMenu.entry
                setContextMenu(null)
                if (entry) navigateRemote(entry.path)
              }}
            >
              {t('打开目录')}
            </button>
          )}
          {contextMenu.entry && !contextMenu.entry.isDirectory && (
            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                const entry = contextMenu.entry
                setContextMenu(null)
                if (entry) setEditor({ sessionId, path: entry.path })
              }}
            >
              {t('编辑')}
            </button>
          )}
          <button
            type="button"
            className="context-menu-item"
            onClick={() => {
              const entry = contextMenu.entry
              setContextMenu(null)
              if (!remoteListing) return
              const dir = entry && entry.isDirectory ? entry.path : remoteListing.path
              openPrompt('mkdir', dir, '')
            }}
          >
            {t('新建目录…')}
          </button>
          {contextMenu.entry && (
            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                const entry = contextMenu.entry
                setContextMenu(null)
                if (entry) openPrompt('rename', entry.path, entry.name)
              }}
            >
              {t('重命名…')}
            </button>
          )}
          {contextMenu.entry && (
            <button
              type="button"
              className="context-menu-item danger"
              onClick={() => {
                const entries = contextMenuEntries()
                setContextMenu(null)
                void handleDeleteEntries(entries)
              }}
            >
              {t('删除{n}', { n: contextMenuEntries().length > 1 ? ` (${contextMenuEntries().length})` : '' })}
            </button>
          )}
          <button
            type="button"
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null)
              void loadRemote(remoteListing?.path, sessionId, { allowConnect: true })
            }}
          >
            {t('刷新')}
          </button>
        </div>
      )}

      {prompt && (
        <div className="modal-backdrop" onMouseDown={() => !promptBusy && setPrompt(null)}>
          <div className="modal prompt-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{prompt.mode === 'mkdir' ? t('新建远端目录') : t('重命名远端条目')}</h2>
            </div>
            <form
              className="modal-form"
              onSubmit={(e) => {
                e.preventDefault()
                void submitPrompt()
              }}
            >
              <p className="form-hint mono">{prompt.targetPath}</p>
              <label>
                {prompt.mode === 'mkdir' ? t('目录名') : t('新名称')}
                <input
                  autoFocus
                  value={promptValue}
                  onChange={(e) => setPromptValue(e.target.value)}
                  placeholder={prompt.mode === 'mkdir' ? t('例如 logs') : t('输入新名称')}
                />
              </label>
              {promptError && <div className="form-error">{promptError}</div>}
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={promptBusy}
                  onClick={() => setPrompt(null)}
                >
                  {t('取消')}
                </button>
                <button type="submit" className="btn-primary" disabled={promptBusy}>
                  {promptBusy
                    ? t('处理中…')
                    : prompt.mode === 'mkdir'
                      ? t('创建')
                      : t('重命名')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editor && (
        <SftpFileEditor
          key={JSON.stringify([editor.sessionId, editor.path])}
          sessionId={editor.sessionId}
          path={editor.path}
          detached={editor.detached}
          onClose={() => setEditor(null)}
          onSaved={() => void loadRemote(pathsRef.current.remote, editor.sessionId)}
          onNotice={notify}
          onDirtyChange={handleEditorDirty}
          onAttachSnippet={editor.detached ? undefined : onAttachFileSnippet}
        />
      )}

      {compareTarget && !hidden && (
        <SftpCompareDialog
          target={compareTarget}
          targetValid={compareTargetValid}
          blockedByOtherModal={Boolean(currentConflict || prompt || editor)}
          onClose={closeCompareDialog}
        />
      )}

      {currentConflict && (
        <ConflictDialog
          request={currentConflict}
          onResolve={(action, applyAll) =>
            void handleResolveConflict(currentConflict, action, applyAll)
          }
        />
      )}
    </section>
  )
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ConflictAction,
  ConflictPolicy,
  ConflictRequest,
  ConnectionState,
  SessionRecord,
  SftpEntry,
  SftpListing,
  TransferItem
} from '@shared/types'
import { SftpFileEditor } from './SftpFileEditor'
import { PanelResizer } from './PanelResizer'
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
  /** Resolved drawer height in pixels (0 keeps the CSS fallback). */
  height?: number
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
  onPathSubmit: (path: string) => void
  onNavigate: (path: string) => void
  onRefresh: () => void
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
    onPathSubmit,
    onNavigate,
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
  const listRef = useRef<HTMLDivElement | null>(null)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)

  useEffect(() => {
    if (listing) {
      setPathInput(listing.path)
      setActiveDir('')
    }
  }, [listing])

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
        <form
          className="sftp-path-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (pathInput.trim()) onPathSubmit(pathInput.trim())
          }}
        >
          <button
            type="button"
            className="icon-btn"
            disabled={disabled || !listing?.parent}
            title={t('上一级')}
            onClick={() => listing?.parent && onNavigate(listing.parent)}
          >
            ↑
          </button>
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
          <button type="button" className="icon-btn" disabled={disabled} title={t('刷新')} onClick={onRefresh}>
            {t('刷新')}
          </button>
        </form>
      </div>
      <div className="sftp-columns mono">
        <span>{t('名称')}</span>
        <span className="sftp-col-size">{t('大小')}</span>
        <span className="sftp-col-time">{t('修改时间')}</span>
      </div>
      <div
        className="sftp-list"
        ref={listRef}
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
                  <span className="sftp-icon">{entry.isDirectory ? '▸' : '·'}</span>
                  <span className="sftp-name-text">{entry.name}</span>
                  {entry.isSymlink && <span className="sftp-tag">LNK</span>}
                </span>
                <span className="sftp-col-size mono">{sizeText}</span>
                <span className="sftp-col-time mono">{timeText}</span>
              </div>
            )
          })}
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
  height = 0
}: SftpPanelProps): React.JSX.Element {
  useLanguage()
  const sshSessions = useMemo(() => sessions.filter((s) => s.type === 'ssh'), [sessions])
  const [sessionId, setSessionId] = useState('')
  const [policy, setPolicy] = useState<ConflictPolicy>('ask')
  const [showHidden, setShowHidden] = useState(false)

  const [localListing, setLocalListing] = useState<SftpListing | null>(null)
  const [localLoading, setLocalLoading] = useState(false)
  const [localError, setLocalError] = useState('')
  const [localSelected, setLocalSelected] = useState<Set<string>>(new Set())

  const [remoteResult, setRemoteResult] = useState<{ id: string; listing: SftpListing } | null>(null)
  const remoteListing = remoteResult?.id === sessionId ? remoteResult.listing : null
  const remoteRequest = useRef(0)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState('')
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(new Set())

  const [transfers, setTransfers] = useState<TransferItem[]>([])
  const [conflicts, setConflicts] = useState<ConflictRequest[]>([])
  const [queueOpen, setQueueOpen] = useState(true)
  const [followCwd, setFollowCwd] = useState(true)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [promptValue, setPromptValue] = useState('')
  const [promptError, setPromptError] = useState('')
  const [promptBusy, setPromptBusy] = useState(false)
  const [editorPath, setEditorPath] = useState<string | null>(null)
  const lastFollowedCwdRef = useRef<string>('')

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
  const pendingOnlySelected = Boolean(sessionId && pendingOnlySet.has(sessionId))

  // A menu request selects once. Subsequent manual choices survive list refreshes and editor close.
  const previousTarget = useRef<typeof menuTarget>(undefined)
  const previousPane = useRef<string | null>(null)
  useEffect(() => {
    if (editorPath || prompt) return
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
  }, [sshSessions, sessionId, preferredSessionId, menuTarget, editorPath, prompt, pendingOnlySet, states])

  const loadLocal = useCallback(
    async (target?: string) => {
      setLocalLoading(true)
      setLocalError('')
      const res = await window.remoteApi.sftp.listLocal(target)
      if (!mountedRef.current) return
      setLocalLoading(false)
      if (!res.ok) {
        setLocalError(res.error)
        return
      }
      setLocalListing(res.data)
      setLocalSelected(new Set())
      localAnchorRef.current = null
    },
    []
  )

  const loadRemote = useCallback(
    async (target?: string, sid?: string) => {
      const useSession = sid ?? pathsRef.current.sessionId
      if (useSession !== pathsRef.current.sessionId) return
      const request = ++remoteRequest.current
      if (!useSession) {
        setRemoteResult(null)
        setRemoteError(t('请先选择一个 SSH 会话'))
        return
      }
      if (pendingOnlySet.has(useSession)) {
        setRemoteResult(null)
        setRemoteLoading(false)
        setRemoteError(t('该窗格待连接，请先点击“连接此窗格”后再浏览远程文件'))
        return
      }
      setRemoteLoading(true)
      setRemoteError('')
      const res = await window.remoteApi.sftp.listRemote(useSession, target)
      if (!mountedRef.current || useSession !== pathsRef.current.sessionId || request !== remoteRequest.current) return
      setRemoteLoading(false)
      if (!res.ok) {
        setRemoteResult(null)
        setRemoteError(res.error)
        return
      }
      setRemoteResult({ id: useSession, listing: res.data })
      setRemoteSelected(new Set())
      remoteAnchorRef.current = null
    },
    [pendingOnlySet]
  )

  // Initial load: transfers snapshot, listeners, and local home directory.
  useEffect(() => {
    void window.remoteApi.sftp.openPanel().then((res) => {
      if (!mountedRef.current || !res.ok) return
      setTransfers(res.data.transfers)
      setConflicts(res.data.conflicts)
      for (const t of res.data.transfers) {
        if (t.state === 'completed') completedSeenRef.current.add(t.id)
      }
    })
    void loadLocal()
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
        const cur = pathsRef.current
        void loadLocal(cur.local)
        if (cur.sessionId) void loadRemote(cur.remote, cur.sessionId)
      }
    })
    const offConflict = window.remoteApi.sftp.onConflict((event) => {
      if (!mountedRef.current) return
      if (event.kind === 'open' && event.request) {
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
  }, [loadLocal, loadRemote, pendingOnlySet])

  // Load/refresh remote listing whenever the chosen session changes.
  useEffect(() => {
    setRemoteResult(null)
    setRemoteSelected(new Set())
    setContextMenu(null)
    remoteAnchorRef.current = null
    if (!sessionId) {
      setRemoteLoading(false)
      return
    }
    lastFollowedCwdRef.current = ''
    if (pendingOnlySet.has(sessionId)) {
      setRemoteLoading(false)
      setRemoteError(t('该窗格待连接，请先点击“连接此窗格”后再浏览远程文件'))
      return
    }
    void loadRemote(undefined, sessionId)
  }, [sessionId, loadRemote, pendingOnlySet])

  // Manual handling entry: open a specific remote file in the editor once per request.
  const lastPathTargetRef = useRef<{ id: string; path?: string } | null>(null)
  useEffect(() => {
    if (!menuTarget || !menuTarget.path) return
    if (menuTarget === lastPathTargetRef.current) return
    if (!sshSessions.some((s) => s.id === menuTarget.id)) return
    lastPathTargetRef.current = menuTarget
    setSessionId(menuTarget.id)
    setEditorPath(menuTarget.path)
    const dir = menuTarget.path.includes('/')
      ? menuTarget.path.slice(0, menuTarget.path.lastIndexOf('/')) || '/'
      : '/'
    void loadRemote(dir, menuTarget.id)
  }, [menuTarget, sshSessions, loadRemote])

  // Follow the terminal's current directory reported through OSC 7.
  const followedCwd = sessionId && remoteCwdBySession ? remoteCwdBySession[sessionId] : undefined
  useEffect(() => {
    if (!followCwd || !followedCwd || !sessionId) return
    const key = `${sessionId}:${followedCwd}`
    if (lastFollowedCwdRef.current === key) return
    lastFollowedCwdRef.current = key
    void loadRemote(followedCwd, sessionId)
  }, [followCwd, followedCwd, sessionId, loadRemote])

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
    await loadRemote(remoteListing?.path, sessionId)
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
    await loadRemote(remoteListing?.path, sessionId)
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
  const sessionState = sessionId ? states[sessionId] ?? 'disconnected' : 'disconnected'
  const activeTransfers = transfers.filter((t) => t.state === 'running' || t.state === 'queued').length
  const currentConflict = conflicts[0] ?? null

  const localDropPaths = (paths: string[], targetDir: string, draggedSide: 'local' | 'remote'): void => {
    if (draggedSide === 'remote') void download(paths, targetDir)
    else void upload(paths, targetDir)
  }
  const remoteDropPaths = (paths: string[], targetDir: string, draggedSide: 'local' | 'remote'): void => {
    if (draggedSide === 'local') void upload(paths, targetDir)
    else void download(paths, targetDir)
  }

  return (
    <section
      className="sftp-drawer"
      style={height === undefined ? undefined : { height: `${height}px` }}
    >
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
          <label className="sftp-check" title={t('根据终端 OSC 7 序列自动切换到终端当前目录')}>
            <input
              type="checkbox"
              checked={followCwd}
              onChange={(e) => setFollowCwd(e.target.checked)}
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
          onChange={(e) => setSessionId(e.target.value)}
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
          listing={localListing}
          loading={localLoading}
          error={localError}
          selected={localSelected}
          showHidden={showHidden}
          disabled={false}
          onPathSubmit={(p) => void loadLocal(p)}
          onNavigate={(p) => void loadLocal(p)}
          onRefresh={() => void loadLocal(localListing?.path)}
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
          listing={remoteListing}
          loading={remoteLoading}
          error={sessionId ? remoteError : t('请先选择一个 SSH 会话')}
          selected={remoteSelected}
          showHidden={showHidden}
          disabled={!sessionId}
          onPathSubmit={(p) => void loadRemote(p, sessionId)}
          onNavigate={(p) => void loadRemote(p, sessionId)}
          onRefresh={() => void loadRemote(remoteListing?.path, sessionId)}
          onToggleSelect={handleRemoteToggle}
          onDropPaths={remoteDropPaths}
          onOpenEntry={(entry) => {
            if (!entry.isDirectory) setEditorPath(entry.path)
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
                if (entry) void loadRemote(entry.path, sessionId)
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
                if (entry) setEditorPath(entry.path)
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
              void loadRemote(remoteListing?.path, sessionId)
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

      {editorPath && sessionId && (
        <SftpFileEditor
          sessionId={sessionId}
          path={editorPath}
          onClose={() => setEditorPath(null)}
          onSaved={() => void loadRemote(remoteListing?.path, sessionId)}
          onNotice={notify}
          onDirtyChange={onEditorDirtyChange}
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

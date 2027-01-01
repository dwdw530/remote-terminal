import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  AiContextCaptureInput,
  AppSettings,
  ExitDialogAction,
  ExitDialogRequest,
  AppearanceStateSnapshot,
  ConnectionState,
  HostkeyRequest,
  NegotiatedInfo,
  McpServerStatus,
  PortForwardStatus,
  SessionGroupInput,
  SessionGroupMoveInput,
  SessionGroupRecord,
  SessionRecord,
  SessionType,
  SshStateEvent,
  TerminalCwdEvent,
  CloseImpactGuard,
  UpdateInstallDecision,
  UpdateStateSnapshot
} from '@shared/types'
import {
  getFavoriteSessions,
  getRecentSessions,
  groupPathNames
} from '@shared/sessionOrg'
import { DEFAULT_APPEARANCE_SETTINGS } from '@shared/appearance'
import {
  analyzeSendText,
  shouldPreviewSend,
  summarizeSendTargets,
  type SendSnapshot,
  type SendTargetSnapshot
} from '@shared/sendGuard'
import type { ExitRiskItem } from '@shared/exitRisk'
import { TerminalFontSizeCoordinator } from './terminal/fontSizeCoordinator'
import {
  TERMINAL_FONT_WHEEL_MAX,
  TERMINAL_FONT_WHEEL_MIN,
  terminalFontSizeFromUnits,
  terminalFontUnits
} from './terminal/fontWheel'
import { terminalRegistry, type PaneSnapshot } from './terminal/registry'
import {
  acceptAppearanceSnapshot,
  applyAppearanceToDocument,
  getAppearanceSnapshot
} from './appearance'
import {
  collectPaneIds,
  removeLayoutPane,
  splitLayoutNode,
  updateSplitRatio,
  type PaneMeta,
  type SplitDirection,
  type WorkspaceTab
} from './workspace/layout'
import {
  PANEL_WIDTH_DEFAULTS,
  defaultWidthWithinLimits,
  nextPanelWidthForKey,
  panelSideLimits,
  readPanelWidths,
  resolvePanelWidths,
  writePanelWidths,
  type PanelSide,
  type PanelSideContext,
  type PanelWidthPrefs
} from './workspace/panelWidths'
import {
  SFTP_HEIGHT_DEFAULT,
  nextSftpHeightForKey,
  readSftpHeight,
  resolveSftpDrawerHeight,
  sftpDrawerLimits,
  writeSftpHeight,
  type SftpLayoutInput
} from './workspace/sftpHeight'
import {
  clearWorkspace,
  hasWorkspaceSnapshot,
  readWorkspaceSnapshot,
  restoreWorkspace,
  writeWorkspace
} from './workspace/workspaceRestore'
import { TerminalPane } from './components/TerminalPane'
import { SplitLayoutView } from './components/SplitLayoutView'
import { SessionModal } from './components/SessionModal'
import { SessionSidebar } from './components/SessionSidebar'
import { ExecDrawer } from './components/ExecDrawer'
import { SftpPanel } from './components/SftpPanel'
import { SftpBookmarksPanel } from './components/SftpBookmarksPanel'
import { MonitorPanel } from './components/MonitorPanel'
import { AgentPanel } from './components/AgentPanel'
import { PanelResizer } from './components/PanelResizer'
import { EfficiencyPanel } from './components/EfficiencyPanel'
import { PortForwardPanel } from './components/PortForwardPanel'
import { Icon } from './components/Icons'
import {
  anyDockOpen,
  terminalMinHeightForViewport,
  toggleDockTool as toggleDockToolState,
  type DockOpenState,
  type DockToolId,
  type TransferSummary
} from './workspace/dockLayout'
import { resolveWorkspaceSelection } from './workspace/sessionSelection'
import { SessionTransferModal } from './components/SessionTransferModal'
import { McpSettingsSection } from './components/McpSettingsSection'
import { AppearanceSettingsSection } from './components/AppearanceSettingsSection'
import {
  resolveDispatchTargets,
  resolveSyncTargets,
  type SyncInputState
} from '@shared/syncInput'
import { SendPreviewModal, type SendPreviewState } from './components/SendPreviewModal'
import { ExitDialogModal } from './components/ExitDialogModal'
import {
  CloseConfirmModal,
  type CloseConfirmTarget,
  type CloseOutputTarget
} from './components/CloseConfirmModal'
import {
  QuickFindModal,
  type QuickFindActionEntry,
  type QuickFindPaneEntry,
  type QuickFindSessionEntry
} from './components/QuickFindModal'
import { APP_ACTIONS, HOME_ACTIONS, actionLabel } from './workspace/appActions'
import { setLanguage, t, useLanguage } from './i18n'

function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function formatUpdateBytes(bytes: number): string {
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

function exitRiskLabel(item: { key: string; count?: number }): string {
  const count = item.count ?? 0
  switch (item.key) {
    case 'ssh':
      return t('活跃 SSH 连接：{count}', { count })
    case 'sftp':
      return t('进行中的 SFTP 传输：{count}', { count })
    case 'exec':
      return t('运行中的 Exec 任务：{count}', { count })
    case 'portForward':
      return t('运行中的端口转发：{count}', { count })
    case 'ai':
      return t('运行中的 AI 任务：{count}', { count })
    case 'pendingApproval':
      return t('待审批的 AI 操作：{count}', { count })
    case 'dirtyEditor':
      return t('未保存的远程文件编辑')
    default:
      return ''
  }
}

function HomeSessionIcon({ type }: { type: SessionType }): React.JSX.Element {
  return (
    <span className={`quick-item-icon is-${type}`} aria-hidden="true">
      {type === 'rdp' ? (
        <svg viewBox="0 0 48 48" focusable="false">
          <rect x="9" y="10" width="30" height="21" rx="3" />
          <path d="M24 31v7M16 38h16" />
        </svg>
      ) : (
        <svg viewBox="0 0 48 48" focusable="false">
          <rect x="10" y="12" width="28" height="24" rx="4" />
          <path d="M16 20l4 4-4 4m8 0h7" />
        </svg>
      )}
    </span>
  )
}

interface HomeSessionCardProps {
  session: SessionRecord
  metaLabel?: string
  metaValue?: string
  metaMono?: boolean
  isSingle: boolean
  isTotalSingle: boolean
  onOpen: (session: SessionRecord) => void
}

function HomeSessionCard({
  session,
  metaLabel,
  metaValue,
  metaMono,
  isSingle,
  isTotalSingle,
  onOpen
}: HomeSessionCardProps): React.JSX.Element {
  const secondary = metaLabel && metaValue ? { label: metaLabel, value: metaValue } : null
  const classes = [
    'quick-item',
    session.color ? `color-${session.color}` : '',
    isSingle ? 'is-single' : '',
    isTotalSingle ? 'is-total-single' : ''
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button
      type="button"
      className={classes}
      onClick={() => onOpen(session)}
      title={session.name}
    >
      <HomeSessionIcon type={session.type} />
      <span className="quick-item-main">
        <span className="quick-item-head">
          <strong className="quick-item-name" title={session.name}>
            {session.name}
          </strong>
          <span className={`proto-pill proto-${session.type}`}>
            {session.type.toUpperCase()}
          </span>
        </span>
        <span className="quick-item-address mono">
          {session.type === 'ssh' ? `${session.username || '-'}@` : ''}
          {session.host}:{session.port}
        </span>
      </span>
      {secondary && (
        <span className="quick-item-meta">
          <span className="quick-item-meta-label">{secondary.label}</span>
          <span
            className={`quick-item-meta-value${metaMono ? ' mono' : ''}`}
            title={secondary.value}
          >
            {secondary.value}
          </span>
        </span>
      )}
      <span className="quick-item-arrow" aria-hidden="true">
        <svg viewBox="0 0 12 14" focusable="false">
          <path d="M2 1l7 6-7 6" />
        </svg>
      </span>
    </button>
  )
}

export default function App(): React.JSX.Element {
  const lang = useLanguage()
  const [sessions, setSessions] = useState<SessionRecord[]>([])
  const [groups, setGroups] = useState<SessionGroupRecord[]>([])
  const [groupsLoaded, setGroupsLoaded] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [encryption, setEncryption] = useState<boolean | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const [appearance, setAppearance] = useState(getAppearanceSnapshot)
  const [settings, setSettings] = useState<AppSettings>({
    ...DEFAULT_APPEARANCE_SETTINGS,
    ...getAppearanceSnapshot().preferences,
    language: 'zh',
    closeAction: 'ask',
    autoCheckUpdates: true,
    autoDownloadUpdates: true,
    ignoredUpdateVersion: null,
    terminalLogEnabled: false,
    terminalLogDir: '',
    terminalLogStripAnsi: true,
    aiSaveHistory: true,
    restoreWorkspace: false,
    mcpEnabled: false,
    mcpPort: 18450
  })
  const [sessionsReady, setSessionsReady] = useState(false)
  const [settingsReady, setSettingsReady] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<'general' | 'appearance' | 'mcp'>('general')
  const [settingsFocusTerminalPrefs, setSettingsFocusTerminalPrefs] = useState(false)
  const [mcpStatus, setMcpStatus] = useState<McpServerStatus | null>(null)
  const [updateState, setUpdateState] = useState<UpdateStateSnapshot | null>(null)
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null)
  const [dirtyRemoteEditor, setDirtyRemoteEditor] = useState(false)
  const [installConfirm, setInstallConfirm] = useState<{
    requestId: string
    risks: ExitRiskItem[]
  } | null>(null)
  const installConfirmRef = useRef<{ requestId: string; risks: ExitRiskItem[] } | null>(null)
  installConfirmRef.current = installConfirm
  const installRequestBusyRef = useRef(false)
  const [exitDialog, setExitDialog] = useState<ExitDialogRequest | null>(null)
  const exitDialogRef = useRef<ExitDialogRequest | null>(null)
  exitDialogRef.current = exitDialog
  const [states, setStates] = useState<Record<string, ConnectionState>>({})
  const [remoteCwdBySession, setRemoteCwdBySession] = useState<Record<string, string>>({})
  const [negotiatedBySession, setNegotiatedBySession] = useState<Record<string, NegotiatedInfo>>({})
  const [hostkeyQueue, setHostkeyQueue] = useState<HostkeyRequest[]>([])
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error' } | null>(null)

  const [modalOpen, setModalOpen] = useState(false)
  const [editingSession, setEditingSession] = useState<SessionRecord | null>(null)
  const [copySource, setCopySource] = useState<SessionRecord | null>(null)
  const [modalInitialType, setModalInitialType] = useState<SessionType | undefined>(undefined)
  const [modalGroupId, setModalGroupId] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<{
    sessionId: string
    paneId: string
    tabId: string
    action: 'sftp' | 'monitor'
  } | null>(null)
  /** Sidebar "管理目录书签": offline local bookmark management, never connects or expands SFTP. */
  const [bookmarkManagerSession, setBookmarkManagerSession] = useState<SessionRecord | null>(null)
  const [panelTarget, setPanelTarget] = useState<{
    sftp?: { id: string; path?: string } | null
    monitor?: { id: string } | null
    portForward?: { id: string; key: string } | null
  }>({})
  const [execDrawerOpen, setExecDrawerOpen] = useState(false)
  const [sftpOpen, setSftpOpen] = useState(false)
  const [monitorOpen, setMonitorOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [panelPrefs, setPanelPrefs] = useState<PanelWidthPrefs>(() => readPanelWidths())
  const panelPrefsRef = useRef(panelPrefs)
  panelPrefsRef.current = panelPrefs
  const [panelViewportWidth, setPanelViewportWidth] = useState(() => window.innerWidth)
  const [sftpPref, setSftpPref] = useState<number>(() => readSftpHeight())
  const sftpPrefRef = useRef(sftpPref)
  sftpPrefRef.current = sftpPref
  const [sftpDragPreview, setSftpDragPreview] = useState<number | null>(null)
  const sftpPersistTimer = useRef<number | null>(null)
  const workspaceColRef = useRef<HTMLDivElement | null>(null)
  const [sftpLayout, setSftpLayout] = useState<SftpLayoutInput>({
    columnHeight: 0,
    otherHeight: 0
  })
  const [panelDisplayed, setPanelDisplayed] = useState<PanelWidthPrefs>(() =>
    resolvePanelWidths({
      viewportWidth: window.innerWidth,
      sidebarOpen: true,
      agentOpen: false,
      prefs: panelPrefs
    })
  )
  const panelDisplayedRef = useRef(panelDisplayed)
  panelDisplayedRef.current = panelDisplayed
  const sidebarOpenRef = useRef(sidebarOpen)
  sidebarOpenRef.current = sidebarOpen
  const agentOpenRef = useRef(agentOpen)
  agentOpenRef.current = agentOpen
  const panelPersistTimer = useRef<number | null>(null)
  const [efficiencyOpen, setEfficiencyOpen] = useState(false)
  const [portForwardOpen, setPortForwardOpen] = useState(false)
  const [transferOpen, setTransferOpen] = useState(false)
  const [portForwardCount, setPortForwardCount] = useState(0)
  const [dockCollapsed, setDockCollapsed] = useState(false)
  const [dockMaximized, setDockMaximized] = useState(false)
  const dockCollapsedRef = useRef(dockCollapsed)
  dockCollapsedRef.current = dockCollapsed
  const [transferSummary, setTransferSummary] = useState<TransferSummary>({ active: 0, failed: 0 })
  const [queueOpenRequest, setQueueOpenRequest] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight)
  const [everOpenedTools, setEverOpenedTools] = useState<Record<string, boolean>>({ sftp: true })
  const [everOpenedAgent, setEverOpenedAgent] = useState(false)
  const settingsReturnFocusRef = useRef<HTMLElement | null>(null)
  const [syncState, setSyncState] = useState<SyncInputState>({
    enabled: false,
    mode: 'tab',
    customPaneIds: []
  })
  const [syncPopoverOpen, setSyncPopoverOpen] = useState(false)
  const [sendPreview, setSendPreview] = useState<SendPreviewState | null>(null)
  const sendPreviewRef = useRef<SendPreviewState | null>(null)
  sendPreviewRef.current = sendPreview
  const sendPreviewSeqRef = useRef(0)
  const sendReturnFocusRef = useRef<HTMLElement | null>(null)
  const [closeConfirm, setCloseConfirm] = useState<{
    kind: 'pane' | 'tab'
    tabId: string
    paneIds: string[]
  } | null>(null)
  const closeConfirmRef = useRef(closeConfirm)
  closeConfirmRef.current = closeConfirm
  const closeReturnFocusRef = useRef<HTMLElement | null>(null)
  const [closeImpact, setCloseImpact] = useState<CloseImpactGuard | null>(null)
  const [quickFindOpen, setQuickFindOpen] = useState(false)
  const quickFindOpenRef = useRef(quickFindOpen)
  quickFindOpenRef.current = quickFindOpen
  const [draftPrompt, setDraftPrompt] = useState<{
    id: number
    sessionId: string
    text: string
    attachment?: AiContextCaptureInput
  } | null>(null)
  const [attachmentRequest, setAttachmentRequest] = useState<{
    id: number
    sessionId: string
    input: AiContextCaptureInput
  } | null>(null)
  const draftRequestSeqRef = useRef(0)

  const [tabs, setTabs] = useState<WorkspaceTab[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [panes, setPanes] = useState<Record<string, PaneMeta>>({})
  const [paneSnapshots, setPaneSnapshots] = useState<Record<string, PaneSnapshot>>({})
  const [pendingConnectPaneIds, setPendingConnectPaneIds] = useState<Record<string, true>>({})
  const [searchOpenPaneId, setSearchOpenPaneId] = useState<string | null>(null)
  const restoredRef = useRef(false)
  const workspaceReadyRef = useRef(false)
  const workspacePersistTimer = useRef<number | null>(null)
  const workspaceRef = useRef<{ tabs: WorkspaceTab[]; activeTabId: string | null; panes: Record<string, PaneMeta> }>({
    tabs: [],
    activeTabId: null,
    panes: {}
  })
  const restoreEnabledRef = useRef(false)
  restoreEnabledRef.current = settings.restoreWorkspace

  const noticeTimerRef = useRef<number | null>(null)
  const syncControlRef = useRef<HTMLDivElement | null>(null)
  const pfStatusRef = useRef<Map<string, PortForwardStatus>>(new Map())
  const focusLossHandlerRef = useRef<(() => void) | null>(null)
  const sessionLoadSeqRef = useRef(0)
  const groupLoadSeqRef = useRef(0)
  const rdpBusyRef = useRef<Set<string>>(new Set())
  const connectedPaneIdsRef = useRef<Set<string>>(new Set())

  const showNotice = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setNotice({ text, tone })
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null
      setNotice(null)
    }, 5000)
  }, [])

  const openSettings = useCallback(
    (
      tab: 'general' | 'appearance' | 'mcp' = 'general',
      focusTerminalPreferences = false
    ): void => {
      const active = document.activeElement
      if (active instanceof HTMLElement) settingsReturnFocusRef.current = active
      setSettingsTab(tab)
      setSettingsFocusTerminalPrefs(focusTerminalPreferences)
      setSettingsOpen(true)
    },
    []
  )

  const closeSettings = useCallback((): void => {
    setSettingsOpen(false)
    setSettingsFocusTerminalPrefs(false)
    const previous = settingsReturnFocusRef.current
    settingsReturnFocusRef.current = null
    requestAnimationFrame(() => {
      if (previous && previous.isConnected) previous.focus({ preventScroll: true })
    })
  }, [])

  const handleExitDialogRespond = useCallback(
    async (action: ExitDialogAction, remember?: boolean): Promise<void> => {
      const request = exitDialogRef.current
      if (!request) return
      // Clear locally first so a follow-up prompt (e.g. exit risk after close choice) can render.
      exitDialogRef.current = null
      setExitDialog(null)
      const res = await window.remoteApi.app.respondExitDialog({
        requestId: request.requestId,
        action,
        ...(remember !== undefined ? { remember } : {})
      })
      if (!res.ok) showNotice(res.error, 'error')
    },
    [showNotice]
  )

  const fontSyncRef = useRef<TerminalFontSizeCoordinator | null>(null)
  const writeTerminalFontSize = useCallback(
    async (units: number): Promise<{ ok: true } | { ok: false; error: string }> => {
      const res = await window.remoteApi.settings.set({
        terminalFontSize: terminalFontSizeFromUnits(units)
      })
      if (!res.ok) return { ok: false, error: res.error }
      setSettings(res.data)
      setLanguage(res.data.language)
      return { ok: true }
    },
    []
  )
  useEffect(() => {
    const sync = new TerminalFontSizeCoordinator({
      initialUnits: terminalFontUnits(getAppearanceSnapshot().preferences.terminalFontSize),
      minUnits: terminalFontUnits(TERMINAL_FONT_WHEEL_MIN),
      maxUnits: terminalFontUnits(TERMINAL_FONT_WHEEL_MAX),
      write: writeTerminalFontSize,
      onError: (error) => showNotice(error, 'error')
    })
    fontSyncRef.current = sync
    return () => {
      if (fontSyncRef.current === sync) fontSyncRef.current = null
      sync.dispose()
    }
  }, [showNotice, writeTerminalFontSize])
  const handleTerminalFontWheel = useCallback((steps: number) => {
    fontSyncRef.current?.adjustSteps(steps)
  }, [])

  const refreshSessions = useCallback(async () => {
    const seq = ++sessionLoadSeqRef.current
    const res = await window.remoteApi.session.list()
    if (seq !== sessionLoadSeqRef.current) return
    if (res.ok) {
      setSessions(res.data)
      setSessionsReady(true)
    } else {
      showNotice(res.error, 'error')
    }
  }, [showNotice])

  const refreshGroups = useCallback(async () => {
    const seq = ++groupLoadSeqRef.current
    const res = await window.remoteApi.session.groups.list()
    if (seq !== groupLoadSeqRef.current) return
    if (res.ok) {
      setGroups(res.data)
      setGroupsLoaded(true)
    } else showNotice(res.error, 'error')
  }, [showNotice])

  const runUpdateCheck = useCallback(async () => {
    setDismissedUpdateVersion(null)
    const res = await window.remoteApi.updateCheck()
    if (!res.ok) {
      showNotice(res.error, 'error')
      return
    }
    setUpdateState(res.data)
  }, [showNotice])

  useEffect(() => {
    terminalRegistry.ensureListeners()
    void refreshSessions()
    void refreshGroups()
    void window.remoteApi.security.status().then((res) => {
      if (res.ok) setEncryption(res.data.encryptionAvailable)
    })
    void window.remoteApi.app.meta().then((res) => {
      if (res.ok) setAppVersion(res.data.version)
    })
    void window.remoteApi.settings.get().then((res) => {
      if (!res.ok) return
      setSettings(res.data)
      setLanguage(res.data.language)
      setSettingsReady(true)
    })
    const applySnapshot = (snapshot: AppearanceStateSnapshot): void => {
      if (!acceptAppearanceSnapshot(snapshot)) return
      applyAppearanceToDocument(snapshot)
      setAppearance(getAppearanceSnapshot())
      fontSyncRef.current?.syncConfirmed(
        terminalFontUnits(snapshot.preferences.terminalFontSize)
      )
    }
    // Subscribe before reading so a change between the two cannot be missed;
    // stale responses are dropped by revision inside acceptAppearanceSnapshot.
    const offAppearance = window.remoteApi.appearance.onChanged(applySnapshot)
    void window.remoteApi.appearance.getState().then((res) => {
      if (res.ok) applySnapshot(res.data)
    })
    void window.remoteApi.updateGetState().then((res) => {
      if (res.ok) setUpdateState(res.data)
    })
    const offSettings = window.remoteApi.settings.onChanged((next) => {
      setSettings(next)
      setLanguage(next.language)
    })
    const offUpdate = window.remoteApi.onUpdateState((state) => {
      setUpdateState(state)
    })
    void window.remoteApi.mcp.getStatus().then((res) => {
      if (res.ok) setMcpStatus(res.data)
    })
    const offMcpStatus = window.remoteApi.mcp.onStatus((status) => {
      setMcpStatus(status)
    })
    void window.remoteApi.portForward.list().then((res) => {
      if (!res.ok) return
      const map = new Map<string, PortForwardStatus>()
      for (const state of res.data.states) map.set(state.ruleId, state.status)
      pfStatusRef.current = map
      let count = 0
      for (const status of map.values()) if (status === 'active') count += 1
      setPortForwardCount(count)
    })
    const offPortForward = window.remoteApi.portForward.onState((state) => {
      pfStatusRef.current.set(state.ruleId, state.status)
      let count = 0
      for (const status of pfStatusRef.current.values()) if (status === 'active') count += 1
      setPortForwardCount(count)
    })

    const offExitDialog = window.remoteApi.app.onExitDialog((request) => {
      setExitDialog(request)
    })
    const offState = window.remoteApi.ssh.onState((event: SshStateEvent) => {
      setStates((prev) => ({ ...prev, [event.sessionId]: event.state }))
      if (event.negotiated) {
        const info = event.negotiated
        setNegotiatedBySession((prev) => ({ ...prev, [event.sessionId]: info }))
      }
      if (event.state === 'disconnected') {
        setRemoteCwdBySession((prev) => {
          if (!(event.sessionId in prev)) return prev
          const next = { ...prev }
          delete next[event.sessionId]
          return next
        })
        if (event.message) showNotice(event.message, 'error')
      }
    })
    const offHostkey = window.remoteApi.ssh.onHostkey((request) => {
      setHostkeyQueue((prev) =>
        prev.some((r) => r.requestId === request.requestId) ? prev : [...prev, request]
      )
    })
    const offCwd = window.remoteApi.terminal.onCwd((event: TerminalCwdEvent) => {
      setRemoteCwdBySession((prev) =>
        prev[event.sessionId] === event.path ? prev : { ...prev, [event.sessionId]: event.path }
      )
    })
    const offMenu = window.remoteApi.app.onMenuAction((action) => {
      if (
        action !== 'focus-loss' &&
        (sendPreviewRef.current || closeConfirmRef.current || quickFindOpenRef.current)
      ) {
        return
      }
      if (action === 'new-session') {
        setEditingSession(null)
        setCopySource(null)
        setModalInitialType(undefined)
        setModalGroupId(null)
        setModalOpen(true)
      } else if (action === 'settings') {
        openSettings('general')
      } else if (action === 'check-updates') {
        openSettings('general')
        void runUpdateCheck()
      } else if (action === 'quick-find') {
        if (!sendPreviewRef.current && !closeConfirmRef.current) setQuickFindOpen(true)
      } else if (action === 'focus-loss') {
        focusLossHandlerRef.current?.()
      }
    })

    return () => {
      offExitDialog()
      offState()
      offHostkey()
      offCwd()
      offMenu()
      offSettings()
      offAppearance()
      offUpdate()
      offPortForward()
      offMcpStatus()
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    }
  }, [refreshSessions, refreshGroups, showNotice, runUpdateCheck, openSettings])

  // The appearance snapshot is the only writer of theme, density, UI font size
  // and terminal appearance; settings changes reach it through the main process.
  useEffect(() => {
    terminalRegistry.applySnapshot(appearance)
  }, [appearance])

  // Keep the main-process exit/update guard aware of renderer-only unsaved edits.
  useEffect(() => {
    void window.remoteApi.app.setUiState({ dirtyRemoteEditor })
  }, [dirtyRemoteEditor])

  // Restore the saved SSH workspace exactly once, after both the settings and
  // the session list have loaded successfully. Restored panes stay pending and
  // never create terminals or SSH connections until the user clicks connect.
  useEffect(() => {
    if (restoredRef.current || !sessionsReady || !settingsReady) return
    restoredRef.current = true
    workspaceReadyRef.current = true
    if (!settings.restoreWorkspace) {
      clearWorkspace()
      return
    }
    const snapshot = readWorkspaceSnapshot()
    if (!snapshot) {
      if (hasWorkspaceSnapshot()) clearWorkspace()
      return
    }
    const restored = restoreWorkspace(snapshot, sessions)
    if (restored.tabs.length === 0) {
      // Keep the snapshot: an empty or temporarily unavailable session list
      // must not erase a valid saved layout. Only explicit close clears it.
      if (restored.skippedPanes > 0) {
        showNotice(
          t('已返回会话工作台，已跳过 {count} 个失效窗格。', { count: restored.skippedPanes }),
          'info'
        )
      }
      return
    }
    setPanes(restored.panes)
    setTabs(restored.tabs)
    setActiveTabId(restored.activeTabId)
    const pendingIds: Record<string, true> = {}
    for (const paneId of Object.keys(restored.panes)) pendingIds[paneId] = true
    setPendingConnectPaneIds(pendingIds)
    const paneCount = Object.keys(restored.panes).length
    const skippedText =
      restored.skippedPanes > 0
        ? t('，已跳过 {count} 个失效窗格', { count: restored.skippedPanes })
        : ''
    showNotice(
      t('已恢复 {tabs} 个标签、{panes} 个窗格{skipped}。请选择要连接的窗格。', {
        tabs: restored.tabs.length,
        panes: paneCount,
        skipped: skippedText
      }),
      'info'
    )
    // Keep the session/pane refs immediately consistent for unload-time writes.
    workspaceRef.current = {
      tabs: restored.tabs,
      activeTabId: restored.activeTabId,
      panes: restored.panes
    }
  }, [sessionsReady, settingsReady, settings.restoreWorkspace, sessions, showNotice])

  // Keep the latest workspace in a ref so debounced and unload-time writes see it.
  useEffect(() => {
    workspaceRef.current = { tabs, activeTabId, panes }
  }, [tabs, activeTabId, panes])

  // Persist workspace layout changes (debounced) once restore has finished and
  // the user enabled the option. Closing the last tab removes the snapshot.
  useEffect(() => {
    if (!workspaceReadyRef.current) return
    if (!restoredRef.current) return
    if (!settings.restoreWorkspace) return
    if (workspacePersistTimer.current !== null) {
      window.clearTimeout(workspacePersistTimer.current)
      workspacePersistTimer.current = null
    }
    workspacePersistTimer.current = window.setTimeout(() => {
      workspacePersistTimer.current = null
      if (!restoreEnabledRef.current) return
      const current = workspaceRef.current
      if (current.tabs.length === 0) return
      writeWorkspace(current.tabs, current.activeTabId, current.panes)
    }, 120)
  }, [tabs, activeTabId, panes, settings.restoreWorkspace])

  // Flush the final valid layout on reload/exit without treating app teardown as a user close.
  useEffect(() => {
    const flush = (): void => {
      if (!restoreEnabledRef.current || !restoredRef.current) return
      if (workspacePersistTimer.current !== null) {
        window.clearTimeout(workspacePersistTimer.current)
        workspacePersistTimer.current = null
      }
      const current = workspaceRef.current
      if (current.tabs.length === 0) return
      writeWorkspace(current.tabs, current.activeTabId, current.panes)
    }
    const onPageHide = (): void => flush()
    const onBeforeUnload = (): void => flush()
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [])

  // Turning the option off clears the saved snapshot while keeping live tabs and connections.
  const previousRestoreEnabledRef = useRef(settings.restoreWorkspace)
  useEffect(() => {
    const prev = previousRestoreEnabledRef.current
    previousRestoreEnabledRef.current = settings.restoreWorkspace
    if (prev && !settings.restoreWorkspace) {
      if (workspacePersistTimer.current !== null) {
        window.clearTimeout(workspacePersistTimer.current)
        workspacePersistTimer.current = null
      }
      clearWorkspace()
    } else if (!prev && settings.restoreWorkspace && restoredRef.current) {
      // Re-enabled at runtime (or initial load): save the current layout only
      // when there are live tabs. An empty workspace must not erase a snapshot
      // that was just skipped because all sessions were temporarily invalid.
      const current = workspaceRef.current
      if (current.tabs.length > 0) {
        writeWorkspace(current.tabs, current.activeTabId, current.panes)
      }
    }
  }, [settings.restoreWorkspace])

  // Clear pending state when a restored pane actually starts connecting or is closed.
  useEffect(() => {
    setPendingConnectPaneIds((prev) => {
      let changed = false
      const next: Record<string, true> = {}
      for (const paneId of Object.keys(prev)) {
        if (!(paneId in panes)) {
          changed = true
          continue
        }
        const snap = paneSnapshots[paneId]
        if (snap && snap.status !== 'idle') {
          changed = true
          continue
        }
        next[paneId] = true
      }
      return changed ? next : prev
    })
  }, [panes, paneSnapshots])

  const markPaneConnecting = useCallback((paneId: string) => {
    setPendingConnectPaneIds((prev) => {
      if (!(paneId in prev)) return prev
      const next = { ...prev }
      delete next[paneId]
      return next
    })
  }, [])

  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionRecord>()
    for (const s of sessions) map.set(s.id, s)
    return map
  }, [sessions])

  const favoriteHome = useMemo(() => getFavoriteSessions(sessions), [sessions])
  const recentHome = useMemo(() => {
    const favorites = new Set(favoriteHome.map((session) => session.id))
    return getRecentSessions(sessions, 10).filter((session) => !favorites.has(session.id))
  }, [favoriteHome, sessions])

  const activeTab = useMemo(
    () => tabs.find((t) => t.tabId === activeTabId) ?? null,
    [tabs, activeTabId]
  )

  const activePaneMeta = activeTab ? panes[activeTab.activePaneId] ?? null : null
  const workspaceSelection = useMemo(
    () => resolveWorkspaceSelection({ tabs, activeTabId, panes }),
    [tabs, activeTabId, panes]
  )
  const activePaneSnap = activeTab ? paneSnapshots[activeTab.activePaneId] ?? null : null
  // A restored pane that is still pending must not be treated as a live connection.
  const pendingConnectSessionIds = useMemo(() => {
    const pending = new Set<string>()
    const connected = new Set<string>()
    for (const paneId of Object.keys(pendingConnectPaneIds)) {
      const meta = panes[paneId]
      if (meta) pending.add(meta.sessionId)
    }
    for (const [paneId, snap] of Object.entries(paneSnapshots)) {
      const meta = panes[paneId]
      if (meta && snap.status === 'connected') connected.add(meta.sessionId)
    }
    for (const sid of Object.keys(states)) {
      if (states[sid] === 'connected' || states[sid] === 'connecting') connected.add(sid)
    }
    const onlyPending: string[] = []
    for (const sid of pending) {
      if (!connected.has(sid)) onlyPending.push(sid)
    }
    return onlyPending
  }, [pendingConnectPaneIds, paneSnapshots, panes, states])
  const connectedSessionIds = useMemo(() => {
    const connected = new Set<string>()
    for (const [paneId, snap] of Object.entries(paneSnapshots)) {
      const meta = panes[paneId]
      if (meta && snap.status === 'connected') connected.add(meta.sessionId)
    }
    return connected
  }, [paneSnapshots, panes])
  // An already open drawer must not follow a failed pane and start a second connection.
  // A restored pending pane targets its own host so SFTP/monitor can show the
  // explicit "connect this pane" prompt instead of silently picking another host.
  const activePaneIsPending = activePaneMeta ? activePaneMeta.paneId in pendingConnectPaneIds : false
  const panelSessionId =
    !pendingAction &&
    activePaneMeta &&
    (connectedSessionIds.has(activePaneMeta.sessionId) || activePaneIsPending)
      ? activePaneMeta.sessionId
      : null
  const activeNegotiated =
    activePaneSnap?.negotiated ??
    (activePaneMeta ? negotiatedBySession[activePaneMeta.sessionId] : undefined)

  const activeTabPaneIds = useMemo(
    () => (activeTab ? collectPaneIds(activeTab.root) : []),
    [activeTab]
  )

  const connectedPaneIds = useMemo(() => {
    const ids: string[] = []
    for (const [paneId, snap] of Object.entries(paneSnapshots)) {
      if (snap.status === 'connected' && snap.terminalId) ids.push(paneId)
    }
    return ids
  }, [paneSnapshots])

  // Panes that own a real xterm instance (pending placeholders are excluded)
  // and how many of them still use a different scrollback cap than the default
  // for new terminals.
  const { openTerminalCount, scrollbackDiffCount } = useMemo(() => {
    let open = 0
    let diff = 0
    const target = appearance.preferences.terminalScrollbackLines
    for (const paneId of Object.keys(panes)) {
      if (paneId in pendingConnectPaneIds) continue
      open += 1
      const cap = paneSnapshots[paneId]?.scrollbackLines
      if (typeof cap === 'number' && cap !== target) diff += 1
    }
    return { openTerminalCount: open, scrollbackDiffCount: diff }
  }, [panes, paneSnapshots, pendingConnectPaneIds, appearance.preferences.terminalScrollbackLines])

  const syncTargets = useMemo(
    () => resolveSyncTargets(syncState, activeTabPaneIds, connectedPaneIds),
    [syncState, activeTabPaneIds, connectedPaneIds]
  )

  const activeDispatchTargetCount = useMemo(() => {
    const activePaneId = activeTab?.activePaneId
    if (!activePaneId || !connectedPaneIds.includes(activePaneId)) return 0
    return resolveDispatchTargets(activePaneId, syncState, activeTabPaneIds, connectedPaneIds)
      .length
  }, [activeTab, activeTabPaneIds, connectedPaneIds, syncState])

  const paneTabTitle = useMemo(() => {
    const map = new Map<string, string>()
    for (const tab of tabs) {
      for (const paneId of collectPaneIds(tab.root)) map.set(paneId, tab.title)
    }
    return map
  }, [tabs])

  // Keep the registry input dispatcher in sync with the current sync target set.
  useEffect(() => {
    terminalRegistry.setInputDispatcher((sourcePaneId, data) => {
      const targets = resolveDispatchTargets(
        sourcePaneId,
        syncState,
        activeTabPaneIds,
        connectedPaneIds
      )
      for (const target of targets) terminalRegistry.sendRaw(target, data)
    })
    return () => terminalRegistry.setInputDispatcher(null)
  }, [syncState, activeTabPaneIds, connectedPaneIds])

  // Automatically drop disconnected/closed panes from custom sync selections.
  useEffect(() => {
    setSyncState((prev) => {
      const filtered = prev.customPaneIds.filter((id) => connectedPaneIds.includes(id))
      return filtered.length === prev.customPaneIds.length
        ? prev
        : { ...prev, customPaneIds: filtered }
    })
  }, [connectedPaneIds])

  // Close the sync popover when clicking outside it or pressing Escape.
  useEffect(() => {
    if (!syncPopoverOpen) return
    const onMouseDown = (e: MouseEvent): void => {
      if (syncControlRef.current && !syncControlRef.current.contains(e.target as Node)) {
        setSyncPopoverOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSyncPopoverOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [syncPopoverOpen])

  const captureSendSnapshot = useCallback(
    (sourcePaneId: string): SendSnapshot | null => {
      const sourceMeta = panes[sourcePaneId]
      if (!sourceMeta) return null
      const sourceSnap = paneSnapshots[sourcePaneId]
      if (!sourceSnap || sourceSnap.status !== 'connected' || !sourceSnap.terminalId) return null
      const targetIds = resolveDispatchTargets(
        sourcePaneId,
        syncState,
        activeTabPaneIds,
        connectedPaneIds
      )
      const targets: SendTargetSnapshot[] = []
      for (const paneId of targetIds) {
        const meta = panes[paneId]
        const snap = paneSnapshots[paneId]
        if (!meta || !snap || snap.status !== 'connected' || !snap.terminalId) continue
        let tabId = ''
        let tabTitle = ''
        let paneNumber = 1
        for (const tab of tabs) {
          const ids = collectPaneIds(tab.root)
          const idx = ids.indexOf(paneId)
          if (idx >= 0) {
            tabId = tab.tabId
            tabTitle = sessionMap.get(tab.activePaneId)?.name ?? tab.title
            paneNumber = idx + 1
            break
          }
        }
        const session = sessionMap.get(meta.sessionId)
        targets.push({
          paneId,
          sessionId: meta.sessionId,
          sessionName: session?.name ?? meta.title,
          tabId,
          tabTitle,
          paneNumber,
          terminalId: snap.terminalId,
          status: snap.status
        })
      }
      if (targets.length === 0) return null
      return {
        sourcePaneId,
        sourceTerminalId: sourceSnap.terminalId,
        targets,
        syncEnabled: syncState.enabled,
        syncMode: syncState.mode,
        capturedAt: Date.now()
      }
    },
    [panes, paneSnapshots, tabs, sessionMap, syncState, activeTabPaneIds, connectedPaneIds]
  )

  const describeSendSnapshot = useCallback((snapshot: SendSnapshot) => {
    const summary = summarizeSendTargets(snapshot.targets)
    const labels = snapshot.targets.map(
      (target) => `${target.sessionName} · ${t('窗格 {n}', { n: target.paneNumber })}`
    )
    const source = snapshot.targets.find((target) => target.paneId === snapshot.sourcePaneId)
    return {
      targetCount: summary.targetCount,
      hostCount: summary.hostCount,
      labels,
      sourceLabel: source
        ? `${source.sessionName} · ${t('窗格 {n}', { n: source.paneNumber })}`
        : ''
    }
  }, [])

  const performSend = useCallback(
    (
      targets: SendTargetSnapshot[],
      text: string,
      execute: boolean,
      fromPreview: boolean
    ): boolean => {
      if (targets.length === 0) {
        showNotice(t('发送失败：没有可用的已连接终端'), 'error')
        return false
      }
      let sent = 0
      const failures: string[] = []
      for (const target of targets) {
        const label = `${target.sessionName} · ${t('窗格 {n}', { n: target.paneNumber })}`
        const instance = terminalRegistry.get(target.paneId)
        if (!instance) {
          failures.push(`${label}（${t('窗格已关闭')}）`)
          continue
        }
        const snap = instance.getSnapshot()
        if (snap.status !== 'connected' || !snap.terminalId) {
          failures.push(
            `${label}（${snap.status === 'connecting' ? t('正在连接') : t('已断开')}）`
          )
          continue
        }
        if (snap.terminalId !== target.terminalId) {
          failures.push(`${label}（${t('连接已重建')}）`)
          continue
        }
        let ok = true
        if (execute) {
          if (text) ok = instance.sendPasteText(text)
          if (ok) ok = instance.sendRaw('\r')
        } else if (text) {
          ok = instance.sendPasteText(text)
        }
        if (ok) sent += 1
        else failures.push(`${label}（${t('发送失败')}）`)
      }
      if (sent > 0) {
        if (fromPreview) {
          if (failures.length === 0) {
            showNotice(t('已发送到 {count} 个终端（不代表远端已执行成功）', { count: sent }))
          } else {
            showNotice(
              t('已发送 {sent}/{total}：{failed} 未发送', {
                sent,
                total: targets.length,
                failed: failures.join('；')
              }),
              'error'
            )
          }
        } else if (failures.length > 0) {
          showNotice(t('部分发送失败：{failed}', { failed: failures.join('；') }), 'error')
        }
        return true
      }
      showNotice(t('发送失败：{failed}', { failed: failures.join('；') }), 'error')
      return false
    },
    [showNotice]
  )

  const requestSend = useCallback(
    (
      sourcePaneId: string,
      text: string,
      execute: boolean,
      origin: string,
      options?: { snapshot?: SendSnapshot; previewed?: boolean }
    ): boolean => {
      const snapshot = options?.snapshot ?? captureSendSnapshot(sourcePaneId)
      if (!snapshot || snapshot.targets.length === 0) {
        showNotice(t('当前窗格未连接，无法发送命令'), 'error')
        return false
      }
      if (options?.previewed) {
        return performSend(snapshot.targets, text, execute, true)
      }
      const analysis = analyzeSendText(text)
      const needsPreview = shouldPreviewSend({
        text,
        targetCount: snapshot.targets.length,
        execute
      })
      if (!needsPreview) {
        return performSend(snapshot.targets, text, execute, false)
      }
      sendReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      sendPreviewSeqRef.current += 1
      setSendPreview({
        id: sendPreviewSeqRef.current,
        snapshot,
        text,
        execute,
        origin,
        sensitiveCollapsed: analysis.sensitive
      })
      return true
    },
    [captureSendSnapshot, performSend, showNotice]
  )

  const handlePasteClipboard = useCallback(
    async (sourcePaneId: string): Promise<void> => {
      const snapshot = captureSendSnapshot(sourcePaneId)
      if (!snapshot) {
        showNotice(t('当前窗格未连接，无法粘贴'), 'error')
        return
      }
      let text = ''
      try {
        text = await navigator.clipboard.readText()
      } catch {
        return
      }
      if (!text) return
      requestSend(sourcePaneId, text, false, 'paste', { snapshot })
    },
    [captureSendSnapshot, requestSend, showNotice]
  )

  const handlePasteText = useCallback(
    (sourcePaneId: string, text: string): void => {
      const snapshot = captureSendSnapshot(sourcePaneId)
      if (!snapshot) {
        showNotice(t('当前窗格未连接，无法粘贴'), 'error')
        return
      }
      requestSend(sourcePaneId, text, false, 'paste', { snapshot })
    },
    [captureSendSnapshot, requestSend, showNotice]
  )

  const sendSnapshotStaleReason = useCallback(
    (snapshot: SendSnapshot): string | null => {
      for (const target of snapshot.targets) {
        const instance = terminalRegistry.get(target.paneId)
        if (!instance) return t('目标窗格已关闭')
        const snap = instance.getSnapshot()
        if (snap.status !== 'connected' || !snap.terminalId) return t('目标终端已断开')
        if (snap.terminalId !== target.terminalId) return t('目标终端已重连')
      }
      const sourceTab = tabs.find((tab) =>
        collectPaneIds(tab.root).includes(snapshot.sourcePaneId)
      )
      const sourceTabPaneIds = sourceTab ? collectPaneIds(sourceTab.root) : []
      const currentIds = resolveDispatchTargets(
        snapshot.sourcePaneId,
        syncState,
        sourceTabPaneIds,
        connectedPaneIds
      )
      const capturedIds = snapshot.targets.map((target) => target.paneId)
      const sameSet =
        currentIds.length === capturedIds.length &&
        currentIds.every((id) => capturedIds.includes(id))
      if (!sameSet) return t('发送目标已变化')
      return null
    },
    [paneSnapshots, panes, tabs, syncState, connectedPaneIds]
  )

  const sendPreviewStaleReason = useMemo(
    () => (sendPreview ? sendSnapshotStaleReason(sendPreview.snapshot) : null),
    [sendPreview, sendSnapshotStaleReason]
  )

  const closeSendPreview = useCallback(() => {
    const preview = sendPreviewRef.current
    setSendPreview(null)
    const previous = sendReturnFocusRef.current
    sendReturnFocusRef.current = null
    if (!preview) return
    requestAnimationFrame(() => {
      if (previous && previous.isConnected) previous.focus()
      else terminalRegistry.get(preview.snapshot.sourcePaneId)?.focus()
    })
  }, [])

  const handleConfirmSend = useCallback(
    (choice: { scope: 'all' | 'source'; text: string; execute: boolean }): void => {
      const preview = sendPreviewRef.current
      if (!preview) return
      if (sendPreviewStaleReason) {
        showNotice(t('原确认已失效，请重新选择发送目标'), 'error')
        return
      }
      const targets =
        choice.scope === 'source'
          ? preview.snapshot.targets.filter(
              (target) => target.paneId === preview.snapshot.sourcePaneId
            )
          : preview.snapshot.targets
      const ok = performSend(targets, choice.text, choice.execute, true)
      if (!ok) return
      if (
        choice.scope === 'source' &&
        preview.snapshot.syncEnabled &&
        preview.snapshot.targets.length > 1
      ) {
        showNotice(
          t('本次仅发送到来源窗格；同步输入仍开启，后续键入将发送到 {count} 个终端', {
            count: activeDispatchTargetCount
          })
        )
      }
      closeSendPreview()
      requestAnimationFrame(() => {
        terminalRegistry.get(preview.snapshot.sourcePaneId)?.focus()
      })
    },
    [activeDispatchTargetCount, closeSendPreview, performSend, sendPreviewStaleReason, showNotice]
  )

  const handleLaunchRdp = useCallback(
    async (session: SessionRecord) => {
      if (rdpBusyRef.current.has(session.id)) return
      rdpBusyRef.current.add(session.id)
      try {
        const res = await window.remoteApi.rdp.launch({ sessionId: session.id })
        if (!res.ok) {
          showNotice(res.error, 'error')
          return
        }
        if (res.data.status === 'cancelled') return
        showNotice(t('已启动系统远程桌面客户端：{target}', { target: res.data.target }))
        void refreshSessions()
      } catch (err) {
        showNotice(err instanceof Error ? err.message : t('启动远程桌面失败'), 'error')
      } finally {
        rdpBusyRef.current.delete(session.id)
      }
    },
    [refreshSessions, showNotice]
  )

  const openSession = useCallback(
    async (session: SessionRecord) => {
      if (session.type === 'rdp') {
        await handleLaunchRdp(session)
        return
      }

      const tabId = nextId('tab')
      const paneId = nextId('pane')
      const meta: PaneMeta = {
        paneId,
        sessionId: session.id,
        title: session.name
      }
      const tab: WorkspaceTab = {
        tabId,
        title: session.name,
        root: { kind: 'leaf', paneId },
        activePaneId: paneId
      }
      setPanes((prev) => ({ ...prev, [paneId]: meta }))
      setTabs((prev) => [...prev, tab])
      setActiveTabId(tabId)
    },
    [handleLaunchRdp]
  )

  const handleSplitPane = useCallback(
    (tabId: string, targetPaneId: string, direction: SplitDirection) => {
      const targetMeta = panes[targetPaneId]
      if (!targetMeta) return
      const newPaneId = nextId('pane')
      const splitId = nextId('split')
      const session = sessionMap.get(targetMeta.sessionId)
      const newMeta: PaneMeta = {
        paneId: newPaneId,
        sessionId: targetMeta.sessionId,
        title: session ? session.name : targetMeta.title
      }
      setPanes((prev) => ({ ...prev, [newPaneId]: newMeta }))
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.tabId !== tabId) return tab
          return {
            ...tab,
            root: splitLayoutNode(tab.root, targetPaneId, newPaneId, direction, splitId),
            activePaneId: newPaneId
          }
        })
      )
    },
    [panes, sessionMap]
  )

  const handleOpenSessionSplit = useCallback(
    (session: SessionRecord, direction: SplitDirection) => {
      if (session.type === 'rdp') {
        void handleLaunchRdp(session)
        return
      }
      if (!activeTab || !panes[activeTab.activePaneId]) {
        void openSession(session)
        return
      }
      const tabId = activeTab.tabId
      const targetPaneId = activeTab.activePaneId
      const newPaneId = nextId('pane')
      const splitId = nextId('split')
      const newMeta: PaneMeta = {
        paneId: newPaneId,
        sessionId: session.id,
        title: session.name
      }
      setPanes((prev) => ({ ...prev, [newPaneId]: newMeta }))
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.tabId !== tabId) return tab
          return {
            ...tab,
            root: splitLayoutNode(tab.root, targetPaneId, newPaneId, direction, splitId),
            activePaneId: newPaneId
          }
        })
      )
    },
    [activeTab, handleLaunchRdp, openSession, panes]
  )

  const handleClosePane = useCallback((tabId: string, paneId: string) => {
    terminalRegistry.destroy(paneId)
    setSearchOpenPaneId((cur) => (cur === paneId ? null : cur))
    setPendingConnectPaneIds((prev) => {
      if (!(paneId in prev)) return prev
      const next = { ...prev }
      delete next[paneId]
      return next
    })
    setPanes((prev) => {
      if (!(paneId in prev)) return prev
      const next = { ...prev }
      delete next[paneId]
      return next
    })
    setPaneSnapshots((prev) => {
      if (!(paneId in prev)) return prev
      const next = { ...prev }
      delete next[paneId]
      return next
    })

    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.tabId === tabId)
      if (idx === -1) return prev
      const tab = prev[idx]
      const updatedRoot = removeLayoutPane(tab.root, paneId)
      if (!updatedRoot) {
        const nextTabs = prev.filter((t) => t.tabId !== tabId)
        setActiveTabId((cur) => {
          if (cur !== tabId) return cur
          const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)]
          return fallback ? fallback.tabId : null
        })
        if (nextTabs.length === 0) {
          if (workspacePersistTimer.current !== null) {
            window.clearTimeout(workspacePersistTimer.current)
            workspacePersistTimer.current = null
          }
          clearWorkspace()
        }
        return nextTabs
      }
      const remaining = collectPaneIds(updatedRoot)
      const nextActivePane =
        tab.activePaneId === paneId ? remaining[0] : tab.activePaneId
      return prev.map((t) =>
        t.tabId === tabId ? { ...t, root: updatedRoot, activePaneId: nextActivePane } : t
      )
    })
  }, [])

  const handleCloseTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.tabId === tabId)
      if (idx === -1) return prev
      const target = prev[idx]
      const ids = collectPaneIds(target.root)
      for (const id of ids) {
        terminalRegistry.destroy(id)
      }
      setSearchOpenPaneId((cur) => (cur && ids.includes(cur) ? null : cur))
      setPendingConnectPaneIds((prevPending) => {
        let changed = false
        const next = { ...prevPending }
        for (const id of ids) {
          if (id in next) {
            delete next[id]
            changed = true
          }
        }
        return changed ? next : prevPending
      })
      setPanes((pPrev) => {
        const next = { ...pPrev }
        for (const id of ids) delete next[id]
        return next
      })
      setPaneSnapshots((sPrev) => {
        const next = { ...sPrev }
        for (const id of ids) delete next[id]
        return next
      })
      const nextTabs = prev.filter((t) => t.tabId !== tabId)
      setActiveTabId((cur) => {
        if (cur !== tabId) return cur
        const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)]
        return fallback ? fallback.tabId : null
      })
      if (nextTabs.length === 0) {
        if (workspacePersistTimer.current !== null) {
          window.clearTimeout(workspacePersistTimer.current)
          workspacePersistTimer.current = null
        }
        clearWorkspace()
      }
      return nextTabs
    })
  }, [])

  const closeConfirmView = useMemo(() => {
    if (!closeConfirm) return null
    const activeTargets: CloseConfirmTarget[] = []
    const outputTargets: CloseOutputTarget[] = []
    const sessionIds = new Set<string>()
    for (const paneId of closeConfirm.paneIds) {
      const meta = panes[paneId]
      if (!meta) continue
      sessionIds.add(meta.sessionId)
      if (paneId in pendingConnectPaneIds) continue
      const snap = paneSnapshots[paneId]
      if (!snap) continue
      const session = sessionMap.get(meta.sessionId)
      const sessionName = session?.name ?? meta.title
      let tabTitle = ''
      let paneNumber = 1
      for (const tab of tabs) {
        const ids = collectPaneIds(tab.root)
        const idx = ids.indexOf(paneId)
        if (idx >= 0) {
          tabTitle = sessionMap.get(tab.activePaneId)?.name ?? tab.title
          paneNumber = idx + 1
          break
        }
      }
      const label = `${sessionName} · ${t('窗格 {n}', { n: paneNumber })}`
      if (snap.status === 'connected' || snap.status === 'connecting') {
        activeTargets.push({
          paneId,
          sessionId: meta.sessionId,
          label,
          tabTitle,
          status: snap.status
        })
      } else if ((snap.status === 'disconnected' || snap.status === 'error') && snap.hasOutput) {
        outputTargets.push({ paneId, label })
      }
    }
    return { activeTargets, outputTargets, sessionIds: [...sessionIds] }
  }, [closeConfirm, panes, paneSnapshots, pendingConnectPaneIds, sessionMap, tabs])

  const closeConfirmSessionKey = closeConfirmView ? closeConfirmView.sessionIds.join(',') : ''

  const closeCloseConfirm = useCallback(() => {
    setCloseConfirm(null)
    setCloseImpact(null)
    const previous = closeReturnFocusRef.current
    closeReturnFocusRef.current = null
    requestAnimationFrame(() => {
      if (previous && previous.isConnected) previous.focus()
    })
  }, [])

  const requestClosePane = useCallback(
    (tabId: string, paneId: string): void => {
      if (paneId in pendingConnectPaneIds) {
        handleClosePane(tabId, paneId)
        return
      }
      const meta = panes[paneId]
      if (!meta) return
      const snap = paneSnapshots[paneId]
      const isActive = Boolean(snap && (snap.status === 'connected' || snap.status === 'connecting'))
      const outputOnly = Boolean(
        snap &&
          (snap.status === 'disconnected' || snap.status === 'error') &&
          snap.hasOutput
      )
      if (!isActive && !outputOnly) {
        handleClosePane(tabId, paneId)
        return
      }
      closeReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setCloseImpact(null)
      setCloseConfirm({ kind: 'pane', tabId, paneIds: [paneId] })
    },
    [handleClosePane, paneSnapshots, panes, pendingConnectPaneIds]
  )

  const requestCloseTab = useCallback(
    (tabId: string): void => {
      const tab = tabs.find((item) => item.tabId === tabId)
      if (!tab) return
      const ids = collectPaneIds(tab.root)
      let risk = false
      for (const id of ids) {
        if (id in pendingConnectPaneIds) continue
        const snap = paneSnapshots[id]
        if (!snap) continue
        if (snap.status === 'connected' || snap.status === 'connecting') {
          risk = true
          break
        }
        if ((snap.status === 'disconnected' || snap.status === 'error') && snap.hasOutput) {
          risk = true
          break
        }
      }
      if (!risk) {
        handleCloseTab(tabId)
        return
      }
      closeReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setCloseImpact(null)
      setCloseConfirm({ kind: 'tab', tabId, paneIds: ids })
    },
    [handleCloseTab, paneSnapshots, pendingConnectPaneIds, tabs]
  )

  useEffect(() => {
    if (!closeConfirm || !closeConfirmView) return
    if (closeConfirmView.activeTargets.length === 0 && closeConfirmView.outputTargets.length === 0) {
      closeCloseConfirm()
    }
  }, [closeConfirm, closeConfirmView, closeCloseConfirm])

  useEffect(() => {
    if (!closeConfirm) return
    let cancelled = false
    const sessionIds = closeConfirmSessionKey ? closeConfirmSessionKey.split(',') : []
    const fetchImpact = (): void => {
      void window.remoteApi.app.getCloseImpact({ sessionIds }).then((res) => {
        if (!cancelled && res.ok) setCloseImpact(res.data)
      })
    }
    fetchImpact()
    const timer = window.setInterval(fetchImpact, 500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [closeConfirm, closeConfirmSessionKey])

  const handleConfirmClose = useCallback((): void => {
    const confirm = closeConfirmRef.current
    if (!confirm) return
    setCloseConfirm(null)
    setCloseImpact(null)
    if (confirm.kind === 'pane') handleClosePane(confirm.tabId, confirm.paneIds[0])
    else handleCloseTab(confirm.tabId)
  }, [handleClosePane, handleCloseTab])

  const handleCopyAndClose = useCallback(async (): Promise<void> => {
    if (!closeConfirmView) return
    const parts: string[] = []
    for (const target of closeConfirmView.outputTargets) {
      const instance = terminalRegistry.get(target.paneId)
      const text = instance?.getBufferText() ?? ''
      if (text) parts.push(`── ${target.label} ──\n${text}`)
    }
    try {
      await navigator.clipboard.writeText(parts.join('\n\n'))
    } catch {
      showNotice(t('复制失败，请手动复制'), 'error')
      return
    }
    showNotice(t('已复制窗格内容并关闭'))
    handleConfirmClose()
  }, [closeConfirmView, handleConfirmClose, showNotice])

  const handleResizeSplit = useCallback((tabId: string, splitId: string, ratio: number) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.tabId === tabId ? { ...tab, root: updateSplitRatio(tab.root, splitId, ratio) } : tab
      )
    )
  }, [])

  const flushWorkspaceNow = useCallback((): void => {
    if (!restoreEnabledRef.current || !restoredRef.current) return
    if (workspacePersistTimer.current !== null) {
      window.clearTimeout(workspacePersistTimer.current)
      workspacePersistTimer.current = null
    }
    const current = workspaceRef.current
    if (current.tabs.length === 0) return
    writeWorkspace(current.tabs, current.activeTabId, current.panes)
  }, [])


  const handlePaneFocus = useCallback((tabId: string, paneId: string) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.tabId === tabId && tab.activePaneId !== paneId
          ? { ...tab, activePaneId: paneId }
          : tab
      )
    )
  }, [])

  const handlePaneSnapshot = useCallback((paneId: string, snap: PaneSnapshot) => {
    setPaneSnapshots((prev) => (prev[paneId] === snap ? prev : { ...prev, [paneId]: snap }))
  }, [])

  // Refresh session list (lastUsedAt) when a terminal pane becomes connected.
  useEffect(() => {
    const nextConnected = new Set<string>()
    for (const [paneId, snap] of Object.entries(paneSnapshots)) {
      if (snap.status === 'connected') nextConnected.add(paneId)
    }
    const previous = connectedPaneIdsRef.current
    connectedPaneIdsRef.current = nextConnected
    let becameConnected = false
    for (const paneId of nextConnected) {
      if (!previous.has(paneId)) becameConnected = true
    }
    if (becameConnected) void refreshSessions()
  }, [paneSnapshots, refreshSessions])

  const activatePane = useCallback((tabId: string, paneId: string) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.tabId === tabId && tab.activePaneId !== paneId
          ? { ...tab, activePaneId: paneId }
          : tab
      )
    )
    setActiveTabId(tabId)
  }, [])

  const openPanelFor = useCallback((sessionId: string, panel: 'sftp' | 'monitor') => {
    setPanelTarget((prev) => ({ ...prev, [panel]: { id: sessionId } }))
    setEfficiencyOpen(false)
    setPortForwardOpen(false)
    setDockCollapsed(false)
    if (panel === 'sftp') setSftpOpen(true)
    else setMonitorOpen(true)
  }, [])

  const handleCrossHostAction = useCallback(
    (
      session: SessionRecord,
      action: 'sftp' | 'monitor' | 'port-forward'
    ) => {
      if (session.type !== 'ssh') return
      setPendingAction(null)
      if (!sessions.some((item) => item.id === session.id && item.type === 'ssh')) {
        showNotice(t('目标会话已删除，已取消操作'), 'error')
        return
      }
      if (action === 'port-forward') {
        const target = { id: session.id, key: nextId('forward') }
        setPanelTarget((prev) => ({ ...prev, portForward: target }))
        setDockCollapsed(false)
        setEfficiencyOpen(false)
        setSftpOpen(false)
        setMonitorOpen(false)
        setExecDrawerOpen(false)
        setPortForwardOpen(true)
        return
      }
      // A disconnected pane must not shadow a usable one for the same host.
      let existing: { tabId: string; paneId: string } | null = null
      let best = -1
      for (const tab of tabs) {
        for (const paneId of collectPaneIds(tab.root)) {
          if (panes[paneId]?.sessionId !== session.id) continue
          const status = paneSnapshots[paneId]?.status
          const rank = status === 'connected' ? 2 : status === 'error' || status === 'disconnected' ? 0 : 1
          const score = rank * 3 + (tab === activeTab ? (tab.activePaneId === paneId ? 2 : 1) : 0)
          if (score > best) {
            best = score
            existing = { tabId: tab.tabId, paneId }
          }
        }
      }
      if (existing) {
        activatePane(existing.tabId, existing.paneId)
        const snap = paneSnapshots[existing.paneId]
        if (snap?.status === 'connected') {
          openPanelFor(session.id, action)
          return
        }
        if (existing.paneId in pendingConnectPaneIds) {
          showNotice(
            t('该窗格待连接，请先点击“连接此窗格”后再打开{feature}', {
              feature: action === 'sftp' ? 'SFTP' : t('监控')
            }),
            'error'
          )
          return
        }
        if (!snap || snap.status === 'idle' || snap.status === 'connecting') {
          setPendingAction({
            sessionId: session.id,
            paneId: existing.paneId,
            tabId: existing.tabId,
            action
          })
          return
        }
        showNotice(
          t('会话尚未连接，无法打开{feature}', {
            feature: action === 'sftp' ? 'SFTP' : t('监控')
          }),
          'error'
        )
        return
      }
      const tabId = nextId('tab')
      const paneId = nextId('pane')
      const meta: PaneMeta = {
        paneId,
        sessionId: session.id,
        title: session.name
      }
      const tab: WorkspaceTab = {
        tabId,
        title: session.name,
        root: { kind: 'leaf', paneId },
        activePaneId: paneId
      }
      setPanes((prev) => ({ ...prev, [paneId]: meta }))
      setTabs((prev) => [...prev, tab])
      setActiveTabId(tabId)
      setPendingAction({ sessionId: session.id, paneId, tabId, action })
    },
    [
      activatePane,
      activeTab,
      openPanelFor,
      paneSnapshots,
      panes,
      pendingConnectPaneIds,
      sessions,
      showNotice,
      tabs
    ]
  )

  // Resolve pending SFTP/monitor actions only when the target pane is still active and connected.
  useEffect(() => {
    if (!pendingAction) return
    const { sessionId, paneId, tabId, action } = pendingAction
    if (!sessions.some((session) => session.id === sessionId && session.type === 'ssh')) {
      setPendingAction(null)
      showNotice(t('目标会话已删除，已取消操作'), 'error')
      return
    }
    const tab = tabs.find((item) => item.tabId === tabId)
    if (!tab || !panes[paneId] || activeTabId !== tabId || tab.activePaneId !== paneId) {
      setPendingAction(null)
      showNotice(t('已切换会话，已取消目标操作'))
      return
    }
    const snap = paneSnapshots[paneId]
    if (!snap) return
    if (snap.status === 'connected') {
      setPendingAction(null)
      openPanelFor(sessionId, action)
      return
    }
    if (snap.status === 'error' || snap.status === 'disconnected') {
      setPendingAction(null)
      showNotice(
        t('连接失败，已取消打开{feature}', {
          feature: action === 'sftp' ? 'SFTP' : t('监控')
        }),
        'error'
      )
    }
  }, [
    activeTabId,
    openPanelFor,
    paneSnapshots,
    panes,
    pendingAction,
    sessions,
    showNotice,
    tabs
  ])

  const applyPanelsOpen = useCallback(
    (nextSidebarOpen: boolean, nextAgentOpen: boolean): void => {
      const nextViewport = window.innerWidth
      const nextDisplayed = resolvePanelWidths({
        viewportWidth: nextViewport,
        sidebarOpen: nextSidebarOpen,
        agentOpen: nextAgentOpen,
        prefs: panelPrefsRef.current
      })
      panelDisplayedRef.current = nextDisplayed
      setPanelViewportWidth(nextViewport)
      setPanelDisplayed(nextDisplayed)
      setSidebarOpen(nextSidebarOpen)
      setAgentOpen(nextAgentOpen)
    },
    []
  )

  // Unified bottom tool area: preserves parallel visibility for SFTP /
  // monitor / Exec and the existing exclusivity of efficiency tools and
  // port forwarding, while collapse/maximize keep every panel mounted.
  const dockOpenState = useMemo<DockOpenState>(
    () => ({
      sftp: sftpOpen,
      monitor: monitorOpen,
      exec: execDrawerOpen,
      efficiency: efficiencyOpen,
      portforward: portForwardOpen
    }),
    [sftpOpen, monitorOpen, execDrawerOpen, efficiencyOpen, portForwardOpen]
  )
  const dockOpenRef = useRef(dockOpenState)
  dockOpenRef.current = dockOpenState
  const dockVisible = !dockCollapsed
  const sftpVisible = sftpOpen && dockVisible
  const monitorVisible = monitorOpen && dockVisible
  const execVisible = execDrawerOpen && dockVisible
  const efficiencyVisible = efficiencyOpen && dockVisible
  const portForwardVisible = portForwardOpen && dockVisible
  const anyDockVisible = dockVisible && anyDockOpen(dockOpenState)
  const dockMaximizeActive = dockMaximized && anyDockVisible

  const applyDockState = useCallback(
    (next: DockOpenState, options?: { expand?: boolean }): void => {
      setSftpOpen(next.sftp)
      setMonitorOpen(next.monitor)
      setExecDrawerOpen(next.exec)
      setEfficiencyOpen(next.efficiency)
      setPortForwardOpen(next.portforward)
      if (options?.expand && anyDockOpen(next)) setDockCollapsed(false)
    },
    []
  )

  const clickDockTool = useCallback(
    (tool: DockToolId): void => {
      const current = dockOpenRef.current
      if (tool !== 'exec') setPendingAction(null)
      const applyPanelTargetReset = (next: DockOpenState): void => {
        if (!next[tool]) return
        if (tool === 'sftp') setPanelTarget((prev) => ({ ...prev, sftp: null }))
        else if (tool === 'monitor') setPanelTarget((prev) => ({ ...prev, monitor: null }))
        else if (tool === 'portforward') setPanelTarget((prev) => ({ ...prev, portForward: null }))
      }
      if (dockCollapsedRef.current) {
        setDockCollapsed(false)
        if (!current[tool]) {
          const next = toggleDockToolState(current, tool)
          applyPanelTargetReset(next)
          applyDockState(next, { expand: true })
        }
        return
      }
      const next = toggleDockToolState(current, tool)
      applyPanelTargetReset(next)
      applyDockState(next, { expand: true })
    },
    [applyDockState]
  )

  const openTransfers = useCallback((): void => {
    const current = dockOpenRef.current
    setPendingAction(null)
    setPanelTarget((prev) => ({ ...prev, sftp: null }))
    applyDockState(
      { ...current, sftp: true, efficiency: false, portforward: false },
      { expand: true }
    )
    setQueueOpenRequest((n) => n + 1)
  }, [applyDockState])

  const toggleDockCollapsed = useCallback((): void => setDockCollapsed((v) => !v), [])
  const toggleDockMaximized = useCallback((): void => {
    setDockCollapsed(false)
    setDockMaximized((v) => !v)
  }, [])

  const handleTransferSummary = useCallback((summary: TransferSummary): void => {
    setTransferSummary((prev) =>
      prev.active === summary.active && prev.failed === summary.failed ? prev : summary
    )
  }, [])

  // Keep a panel mounted after its first open so switching/collapsing preserves state.
  useEffect(() => {
    setEverOpenedTools((prev) => {
      const pairs: Array<[string, boolean]> = [
        ['sftp', sftpOpen],
        ['monitor', monitorOpen],
        ['exec', execDrawerOpen],
        ['efficiency', efficiencyOpen],
        ['portforward', portForwardOpen]
      ]
      let changed = false
      const next = { ...prev }
      for (const [key, open] of pairs) {
        if (open && !next[key]) {
          next[key] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [sftpOpen, monitorOpen, execDrawerOpen, efficiencyOpen, portForwardOpen])

  useEffect(() => {
    if (agentOpen) setEverOpenedAgent(true)
  }, [agentOpen])

  const queuePanelPrefs = useCallback((next: PanelWidthPrefs, immediate: boolean): void => {
    panelPrefsRef.current = next
    setPanelPrefs(next)
    if (panelPersistTimer.current !== null) {
      window.clearTimeout(panelPersistTimer.current)
      panelPersistTimer.current = null
    }
    if (immediate) {
      writePanelWidths(next)
    } else {
      // Keyboard nudges arrive rapidly; coalesce their writes.
      panelPersistTimer.current = window.setTimeout(() => {
        panelPersistTimer.current = null
        writePanelWidths(panelPrefsRef.current)
      }, 250)
    }
  }, [])

  const panelContextFor = useCallback((side: PanelSide): PanelSideContext => {
    const displayed = panelDisplayedRef.current
    const openSidebar = sidebarOpenRef.current
    const openAgent = agentOpenRef.current
    return {
      viewportWidth: window.innerWidth,
      sidebarOpen: openSidebar,
      agentOpen: openAgent,
      otherWidth:
        side === 'sidebar'
          ? openAgent
            ? displayed.agent
            : 0
          : openSidebar
            ? displayed.sidebar
            : 0
    }
  }, [])

  const previewPanelWidth = useCallback((side: PanelSide, width: number): void => {
    const next = { ...panelDisplayedRef.current, [side]: width }
    panelDisplayedRef.current = next
    setPanelDisplayed(next)
  }, [])

  const commitPanelWidth = useCallback(
    (side: PanelSide, width: number): void => {
      const next = { ...panelDisplayedRef.current, [side]: width }
      panelDisplayedRef.current = next
      setPanelDisplayed(next)
      queuePanelPrefs({ ...panelPrefsRef.current, [side]: width }, true)
    },
    [queuePanelPrefs]
  )

  const cancelPanelWidth = useCallback(
    (side: PanelSide, restoreWidth: number): void => {
      previewPanelWidth(side, restoreWidth)
    },
    [previewPanelWidth]
  )

  const stepPanelWidth = useCallback(
    (side: PanelSide, key: 'ArrowLeft' | 'ArrowRight'): void => {
      const currentWidth = panelDisplayedRef.current[side]
      const nextWidth = nextPanelWidthForKey(side, currentWidth, key, panelContextFor(side))
      if (nextWidth === null || nextWidth === currentWidth) return
      const next = { ...panelDisplayedRef.current, [side]: nextWidth }
      panelDisplayedRef.current = next
      setPanelDisplayed(next)
      queuePanelPrefs({ ...panelPrefsRef.current, [side]: nextWidth }, false)
    },
    [panelContextFor, queuePanelPrefs]
  )

  const resetPanelWidth = useCallback(
    (side: PanelSide): void => {
      const target = defaultWidthWithinLimits(side, panelContextFor(side))
      const next = { ...panelDisplayedRef.current, [side]: target }
      panelDisplayedRef.current = next
      setPanelDisplayed(next)
      queuePanelPrefs({ ...panelPrefsRef.current, [side]: PANEL_WIDTH_DEFAULTS[side] }, true)
    },
    [panelContextFor, queuePanelPrefs]
  )

  useEffect(() => {
    const handleResize = (): void => {
      const nextViewport = window.innerWidth
      const nextDisplayed = resolvePanelWidths({
        viewportWidth: nextViewport,
        sidebarOpen: sidebarOpenRef.current,
        agentOpen: agentOpenRef.current,
        prefs: panelPrefsRef.current
      })
      panelDisplayedRef.current = nextDisplayed
      setPanelViewportWidth(nextViewport)
      setViewportHeight(window.innerHeight)
      setPanelDisplayed(nextDisplayed)
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  useEffect(
    () => () => {
      if (panelPersistTimer.current !== null) {
        window.clearTimeout(panelPersistTimer.current)
        panelPersistTimer.current = null
        writePanelWidths(panelPrefsRef.current)
      }
    },
    []
  )

  const queueSftpPref = useCallback((height: number, immediate: boolean): void => {
    const next = Math.max(0, Math.round(height))
    sftpPrefRef.current = next
    setSftpPref(next)
    if (sftpPersistTimer.current !== null) {
      window.clearTimeout(sftpPersistTimer.current)
      sftpPersistTimer.current = null
    }
    if (immediate) {
      writeSftpHeight(next)
    } else {
      // Keyboard nudges arrive rapidly; coalesce their writes.
      sftpPersistTimer.current = window.setTimeout(() => {
        sftpPersistTimer.current = null
        writeSftpHeight(sftpPrefRef.current)
      }, 250)
    }
  }, [])

  // Measure the central column so the SFTP drawer height respects the header,
  // status bar, divider and any other open drawers.
  useLayoutEffect(() => {
    const column = workspaceColRef.current
    if (!column) return
    const measure = (): void => {
      const columnHeight = column.clientHeight
      let otherHeight = 0
      for (const child of Array.from(column.children)) {
        if (child.classList.contains('stage')) continue
        // The dock scrolls internally; its drawers never squeeze the terminal.
        if (child.classList.contains('dock-panels')) continue
        otherHeight += child.getBoundingClientRect().height
      }
      setSftpLayout((prev) =>
        Math.abs(prev.columnHeight - columnHeight) < 0.5 &&
        Math.abs(prev.otherHeight - otherHeight) < 0.5
          ? prev
          : { columnHeight, otherHeight }
      )
    }
    measure()
    const resizeObserver = new ResizeObserver(measure)
    const observed = new Set<Element>()
    const syncObserved = (): void => {
      for (const child of Array.from(column.children)) {
        if (child.classList.contains('stage') || child.classList.contains('dock-panels')) continue
        if (!observed.has(child)) {
          observed.add(child)
          resizeObserver.observe(child)
        }
      }
      for (const child of Array.from(observed)) {
        if (!column.contains(child)) {
          resizeObserver.unobserve(child)
          observed.delete(child)
        }
      }
    }
    syncObserved()
    resizeObserver.observe(column)
    const mutationObserver = new MutationObserver(() => {
      syncObserved()
      measure()
    })
    mutationObserver.observe(column, { childList: true })
    return () => {
      resizeObserver.disconnect()
      mutationObserver.disconnect()
    }
  }, [sftpOpen, monitorOpen, execDrawerOpen, efficiencyOpen, portForwardOpen, panelViewportWidth])

  useEffect(
    () => () => {
      if (sftpPersistTimer.current !== null) {
        window.clearTimeout(sftpPersistTimer.current)
        sftpPersistTimer.current = null
        writeSftpHeight(sftpPrefRef.current)
      }
    },
    []
  )

  const minTerminalHeight = terminalMinHeightForViewport(viewportHeight)
  const sftpLayoutWithMin = useMemo<SftpLayoutInput>(
    () => ({ ...sftpLayout, minTerminalHeight }),
    [sftpLayout, minTerminalHeight]
  )
  const sftpHeight = resolveSftpDrawerHeight({
    ...sftpLayoutWithMin,
    preferred: sftpDragPreview ?? sftpPref
  })
  const sftpHeightRef = useRef(sftpHeight)
  sftpHeightRef.current = sftpHeight
  const sftpResizeLimits = sftpDrawerLimits(sftpLayoutWithMin)
  // No handle when other drawers leave no room to resize into.
  const sftpResizable = sftpResizeLimits.max > sftpResizeLimits.min

  const previewSftpHeight = useCallback((height: number): void => {
    setSftpDragPreview(height)
  }, [])

  const commitSftpHeight = useCallback(
    (height: number): void => {
      setSftpDragPreview(null)
      queueSftpPref(height, true)
    },
    [queueSftpPref]
  )

  const cancelSftpHeight = useCallback((): void => {
    setSftpDragPreview(null)
  }, [])

  const stepSftpHeight = useCallback(
    (key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'): void => {
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return
      const current = sftpHeightRef.current
      const next = nextSftpHeightForKey(current, key, sftpLayoutWithMin)
      if (next === null || next === current) return
      queueSftpPref(next, false)
    },
    [queueSftpPref, sftpLayoutWithMin]
  )

  const resetSftpHeight = useCallback((): void => {
    setSftpDragPreview(null)
    // Persist the default preference so wider windows restore the default too.
    queueSftpPref(SFTP_HEIGHT_DEFAULT, true)
  }, [queueSftpPref])

  const requestAttachment = useCallback(
    (sessionId: string, input: AiContextCaptureInput) => {
      applyPanelsOpen(sidebarOpenRef.current, true)
      draftRequestSeqRef.current += 1
      setAttachmentRequest({ id: draftRequestSeqRef.current, sessionId, input })
    },
    [applyPanelsOpen]
  )

  const handleAttachMonitorSnapshot = useCallback(
    (sessionId: string) => {
      requestAttachment(sessionId, { kind: 'monitor_snapshot' })
    },
    [requestAttachment]
  )

  const handleAttachFileSnippet = useCallback(
    (sessionId: string, path: string, startLine?: number, endLine?: number) => {
      requestAttachment(sessionId, { kind: 'file_snippet', path, startLine, endLine })
    },
    [requestAttachment]
  )

  const handleAiDiagnose = useCallback(
    (sessionId: string, selectedText: string | null, terminalId?: string | null) => {
      const selected = (selectedText ?? '').trim()
      const attachable =
        selected.length > 0 && typeof terminalId === 'string' && terminalId.trim().length > 0
      const text = attachable
        ? t('请分析以下已附加的终端选中内容，定位报错原因并给出排查建议：')
        : selected
          ? `${t('请分析以下终端输出内容，定位报错原因并给出排查建议：')}\n\n\`\`\`\n${selected.slice(0, 8000)}\n\`\`\``
          : t('请读取当前终端最近输出并分析报错与原因')
      applyPanelsOpen(sidebarOpenRef.current, true)
      draftRequestSeqRef.current += 1
      setDraftPrompt({
        id: draftRequestSeqRef.current,
        sessionId,
        text,
        attachment: attachable
          ? { kind: 'terminal_selection', terminalId: terminalId!, text: selected }
          : undefined
      })
    },
    [applyPanelsOpen]
  )

  const handleDisconnectSession = useCallback(
    async (sessionId: string) => {
      const res = await window.remoteApi.ssh.disconnect(sessionId)
      if (!res.ok) showNotice(res.error, 'error')
      else showNotice(t('已断开该会话的 SSH 连接'))
    },
    [showNotice]
  )

  const handleDeleteSession = useCallback(
    async (session: SessionRecord) => {
      let bookmarkNote = ''
      if (session.type === 'ssh') {
        const countRes = await window.remoteApi.bookmarks.count(session.id)
        if (countRes.ok && countRes.data > 0) {
          bookmarkNote = `\n${t('将同时删除该会话的 {count} 条本机目录书签（远端目录和文件保留）。', {
            count: countRes.data
          })}`
        }
      }
      const message = t(
        '确认删除会话“{name}”？\n协议：{protocol}\n地址：{address}{bookmarks}',
        {
          name: session.name,
          protocol: session.type.toUpperCase(),
          address: `${session.host}:${session.port}`,
          bookmarks: bookmarkNote
        }
      )
      if (!window.confirm(message)) return
      const res = await window.remoteApi.session.delete(session.id)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return
      }
      showNotice(t('已删除会话：{name}', { name: session.name }))
      setBookmarkManagerSession((prev) => (prev?.id === session.id ? null : prev))
      await refreshSessions()
    },
    [refreshSessions, showNotice]
  )

  const handleToggleFavorite = useCallback(
    async (session: SessionRecord) => {
      const res = await window.remoteApi.session.setFavorite(session.id, !session.isFavorite)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return
      }
      showNotice(res.data.isFavorite ? t('已收藏会话：{name}', { name: session.name }) : t('已取消收藏：{name}', { name: session.name }))
      await refreshSessions()
    },
    [refreshSessions, showNotice]
  )

  const handleCopyHostAddress = useCallback(
    async (session: SessionRecord) => {
      try {
        await navigator.clipboard.writeText(session.host)
        showNotice(t('已复制主机地址：{address}', { address: session.host }))
      } catch {
        showNotice(t('复制失败，请手动复制'), 'error')
      }
    },
    [showNotice]
  )

  const handleMoveSession = useCallback(
    async (id: string, targetGroupId: string | null, beforeId: string | null) => {
      const res = await window.remoteApi.session.move({ id, targetGroupId, beforeId })
      if (!res.ok) {
        showNotice(res.error, 'error')
        await refreshSessions()
        return false
      }
      await refreshSessions()
      return true
    },
    [refreshSessions, showNotice]
  )

  const handleSaveGroup = useCallback(
    async (input: SessionGroupInput) => {
      const res = await window.remoteApi.session.groups.save(input)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return null
      }
      await refreshGroups()
      return res.data
    },
    [refreshGroups, showNotice]
  )

  const handleDeleteGroup = useCallback(
    async (id: string) => {
      const res = await window.remoteApi.session.groups.delete(id)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return false
      }
      showNotice(t('已删除分组，其中的会话已移至未分组'))
      await Promise.all([refreshGroups(), refreshSessions()])
      return true
    },
    [refreshGroups, refreshSessions, showNotice]
  )

  const handleMoveGroup = useCallback(
    async (input: SessionGroupMoveInput) => {
      const res = await window.remoteApi.session.groups.move(input)
      if (!res.ok) {
        showNotice(res.error, 'error')
        await refreshGroups()
        return false
      }
      await refreshGroups()
      return true
    },
    [refreshGroups, showNotice]
  )

  const openNewSession = useCallback((groupId: string | null, type?: SessionType) => {
    setEditingSession(null)
    setCopySource(null)
    setModalInitialType(type)
    setModalGroupId(groupId)
    setModalOpen(true)
  }, [])

  const openEditSession = useCallback((session: SessionRecord) => {
    setEditingSession(session)
    setCopySource(null)
    setModalInitialType(undefined)
    setModalGroupId(session.groupId ?? null)
    setModalOpen(true)
  }, [])

  const openCopySessionConfig = useCallback((session: SessionRecord) => {
    setEditingSession(null)
    setCopySource(session)
    setModalInitialType(undefined)
    setModalGroupId(session.groupId ?? null)
    setModalOpen(true)
  }, [])

  const openQuickFind = useCallback(() => setQuickFindOpen(true), [])

  const loadQuickCommands = useCallback(async () => {
    const res = await window.remoteApi.efficiency.listQuickCommands()
    if (!res.ok) {
      showNotice(res.error, 'error')
      return []
    }
    return res.data
  }, [showNotice])

  const quickFindPanes = useMemo<QuickFindPaneEntry[]>(() => {
    const list: QuickFindPaneEntry[] = []
    for (const tab of tabs) {
      const ids = collectPaneIds(tab.root)
      ids.forEach((paneId, index) => {
        const meta = panes[paneId]
        if (!meta) return
        const session = sessionMap.get(meta.sessionId)
        if (!session) return
        const snap = paneSnapshots[paneId]
        const tabTitle = sessionMap.get(tab.activePaneId)?.name ?? tab.title
        list.push({
          tabId: tab.tabId,
          paneId,
          session,
          groupPath: session.groupId ? groupPathNames(groups, session.groupId).join(' / ') : '',
          tabTitle,
          paneNumber: index + 1,
          status: paneId in pendingConnectPaneIds ? 'pending' : (snap?.status ?? 'idle')
        })
      })
    }
    return list
  }, [tabs, panes, sessionMap, paneSnapshots, pendingConnectPaneIds, groups])

  const openSessionIds = useMemo(
    () => new Set(Object.values(panes).map((meta) => meta.sessionId)),
    [panes]
  )
  const quickFindSessions = useMemo<QuickFindSessionEntry[]>(
    () =>
      sessions
        .filter((session) => !openSessionIds.has(session.id))
        .map((session) => ({
          session,
          groupPath: session.groupId ? groupPathNames(groups, session.groupId).join(' / ') : ''
        })),
    [sessions, openSessionIds, groups]
  )

  const quickFindActions = useMemo<QuickFindActionEntry[]>(() => {
    const terminalRequired = new Set([
      'split-horizontal',
      'split-vertical',
      'terminal-search',
      'ai-diagnose',
      'close-pane',
      'copy-paste'
    ])
    return APP_ACTIONS.map((action) => {
      let disabledReason: string | null = null
      if (terminalRequired.has(action.id) && (!activeTab || !activePaneMeta)) {
        disabledReason = t('需要已打开的终端窗格')
      } else if (
        action.id === 'terminal-search' &&
        (!activePaneSnap || activePaneSnap.status !== 'connected')
      ) {
        disabledReason = t('当前窗格未连接')
      } else if (action.id === 'switch-tab' && tabs.length <= 1) {
        disabledReason = t('当前只有一个标签')
      }
      return { action, disabledReason }
    })
  }, [activeTab, activePaneMeta, activePaneSnap, tabs.length, lang])

  const activeSendSummary = useMemo(() => {
    const sourcePaneId = activeTab?.activePaneId
    if (!sourcePaneId) return null
    const snapshot = captureSendSnapshot(sourcePaneId)
    if (!snapshot) return null
    const described = describeSendSnapshot(snapshot)
    return {
      targetCount: described.targetCount,
      hostCount: described.hostCount,
      labels: described.labels
    }
  }, [activeTab, captureSendSnapshot, describeSendSnapshot])

  const runQuickFindAction = useCallback(
    (actionId: string): void => {
      switch (actionId) {
        case 'split-horizontal':
          if (activeTab) handleSplitPane(activeTab.tabId, activeTab.activePaneId, 'horizontal')
          break
        case 'split-vertical':
          if (activeTab) handleSplitPane(activeTab.tabId, activeTab.activePaneId, 'vertical')
          break
        case 'terminal-search':
          if (activeTab) setSearchOpenPaneId(activeTab.activePaneId)
          break
        case 'ai-diagnose':
          if (activePaneMeta) {
            handleAiDiagnose(
              activePaneMeta.sessionId,
              terminalRegistry.get(activePaneMeta.paneId)?.term.getSelection() || null,
              paneSnapshots[activePaneMeta.paneId]?.terminalId ?? null
            )
          }
          break
        case 'copy-paste':
          if (activePaneMeta) {
            const instance = terminalRegistry.get(activePaneMeta.paneId)
            if (instance && instance.copySelection()) {
              showNotice(t('已复制选中内容'))
            } else {
              void handlePasteClipboard(activePaneMeta.paneId)
            }
          }
          break
        case 'switch-tab':
          if (tabs.length > 1) {
            const idx = tabs.findIndex((item) => item.tabId === activeTabId)
            const next = tabs[(idx + 1) % tabs.length]
            if (next) setActiveTabId(next.tabId)
          }
          break
        case 'close-pane':
          if (activeTab) requestClosePane(activeTab.tabId, activeTab.activePaneId)
          break
        case 'quick-find':
          setQuickFindOpen(true)
          break
        case 'new-session':
          openNewSession(null)
          break
        case 'settings':
          openSettings('general')
          break
        case 'sync-input':
          setSyncPopoverOpen(true)
          break
        case 'quick-commands':
          setPendingAction(null)
          setDockCollapsed(false)
          setEfficiencyOpen(true)
          setSftpOpen(false)
          setMonitorOpen(false)
          setPortForwardOpen(false)
          setExecDrawerOpen(false)
          break
        case 'sftp':
          setPendingAction(null)
          setDockCollapsed(false)
          setPanelTarget((prev) => ({ ...prev, sftp: null }))
          setSftpOpen(true)
          setEfficiencyOpen(false)
          setPortForwardOpen(false)
          break
        case 'monitor':
          setPendingAction(null)
          setDockCollapsed(false)
          setPanelTarget((prev) => ({ ...prev, monitor: null }))
          setMonitorOpen(true)
          setEfficiencyOpen(false)
          setPortForwardOpen(false)
          break
        case 'port-forward':
          setPendingAction(null)
          setDockCollapsed(false)
          setPanelTarget((prev) => ({ ...prev, portForward: null }))
          setPortForwardOpen(true)
          setEfficiencyOpen(false)
          setSftpOpen(false)
          setMonitorOpen(false)
          setExecDrawerOpen(false)
          break
        case 'agent':
          setDraftPrompt(null)
          applyPanelsOpen(sidebarOpen, true)
          break
        case 'exec':
          setDockCollapsed(false)
          setExecDrawerOpen(true)
          setEfficiencyOpen(false)
          setPortForwardOpen(false)
          break
        default:
          break
      }
    },
    [
      activePaneMeta,
      activeTab,
      activeTabId,
      applyPanelsOpen,
      handleAiDiagnose,
      handlePasteClipboard,
      handleSplitPane,
      openNewSession,
      openSettings,
      requestClosePane,
      showNotice,
      sidebarOpen,
      tabs
    ]
  )

  const handleQuickFindSend = useCallback(
    (text: string, execute: boolean): boolean => {
      const sourcePaneId = activeTab?.activePaneId
      if (!sourcePaneId) {
        showNotice(t('请先打开并连接终端'), 'error')
        return false
      }
      return requestSend(sourcePaneId, text, execute, 'quick-command')
    },
    [activeTab, requestSend, showNotice]
  )

  const handleEfficiencySend = useCallback(
    (
      text: string,
      execute: boolean,
      options?: { snapshot?: SendSnapshot; previewed?: boolean; origin?: string }
    ): boolean => {
      const sourcePaneId = options?.snapshot?.sourcePaneId ?? activeTab?.activePaneId
      if (!sourcePaneId) {
        showNotice(t('请先打开并连接终端'), 'error')
        return false
      }
      return requestSend(sourcePaneId, text, execute, options?.origin ?? 'quick-command', {
        snapshot: options?.snapshot,
        previewed: options?.previewed
      })
    },
    [activeTab, requestSend, showNotice]
  )

  const handleFocusLoss = useCallback((): void => {
    void window.remoteApi.updateGetInstallGuard().then((res) => {
      if (!res.ok) return
      const guard = res.data
      if (guard.dirtyRemoteEditor) {
        setPendingAction(null)
        setDockCollapsed(false)
        setSftpOpen(true)
        setEfficiencyOpen(false)
        setPortForwardOpen(false)
        return
      }
      if (guard.pendingApprovalCount > 0 || guard.activeAiRunCount > 0) {
        setDraftPrompt(null)
        applyPanelsOpen(sidebarOpenRef.current, true)
        return
      }
      if (guard.activeExecCount > 0) {
        setDockCollapsed(false)
        setExecDrawerOpen(true)
        setEfficiencyOpen(false)
        setPortForwardOpen(false)
        return
      }
      if (guard.activePortForwardCount > 0) {
        setPendingAction(null)
        setDockCollapsed(false)
        setPanelTarget((prev) => ({ ...prev, portForward: null }))
        setPortForwardOpen(true)
        setEfficiencyOpen(false)
        setSftpOpen(false)
        setMonitorOpen(false)
        setExecDrawerOpen(false)
        return
      }
      if (guard.activeSftpTransferCount > 0) {
        setPendingAction(null)
        setDockCollapsed(false)
        setSftpOpen(true)
        setEfficiencyOpen(false)
        setPortForwardOpen(false)
      }
    })
  }, [applyPanelsOpen])

  focusLossHandlerRef.current = handleFocusLoss

  const openSftpForAgentPath = useCallback((sessionId: string, filePath: string): void => {
    setPanelTarget((prev) => ({ ...prev, sftp: { id: sessionId, path: filePath } }))
    setDockCollapsed(false)
    setSftpOpen(true)
    setEfficiencyOpen(false)
    setPortForwardOpen(false)
    setMonitorOpen(false)
    setExecDrawerOpen(false)
  }, [])

  const updateSetting = useCallback(
    async (
      patch: Partial<AppSettings>
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      const { terminalFontSize, ...rest } = patch
      let target: Partial<AppSettings> = patch
      if (terminalFontSize !== undefined) {
        const sync = fontSyncRef.current
        const fontResult = sync
          ? await sync.setExplicitUnits(terminalFontUnits(terminalFontSize))
          : await writeTerminalFontSize(terminalFontUnits(terminalFontSize))
        if (!fontResult.ok) {
          if (!sync) showNotice(fontResult.error, 'error')
          return fontResult
        }
        if (Object.keys(rest).length === 0) return { ok: true }
        target = rest
      }
      const res = await window.remoteApi.settings.set(target)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return { ok: false, error: res.error }
      }
      setSettings(res.data)
      setLanguage(res.data.language)
      return { ok: true }
    },
    [showNotice, writeTerminalFontSize]
  )

  const handlePickLogDir = useCallback(async () => {
    const res = await window.remoteApi.settings.pickLogDir()
    if (!res.ok) {
      showNotice(res.error, 'error')
      return
    }
    if (res.data) await updateSetting({ terminalLogDir: res.data })
  }, [showNotice, updateSetting])

  const handleDownloadUpdate = useCallback(async () => {
    const res = await window.remoteApi.updateDownload()
    if (!res.ok) {
      showNotice(res.error, 'error')
      return
    }
    setUpdateState(res.data)
  }, [showNotice])

  const handleOpenReleasePage = useCallback(async () => {
    const res = await window.remoteApi.updateOpenReleasePage()
    if (!res.ok) showNotice(res.error, 'error')
  }, [showNotice])

  const handleIgnoreUpdate = useCallback(
    async (version: string | null) => {
      const res = await window.remoteApi.updateIgnoreVersion(version)
      if (!res.ok) {
        showNotice(res.error, 'error')
        return
      }
      setSettings(res.data)
      if (version) setDismissedUpdateVersion(version)
    },
    [showNotice]
  )

  const installOutcome = useCallback(
    (decision: UpdateInstallDecision): void => {
      if (decision.status === 'confirmation-required') {
        setInstallConfirm({ requestId: decision.requestId, risks: decision.risks })
        return
      }
      setInstallConfirm(null)
      if (decision.status === 'stale') {
        showNotice(t('更新安装请求已失效，请重新点击安装'), 'error')
      }
    },
    [showNotice]
  )

  const requestInstallUpdate = useCallback(async () => {
    if (installRequestBusyRef.current) return
    installRequestBusyRef.current = true
    try {
      const res = await window.remoteApi.updateInstall({ dirtyRemoteEditor })
      if (!res.ok) {
        showNotice(res.error, 'error')
        return
      }
      installOutcome(res.data)
    } catch (err) {
      showNotice(err instanceof Error ? err.message : t('重启安装失败'), 'error')
    } finally {
      installRequestBusyRef.current = false
    }
  }, [dirtyRemoteEditor, installOutcome, showNotice])

  const confirmInstallUpdate = useCallback(async () => {
    const current = installConfirmRef.current
    if (!current || installRequestBusyRef.current) return
    installRequestBusyRef.current = true
    // Close the modal right away so a double click cannot submit twice.
    setInstallConfirm(null)
    try {
      const res = await window.remoteApi.updateInstallConfirm({
        requestId: current.requestId,
        dirtyRemoteEditor
      })
      if (!res.ok) {
        showNotice(res.error, 'error')
        return
      }
      installOutcome(res.data)
    } catch (err) {
      showNotice(err instanceof Error ? err.message : t('重启安装失败'), 'error')
    } finally {
      installRequestBusyRef.current = false
    }
  }, [dirtyRemoteEditor, installOutcome, showNotice])

  const cancelInstallUpdate = useCallback((): void => {
    const current = installConfirmRef.current
    if (current) {
      void window.remoteApi
        .updateInstallCancel({ requestId: current.requestId })
        .catch(() => undefined)
    }
    setInstallConfirm(null)
    installRequestBusyRef.current = false
  }, [])

  const currentHostkey = hostkeyQueue[0] ?? null
  const installRisks = installConfirm?.risks ?? []

  async function handleConfirmHostkey(accept: boolean): Promise<void> {
    if (!currentHostkey) return
    const res = await window.remoteApi.hostkey.confirm(currentHostkey.requestId, accept)
    if (!res.ok) showNotice(res.error, 'error')
    setHostkeyQueue((prev) => prev.filter((r) => r.requestId !== currentHostkey.requestId))
  }

  // Global keyboard shortcuts for workspace navigation.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      // Dialogs own their keyboard handling and must block background shortcuts.
      if (sendPreviewRef.current || closeConfirmRef.current || quickFindOpenRef.current) return
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab' && tabs.length > 1) {
        e.preventDefault()
        const idx = tabs.findIndex((t) => t.tabId === activeTabId)
        const step = e.shiftKey ? -1 : 1
        const next = tabs[(idx + step + tabs.length) % tabs.length]
        if (next) setActiveTabId(next.tabId)
        return
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyW' && activeTab) {
        e.preventDefault()
        requestClosePane(activeTab.tabId, activeTab.activePaneId)
        return
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyP') {
        e.preventDefault()
        setQuickFindOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [tabs, activeTabId, activeTab, requestClosePane])

  const updateAvailableVersion = updateState?.availableVersion ?? null
  const updateInstallReady = Boolean(
    updateState &&
      updateState.mode === 'nsis' &&
      updateAvailableVersion &&
      updateState.downloadedVersion === updateAvailableVersion &&
      (updateState.phase === 'downloaded' || updateState.phase === 'error')
  )
  const ignoredUpdate = Boolean(
    updateAvailableVersion && settings.ignoredUpdateVersion === updateAvailableVersion
  )
  const bannerDismissed = Boolean(
    updateAvailableVersion && dismissedUpdateVersion === updateAvailableVersion
  )
  const showUpdateBanner = Boolean(
    updateState &&
      updateAvailableVersion &&
      !ignoredUpdate &&
      !bannerDismissed &&
      (updateInstallReady ||
        (updateState.phase === 'available' && updateState.mode === 'portable') ||
        (updateState.phase === 'available' &&
          updateState.mode === 'nsis' &&
          !settings.autoDownloadUpdates))
  )

  const sidebarResizeLimits = panelSideLimits('sidebar', {
    viewportWidth: panelViewportWidth,
    sidebarOpen,
    agentOpen,
    otherWidth: agentOpen ? panelDisplayed.agent : 0
  })
  const agentResizeLimits = panelSideLimits('agent', {
    viewportWidth: panelViewportWidth,
    sidebarOpen,
    agentOpen,
    otherWidth: sidebarOpen ? panelDisplayed.sidebar : 0
  })

  return (
    <div
      className="workbench"
      style={
        {
          '--sidebar-width': `${panelDisplayed.sidebar}px`,
          '--agent-width': `${panelDisplayed.agent}px`
        } as React.CSSProperties
      }
    >
      {sidebarOpen && (
        <>
          <SessionSidebar
            sessions={sessions}
            groups={groups}
            groupsLoaded={groupsLoaded}
            states={states}
            activeSessionId={workspaceSelection.activeSessionId}
            onOpenSession={(session) => void openSession(session)}
            onEditSession={openEditSession}
            onCopySessionConfig={openCopySessionConfig}
            onCopyHostAddress={(session) => void handleCopyHostAddress(session)}
            onDeleteSession={(session) => void handleDeleteSession(session)}
            onToggleFavorite={(session) => void handleToggleFavorite(session)}
            onDisconnectSession={(session) => void handleDisconnectSession(session.id)}
            onOpenSplit={handleOpenSessionSplit}
            onCrossHostAction={handleCrossHostAction}
            onManageBookmarks={(session) => setBookmarkManagerSession(session)}
            onMoveSession={handleMoveSession}
            onSaveGroup={handleSaveGroup}
            onDeleteGroup={handleDeleteGroup}
            onMoveGroup={handleMoveGroup}
            onNewSession={(groupId) => openNewSession(groupId)}
            onOpenTransfer={() => setTransferOpen(true)}
            onNotice={showNotice}
          />
          <PanelResizer
            side="sidebar"
            value={panelDisplayed.sidebar}
            min={sidebarResizeLimits.min}
            max={sidebarResizeLimits.max}
            onPreview={(width) => previewPanelWidth('sidebar', width)}
            onCommit={(width) => commitPanelWidth('sidebar', width)}
            onCancel={(width) => cancelPanelWidth('sidebar', width)}
            onStep={(key) => {
              if (key === 'ArrowLeft' || key === 'ArrowRight') stepPanelWidth('sidebar', key)
            }}
            onReset={() => resetPanelWidth('sidebar')}
          />
        </>
      )}

      <div className={`workspace-col${dockMaximizeActive ? ' is-dock-maximized' : ''}`} ref={workspaceColRef}>
        <header className="tab-bar">
          <button
            type="button"
            className="toolbar-btn"
            title={sidebarOpen ? t('收起会话栏') : t('展开会话栏')}
            onClick={() => applyPanelsOpen(!sidebarOpen, agentOpen)}
          >
            {sidebarOpen ? '◧' : '◨'}
          </button>

          <div className="tabs-strip" role="tablist">
            {tabs.map((tab) => {
              const isCurrent = tab.tabId === activeTabId
              const paneIds = collectPaneIds(tab.root)
              const activeSnap = paneSnapshots[tab.activePaneId]
              const dotStatus = activeSnap?.status ?? 'idle'
              const meta = panes[tab.activePaneId]
              const liveSession = meta ? sessionMap.get(meta.sessionId) : undefined
              const tabTitle = liveSession ? liveSession.name : tab.title

              return (
                <div
                  key={tab.tabId}
                  role="tab"
                  aria-selected={isCurrent}
                  className={`tab-item ${isCurrent ? 'is-active' : ''}`}
                  onClick={() => setActiveTabId(tab.tabId)}
                  onAuxClick={(e) => {
                    if (e.button === 1) requestCloseTab(tab.tabId)
                  }}
                >
                  <span className={`status-dot status-${dotStatus}`} />
                  <span className="tab-title">{tabTitle}</span>
                  {paneIds.length > 1 && (
                    <span className="tab-split-count mono">{paneIds.length}</span>
                  )}
                  <button
                    type="button"
                    className="tab-close"
                    title={t('关闭标签')}
                    onClick={(e) => {
                      e.stopPropagation()
                      requestCloseTab(tab.tabId)
                    }}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>

          <div className="tab-bar-tools">
            <div className="sync-control" ref={syncControlRef}>
              <button
                type="button"
                className={`toolbar-btn sync-toggle ${syncState.enabled ? 'sync-active' : ''}`}
                onClick={() => setSyncPopoverOpen((v) => !v)}
                title={t('同步输入：向多个已连接终端广播键盘输入')}
              >
                {syncState.enabled
                  ? t('同步中 ({count})', { count: syncTargets.length })
                  : t('同步输入')}
              </button>
              {syncPopoverOpen && (
                <div className="sync-popover" onMouseDown={(e) => e.stopPropagation()}>
                  <div className="sync-popover-head">
                    <strong>{t('同步输入')}</strong>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setSyncPopoverOpen(false)}
                    >
                      ×
                    </button>
                  </div>
                  <label className="sync-enable-row">
                    <input
                      type="checkbox"
                      checked={syncState.enabled}
                      onChange={(e) =>
                        setSyncState((prev) => ({ ...prev, enabled: e.target.checked }))
                      }
                    />
                    <span>{t('开启同步输入')}</span>
                  </label>
                  {syncState.enabled && (
                    <div className="sync-warning">
                      {t('注意：同步输入会将键入内容发送到多个终端，请确认目标主机。')}
                    </div>
                  )}
                  <div className="sync-mode-row">
                    <button
                      type="button"
                      className={`toggle-chip ${syncState.mode === 'tab' ? 'on' : ''}`}
                      onClick={() =>
                        setSyncState((prev) => ({ ...prev, mode: 'tab' }))
                      }
                    >
                      {t('当前标签分屏')}
                    </button>
                    <button
                      type="button"
                      className={`toggle-chip ${syncState.mode === 'custom' ? 'on' : ''}`}
                      onClick={() =>
                        setSyncState((prev) => ({ ...prev, mode: 'custom' }))
                      }
                    >
                      {t('自定义窗格')}
                    </button>
                  </div>
                  {syncState.mode === 'tab' ? (
                    <div className="sync-hint">
                      {t('当前标签已连接窗格：{count} 个', { count: syncTargets.length })}
                    </div>
                  ) : (
                    <div className="sync-pane-list">
                      {Object.keys(panes).length === 0 && (
                        <div className="sync-hint">{t('暂无终端窗格')}</div>
                      )}
                      {Object.values(panes).map((meta) => {
                        const connected = connectedPaneIds.includes(meta.paneId)
                        const checked = syncState.customPaneIds.includes(meta.paneId)
                        const sessionName = sessionMap.get(meta.sessionId)?.name ?? meta.title
                        return (
                          <label
                            key={meta.paneId}
                            className={`sync-pane-item ${connected ? '' : 'is-disabled'}`}
                          >
                            <input
                              type="checkbox"
                              disabled={!connected}
                              checked={checked && connected}
                              onChange={(e) =>
                                setSyncState((prev) => {
                                  const next = new Set(prev.customPaneIds)
                                  if (e.target.checked) next.add(meta.paneId)
                                  else next.delete(meta.paneId)
                                  return { ...prev, customPaneIds: [...next] }
                                })
                              }
                            />
                            <span className="sync-pane-name">{sessionName}</span>
                            <span className="sync-pane-tab">
                              {paneTabTitle.get(meta.paneId) ?? ''}
                            </span>
                            <span className="sync-pane-state">
                              {connected ? t('已连接') : t('未连接')}
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                  <div className="sync-popover-foot">
                    {t('已选同步目标：{count} 个', { count: syncTargets.length })}
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              className={`toolbar-btn ${agentOpen ? 'active' : ''}`}
              onClick={() => {
                setDraftPrompt(null)
                applyPanelsOpen(sidebarOpen, !agentOpen)
              }}
              title={t('AI Agent 运维助手')}
            >
              {t('Agent')}
            </button>
            <button
              type="button"
              className="toolbar-btn"
              onClick={() => openNewSession(null)}
            >
              {t('+ 会话')}
            </button>
            <button
              type="button"
              className="toolbar-btn"
              onClick={openQuickFind}
              title={t('快速查找 (Ctrl+Shift+P)')}
              data-testid="toolbar-quick-find"
            >
              {t('快速查找')}
            </button>
            <button
              type="button"
              className={`toolbar-btn ${settingsOpen ? 'active' : ''}`}
              onClick={() => {
                if (settingsOpen) closeSettings()
                else openSettings('general')
              }}
              title={t('设置')}
            >
              ⚙
            </button>
          </div>
        </header>

        {showUpdateBanner && updateState && updateAvailableVersion && (
          <div className="update-banner" role="status">
            <span className="update-banner-dot" />
            <span className="update-banner-text">
              {updateInstallReady
                ? t('新版本 v{version} 已下载就绪，重启后完成更新', { version: updateAvailableVersion })
                : updateState.mode === 'portable'
                  ? t('发现新版本 v{version}（便携版需手动下载）', { version: updateAvailableVersion })
                  : t('发现新版本 v{version}', { version: updateAvailableVersion })}
            </span>
            <div className="update-banner-actions">
              {updateInstallReady && (
                <>
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => void requestInstallUpdate()}
                  >
                    {t('重启并安装')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => setDismissedUpdateVersion(updateAvailableVersion)}
                  >
                    {t('稍后')}
                  </button>
                </>
              )}
              {updateState.phase === 'available' && updateState.mode === 'portable' && (
                <button
                  type="button"
                  className="btn-primary btn-xs"
                  onClick={() => void handleOpenReleasePage()}
                >
                  {t('前往下载')}
                </button>
              )}
              {updateState.phase === 'available' && updateState.mode === 'nsis' && (
                <button
                  type="button"
                  className="btn-primary btn-xs"
                  onClick={() => void handleDownloadUpdate()}
                >
                  {t('下载更新')}
                </button>
              )}
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => void handleIgnoreUpdate(updateAvailableVersion)}
              >
                {t('跳过此版本')}
              </button>
            </div>
          </div>
        )}

        <main className="stage">
          {tabs.length === 0 ? (
            <div className="welcome-stage">
              <div className="welcome-card">
                <h1 className="home-title">{t('会话工作台')}</h1>
                <p className="home-desc">
                  {t(
                    '从收藏、最近使用或左侧分组树选择主机。SSH 在内嵌终端打开，RDP 使用系统远程桌面。'
                  )}
                </p>

                <div className="home-sessions">
                  {sessions.length === 0 ? (
                    <div className="welcome-empty">
                      <div className="welcome-cta">
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => openNewSession(null, 'ssh')}
                        >
                          {t('+ 新建 SSH 会话')}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => openNewSession(null, 'rdp')}
                        >
                          {t('+ 新建 RDP 会话')}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setTransferOpen(true)}
                        >
                          {t('导入会话')}
                        </button>
                      </div>
                      <p className="welcome-empty-hint">
                        {t('还没有会话。新建一个主机，或从 JSON / ~/.ssh/config 导入。')}
                      </p>
                    </div>
                  ) : (
                    <>
                      {favoriteHome.length > 0 && (
                        <section
                          className={`home-section${favoriteHome.length === 1 ? ' is-single' : ''}`}
                        >
                          <div className="home-section-head">
                            <span className="home-section-title">{t('我的收藏')}</span>
                            <span className="home-section-count">({favoriteHome.length})</span>
                          </div>
                          <div className="home-section-grid">
                            {favoriteHome.map((s) => (
                              <HomeSessionCard
                                key={s.id}
                                session={s}
                                metaLabel={s.groupId ? t('分组') : undefined}
                                metaValue={
                                  s.groupId
                                    ? groupPathNames(groups, s.groupId).join(' / ')
                                    : undefined
                                }
                                isSingle={favoriteHome.length === 1}
                                isTotalSingle={
                                  favoriteHome.length + recentHome.length === 1
                                }
                                onOpen={(session) => void openSession(session)}
                              />
                            ))}
                          </div>
                        </section>
                      )}

                      {recentHome.length > 0 && (
                        <section
                          className={`home-section${recentHome.length === 1 ? ' is-single' : ''}`}
                        >
                          <div className="home-section-head">
                            <span className="home-section-title">{t('最近使用')}</span>
                            <span className="home-section-count">({recentHome.length})</span>
                          </div>
                          <div className="home-section-grid">
                            {recentHome.map((s) => (
                              <HomeSessionCard
                                key={s.id}
                                session={s}
                                metaLabel={s.lastUsedAt ? t('上次使用') : undefined}
                                metaValue={
                                  s.lastUsedAt
                                    ? new Date(s.lastUsedAt).toLocaleString()
                                    : undefined
                                }
                                metaMono
                                isSingle={recentHome.length === 1}
                                isTotalSingle={
                                  favoriteHome.length + recentHome.length === 1
                                }
                                onOpen={(session) => void openSession(session)}
                              />
                            ))}
                          </div>
                        </section>
                      )}

                      {favoriteHome.length === 0 && recentHome.length === 0 && (
                        <div className="welcome-guide">
                          {t(
                            '已有会话但暂无收藏或使用记录。请在左侧会话栏选择分组或主机，右键可收藏与整理。'
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {sessions.length > 0 && (
                  <div className="home-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => openNewSession(null, 'ssh')}
                    >
                      {t('+ 新建 SSH')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => openNewSession(null, 'rdp')}
                    >
                      {t('+ 新建 RDP')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setTransferOpen(true)}
                    >
                      {t('导入 / 导出')}
                    </button>
                  </div>
                )}

                <div className="home-divider" aria-hidden="true" />

                <section className="home-shortcuts" aria-label={t('常用快捷键')}>
                  <h2 className="home-shortcuts-title">{t('常用快捷键')}</h2>
                  <div className="shortcut-grid mono">
                    {HOME_ACTIONS.map((item) => (
                      <div className="shortcut-item" key={item.id}>
                        <kbd>{item.keys}</kbd>
                        <span className="shortcut-label">{actionLabel(item, lang)}</span>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </div>
          ) : (
            tabs.map((tab) => {
              const isTabVisible = tab.tabId === activeTabId
              return (
                <div
                  key={tab.tabId}
                  className={`tab-stage ${isTabVisible ? 'is-visible' : 'is-hidden'}`}
                >
                  <SplitLayoutView
                    node={tab.root}
                    onResizeSplit={(splitId, ratio) => handleResizeSplit(tab.tabId, splitId, ratio)}
                    onResizeSplitEnd={() => {
                      window.setTimeout(() => flushWorkspaceNow(), 0)
                    }}
                    renderLeaf={(paneId) => {
                      const meta = panes[paneId]
                      if (!meta) return null
                      const session = sessionMap.get(meta.sessionId)
                      return (
                        <TerminalPane
                          key={paneId}
                          paneId={paneId}
                          session={session}
                          sessionId={meta.sessionId}
                          fallbackTitle={meta.title}
                          isActive={isTabVisible && tab.activePaneId === paneId}
                          isTabVisible={isTabVisible}
                          searchOpen={searchOpenPaneId === paneId}
                          pendingConnect={paneId in pendingConnectPaneIds}
                          onConnectPending={() => markPaneConnecting(paneId)}
                          onFocus={() => handlePaneFocus(tab.tabId, paneId)}
                          onToggleSearch={(open) => {
                            setSearchOpenPaneId((cur) => {
                              const target = open === undefined ? cur !== paneId : open
                              return target ? paneId : cur === paneId ? null : cur
                            })
                          }}
                          onSplit={(dir) => handleSplitPane(tab.tabId, paneId, dir)}
                          onClose={() => requestClosePane(tab.tabId, paneId)}
                          onSnapshot={handlePaneSnapshot}
                          onNotice={(text) => showNotice(text, 'info')}
                          onAiDiagnose={(selected) =>
                            handleAiDiagnose(
                              meta.sessionId,
                              selected,
                              paneSnapshots[paneId]?.terminalId ?? null
                            )
                          }
                          onAdjustTerminalFontSize={handleTerminalFontWheel}
                          onPasteClipboard={handlePasteClipboard}
                          onPasteText={handlePasteText}
                          onQuickFind={openQuickFind}
                          onOpenTerminalSettings={() => openSettings('appearance', true)}
                          newTerminalScrollback={appearance.preferences.terminalScrollbackLines}
                          isSyncTarget={syncTargets.includes(paneId)}
                        />
                      )
                    }}
                  />
                </div>
              )
            })
          )}
        </main>

        <nav className="utility-bar" aria-label={t('会话工具')}>
          <div className="utility-tabs">
            <button
              type="button"
              className={`utility-tab ${sftpOpen ? 'active' : ''}${sftpVisible ? ' is-visible' : ''}`}
              aria-pressed={sftpOpen}
              onClick={() => clickDockTool('sftp')}
              title={t('SFTP 文件浏览与上传下载')}
              data-testid="utility-files"
            >
              <Icon name="folder" />
              <span>{t('文件')}</span>
            </button>
            <button
              type="button"
              className={`utility-tab ${monitorOpen ? 'active' : ''}${monitorVisible ? ' is-visible' : ''}`}
              aria-pressed={monitorOpen}
              onClick={() => clickDockTool('monitor')}
              title={t('服务器实时监控（CPU/内存/磁盘/网络与进程）')}
              data-testid="utility-monitor"
            >
              <Icon name="monitor" />
              <span>{t('监控')}</span>
            </button>
            <button
              type="button"
              className={`utility-tab ${execDrawerOpen ? 'active' : ''}${execVisible ? ' is-visible' : ''}`}
              aria-pressed={execDrawerOpen}
              onClick={() => clickDockTool('exec')}
              title={t('独立 Exec 通道（非交互命令执行与取消）')}
              data-testid="utility-exec"
            >
              <Icon name="terminal" />
              <span>{t('命令')}</span>
            </button>
            <button
              type="button"
              className={`utility-tab ${sftpOpen ? 'active' : ''}${sftpVisible ? ' is-visible' : ''}`}
              aria-pressed={sftpOpen}
              onClick={openTransfers}
              title={t('传输队列与后台传输')}
              data-testid="utility-transfers"
            >
              <Icon name="upload" />
              <span>{t('传输')}</span>
              {transferSummary.active > 0 && (
                <span
                  className="utility-count"
                  title={t('{count} 个传输进行中', { count: transferSummary.active })}
                >
                  {transferSummary.active}
                </span>
              )}
              {transferSummary.failed > 0 && (
                <span
                  className="utility-count is-danger"
                  title={t('{count} 个传输失败', { count: transferSummary.failed })}
                >
                  {transferSummary.failed}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`utility-tab ${efficiencyOpen ? 'active' : ''}${efficiencyVisible ? ' is-visible' : ''}`}
              aria-pressed={efficiencyOpen}
              onClick={() => clickDockTool('efficiency')}
              title={t('快捷命令与命令历史')}
              data-testid="utility-efficiency"
            >
              <Icon name="clock" />
              <span>{t('快捷命令')}</span>
            </button>
            <button
              type="button"
              className={`utility-tab ${portForwardOpen ? 'active' : ''}${portForwardVisible ? ' is-visible' : ''}`}
              aria-pressed={portForwardOpen}
              onClick={() => clickDockTool('portforward')}
              title={t('端口转发（本地/远程/动态 SOCKS5）')}
              data-testid="utility-portforward"
            >
              <Icon name="server" />
              <span>
                {portForwardCount > 0
                  ? t('转发 ({count})', { count: portForwardCount })
                  : t('端口转发')}
              </span>
            </button>
          </div>
          <div className="utility-actions">
            {dockCollapsed && anyDockOpen(dockOpenState) && (
              <span className="utility-collapsed-hint" role="status">
                {t('工具区已收起')}
              </span>
            )}
            <button
              type="button"
              className="icon-btn utility-icon-btn"
              onClick={toggleDockMaximized}
              disabled={!anyDockVisible}
              aria-pressed={dockMaximizeActive}
              title={dockMaximizeActive ? t('恢复工具区大小') : t('放大当前工具区')}
              aria-label={dockMaximizeActive ? t('恢复工具区大小') : t('放大当前工具区')}
              data-testid="utility-maximize"
            >
              <Icon name={dockMaximizeActive ? 'collapse' : 'expand'} />
            </button>
            <button
              type="button"
              className="icon-btn utility-icon-btn"
              onClick={toggleDockCollapsed}
              disabled={!anyDockOpen(dockOpenState)}
              aria-pressed={dockCollapsed}
              title={dockCollapsed ? t('展开工具区') : t('收起工具区')}
              aria-label={dockCollapsed ? t('展开工具区') : t('收起工具区')}
              data-testid="utility-collapse"
            >
              <Icon name={dockCollapsed ? 'chevron' : 'close'} />
            </button>
          </div>
        </nav>

        <div className="dock-panels" data-testid="dock-panels">
        {sftpVisible && sftpResizable && (
          <PanelResizer
            side="sftp"
            value={sftpHeight}
            min={sftpResizeLimits.min}
            max={sftpResizeLimits.max}
            onPreview={previewSftpHeight}
            onCommit={commitSftpHeight}
            onCancel={cancelSftpHeight}
            onStep={stepSftpHeight}
            onReset={resetSftpHeight}
          />
        )}
        <SftpPanel
          sessions={sessions}
          states={states}
          preferredSessionId={panelSessionId}
          pendingOnlySessionIds={pendingConnectSessionIds}
          menuTarget={panelTarget.sftp}
          remoteCwdBySession={remoteCwdBySession}
          onClose={() => {
            setSftpOpen(false)
            setPanelTarget((prev) => ({ ...prev, sftp: null }))
          }}
          onNotice={showNotice}
          onEditorDirtyChange={setDirtyRemoteEditor}
          onAttachFileSnippet={handleAttachFileSnippet}
          height={sftpHeight}
          hidden={!sftpVisible}
          queueOpenRequest={queueOpenRequest}
          onTransferSummary={handleTransferSummary}
        />

        {everOpenedTools.monitor && (
          <MonitorPanel
            sessions={sessions}
            states={states}
            preferredSessionId={panelSessionId}
            pendingOnlySessionIds={pendingConnectSessionIds}
            menuTarget={panelTarget.monitor}
            onClose={() => {
              setMonitorOpen(false)
              setPanelTarget((prev) => ({ ...prev, monitor: null }))
            }}
            onNotice={showNotice}
            onAttachToAgent={handleAttachMonitorSnapshot}
            hidden={!monitorVisible}
          />
        )}

        {everOpenedTools.exec && (
          <ExecDrawer
            sessions={sessions}
            states={states}
            preferredSessionId={
              activePaneSnap?.status === 'connected' ? activePaneMeta?.sessionId ?? null : null
            }
            onClose={() => setExecDrawerOpen(false)}
            hidden={!execVisible}
          />
        )}

        {everOpenedTools.efficiency && (
          <EfficiencyPanel
            sessions={sessions}
            activeSessionId={activePaneMeta?.sessionId ?? null}
            syncTargetCount={activeDispatchTargetCount}
            onSend={handleEfficiencySend}
            captureSendSnapshot={() =>
              activeTab ? captureSendSnapshot(activeTab.activePaneId) : null
            }
            describeSendTargets={describeSendSnapshot}
            sendSnapshotStaleReason={sendSnapshotStaleReason}
            onClose={() => setEfficiencyOpen(false)}
            onNotice={showNotice}
            hidden={!efficiencyVisible}
          />
        )}

        {everOpenedTools.portforward && (
          <PortForwardPanel
            sessions={sessions}
            states={states}
            key={panelTarget.portForward?.key}
            preferredSessionId={panelTarget.portForward?.id ?? activePaneMeta?.sessionId ?? null}
            onClose={() => {
              setPortForwardOpen(false)
              setPanelTarget((prev) => ({ ...prev, portForward: null }))
            }}
            onNotice={showNotice}
            hidden={!portForwardVisible}
          />
        )}
        </div>

        <footer className="status-bar mono">
          <div className="status-left">
            <span className={encryption ? 'status-ok' : 'status-warn'}>
              {encryption === null
                ? t('安全存储检查中')
                : encryption
                  ? t('DPAPI 加密就绪')
                  : t('凭据加密不可用')}
            </span>
            {mcpStatus?.running && (
              <button
                type="button"
                className="status-mcp-badge"
                onClick={() => openSettings('mcp')}
                title={t('打开 MCP 服务设置')}
              >
                MCP :{mcpStatus.port}
              </button>
            )}
            {activeNegotiated && (
              <span className="status-sep" title={t('当前连接 SSH 协商算法')}>
                {activeNegotiated.kex} · {activeNegotiated.hostKey} · {activeNegotiated.cipherCs}
              </span>
            )}
            {notice && (
              <span className={`status-notice tone-${notice.tone}`} title={notice.text}>{notice.text}</span>
            )}
          </div>
          <div className="status-right">
            {activePaneSnap && (
              <span>
                {activePaneSnap.renderer.toUpperCase()} {activePaneSnap.cols}×{activePaneSnap.rows}
              </span>
            )}
            {appVersion && <span>v{appVersion}</span>}
          </div>
        </footer>
      </div>

      {(agentOpen || everOpenedAgent) && (
        <>
          {agentOpen && (
            <PanelResizer
              side="agent"
              value={panelDisplayed.agent}
              min={agentResizeLimits.min}
              max={agentResizeLimits.max}
              onPreview={(width) => previewPanelWidth('agent', width)}
              onCommit={(width) => commitPanelWidth('agent', width)}
              onCancel={(width) => cancelPanelWidth('agent', width)}
              onStep={(key) => {
                if (key === 'ArrowLeft' || key === 'ArrowRight') stepPanelWidth('agent', key)
              }}
              onReset={() => resetPanelWidth('agent')}
            />
          )}
          <AgentPanel
            sessions={sessions}
            states={states}
            preferredSessionId={
              activePaneMeta && !(activePaneMeta.paneId in pendingConnectPaneIds)
                ? activePaneMeta.sessionId
                : null
            }
            activeTerminalId={activePaneSnap?.terminalId ?? null}
            saveHistoryEnabled={settings.aiSaveHistory}
            draftPrompt={draftPrompt}
            attachmentRequest={attachmentRequest}
            onFillTerminal={(code) => {
              const sourcePaneId = activeTab?.activePaneId
              if (sourcePaneId) requestSend(sourcePaneId, code, false, 'agent')
              else showNotice(t('请先打开并连接终端'), 'error')
            }}
            onOpenSftpPath={openSftpForAgentPath}
            onClose={() => applyPanelsOpen(sidebarOpen, false)}
            onNotice={showNotice}
            hidden={!agentOpen}
          />
        </>
      )}

      {modalOpen && (
        <SessionModal
          editing={editingSession}
          copyFrom={copySource}
          initialType={modalInitialType}
          initialGroupId={modalGroupId}
          groups={groups}
          sessions={sessions}
          onClose={() => {
            setModalOpen(false)
            setCopySource(null)
            setEditingSession(null)
          }}
          onSaved={(saved) => {
            setModalOpen(false)
            setCopySource(null)
            setEditingSession(null)
            showNotice(t('已保存会话：{name}', { name: saved.name }))
            void refreshSessions()
          }}
        />
      )}

      {transferOpen && (
        <SessionTransferModal
          sessions={sessions}
          groups={groups}
          onClose={() => setTransferOpen(false)}
          onImported={async () => {
            await Promise.all([refreshGroups(), refreshSessions()])
          }}
          onNotice={showNotice}
        />
      )}

      {bookmarkManagerSession && (
        <div
          className="modal-backdrop"
          onMouseDown={() => setBookmarkManagerSession(null)}
        >
          <SftpBookmarksPanel
            session={bookmarkManagerSession}
            mode="offline"
            canOpen={false}
            unavailableReason={t('请在已连接会话的文件面板中打开')}
            onClose={() => setBookmarkManagerSession(null)}
            onNotice={showNotice}
          />
        </div>
      )}

      {settingsOpen && (
        <div className="modal-backdrop" onMouseDown={() => closeSettings()}>
          <div
            className="modal settings-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="settings-title">{t('设置')}</h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => closeSettings()}
                title={t('关闭设置')}
              >
                ×
              </button>
            </div>
            <div className="modal-form">
              <div className="settings-tabs">
                <button
                  type="button"
                  className={`settings-tab ${settingsTab === 'general' ? 'is-active' : ''}`}
                  aria-pressed={settingsTab === 'general'}
                  onClick={() => setSettingsTab('general')}
                >
                  {t('常规')}
                </button>
                <button
                  type="button"
                  className={`settings-tab ${settingsTab === 'appearance' ? 'is-active' : ''}`}
                  aria-pressed={settingsTab === 'appearance'}
                  onClick={() => setSettingsTab('appearance')}
                >
                  {t('外观')}
                </button>
                <button
                  type="button"
                  className={`settings-tab ${settingsTab === 'mcp' ? 'is-active' : ''}`}
                  aria-pressed={settingsTab === 'mcp'}
                  onClick={() => setSettingsTab('mcp')}
                >
                  {t('MCP 服务')}
                </button>
              </div>
              {settingsTab === 'general' ? (
                <>
                <div className="form-grid">
                <label className="span-2">
                  {t('界面语言')}
                  <select
                    value={settings.language}
                    onChange={(e) =>
                      void updateSetting({ language: e.target.value as AppSettings['language'] })
                    }
                  >
                    <option value="zh">{t('中文')}</option>
                    <option value="en">English</option>
                  </select>
                </label>
                <label className="span-2">
                  {t('关闭主窗口时')}
                  <select
                    value={settings.closeAction}
                    onChange={(e) =>
                      void updateSetting({ closeAction: e.target.value as AppSettings['closeAction'] })
                    }
                  >
                    <option value="ask">{t('每次询问')}</option>
                    <option value="tray">{t('最小化到系统托盘')}</option>
                    <option value="exit">{t('退出程序')}</option>
                  </select>
                </label>
                </div>
                <div className="update-section">
                  <div className="update-section-head">
                    <span className="update-section-title">{t('工作区')}</span>
                  </div>
                  <label className="update-toggle">
                    <input
                      type="checkbox"
                      checked={settings.restoreWorkspace}
                      onChange={(e) =>
                        void updateSetting({ restoreWorkspace: e.target.checked })
                      }
                    />
                    <span>{t('启动时恢复上次的 SSH 标签与分屏')}</span>
                  </label>
                  <div className="update-hint">
                    {t('只在本机记住布局。重新打开后，点击各窗格的「连接此窗格」才会连接。')}
                  </div>
                </div>
                <div className="update-section">
                  <div className="update-section-head">
                    <span className="update-section-title">{t('快速查找')}</span>
                  </div>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    data-testid="settings-quick-find"
                    onClick={() => {
                      setSettingsOpen(false)
                      setQuickFindOpen(true)
                    }}
                  >
                    {t('打开快速查找 (Ctrl+Shift+P)')}
                  </button>
                  <div className="update-hint">
                    {t('搜索已打开窗格、已保存会话、操作与快捷键；查找不会连接主机或执行命令。')}
                  </div>
                </div>
                <div className="update-section">
                  <div className="update-section-head">
                    <span className="update-section-title">{t('AI 设置')}</span>
                  </div>
                  <label className="update-toggle">
                    <input
                      type="checkbox"
                      checked={settings.aiSaveHistory}
                      onChange={(e) =>
                        void updateSetting({ aiSaveHistory: e.target.checked })
                      }
                    />
                    <span>
                      {t('保存 AI 对话历史与任务记录（更改从下一次发送生效；工具审计单独保留）')}
                    </span>
                  </label>
                  <div className="update-hint">
                    {t(
                      '关闭后不再新写对话、消息、任务记录或运行记录，已有记录仍可只读浏览；工具审计保持独立策略，单独保留。'
                    )}
                  </div>
                </div>
                <div className="update-section">
                  <div className="update-section-head">
                    <span className="update-section-title">{t('终端日志')}</span>
                  </div>
                  <label className="update-toggle">
                    <input
                      type="checkbox"
                      checked={settings.terminalLogEnabled}
                      onChange={(e) =>
                        void updateSetting({ terminalLogEnabled: e.target.checked })
                      }
                    />
                    <span>{t('新打开终端自动开始记录日志')}</span>
                  </label>
                  <label className="update-toggle">
                    <input
                      type="checkbox"
                      checked={settings.terminalLogStripAnsi}
                      onChange={(e) =>
                        void updateSetting({ terminalLogStripAnsi: e.target.checked })
                      }
                    />
                    <span>{t('日志剥离 ANSI 转义序列')}</span>
                  </label>
                  <div className="log-dir-row">
                    <input
                      className="log-dir-input mono"
                      value={settings.terminalLogDir}
                      placeholder={t('默认目录：用户数据目录/logs')}
                      readOnly
                    />
                    <button type="button" className="btn-ghost btn-xs" onClick={() => void handlePickLogDir()}>
                      {t('选择目录')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => void updateSetting({ terminalLogDir: '' })}
                    >
                      {t('恢复默认')}
                    </button>
                  </div>
                </div>
              {updateState && (
                <div className="update-section">
                  <div className="update-section-head">
                    <span className="update-section-title">{t('软件更新')}</span>
                    <span className="update-section-version mono">
                      v{updateState.currentVersion || appVersion}
                      <span className="update-mode-tag">
                        {updateState.mode === 'nsis'
                          ? t('安装版')
                          : updateState.mode === 'portable'
                            ? t('便携版')
                            : t('开发模式')}
                      </span>
                    </span>
                  </div>
                  <label className="update-toggle">
                    <input
                      type="checkbox"
                      checked={settings.autoCheckUpdates}
                      onChange={(e) => void updateSetting({ autoCheckUpdates: e.target.checked })}
                    />
                    <span>{t('启动时自动检查更新')}</span>
                  </label>
                  <label
                    className={`update-toggle ${updateState.mode !== 'nsis' ? 'is-disabled' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={settings.autoDownloadUpdates}
                      disabled={updateState.mode !== 'nsis'}
                      onChange={(e) =>
                        void updateSetting({ autoDownloadUpdates: e.target.checked })
                      }
                    />
                    <span>{t('发现新版本时自动后台下载')}</span>
                  </label>
                  {updateState.mode !== 'nsis' && (
                    <p className="update-hint">
                      {updateState.mode === 'portable'
                        ? t('便携版仅支持检查更新，需手动下载安装包。')
                        : t('仅安装版支持自动后台下载与重启安装。')}
                    </p>
                  )}
                  <div className="update-status-line">
                    <span className={`update-status phase-${updateState.phase}`}>
                      {updateState.phase === 'unsupported'
                        ? updateState.mode === 'dev'
                          ? t('开发模式不支持自动更新')
                          : t('尚未配置发布仓库')
                        : updateState.phase === 'idle'
                          ? t('尚未检查更新')
                          : updateState.phase === 'checking'
                            ? t('正在检查更新…')
                            : updateState.phase === 'available' && updateState.availableVersion
                              ? t('发现新版本 v{version}', {
                                  version: updateState.availableVersion
                                })
                              : updateState.phase === 'not-available'
                                ? t('当前已是最新版本')
                                : updateState.phase === 'downloading'
                                  ? t('正在下载更新…')
                                  : updateState.phase === 'downloaded' &&
                                      updateState.availableVersion
                                    ? t('新版本 v{version} 已下载就绪，重启后完成更新', {
                                        version: updateState.availableVersion
                                      })
                                    : updateState.phase === 'installing'
                                      ? t('正在准备重启安装…')
                                      : updateState.phase === 'error'
                                        ? updateState.error
                                          ? t(updateState.error)
                                          : t('检查更新失败')
                                        : t('尚未检查更新')}
                    </span>
                  </div>
                  {updateState.phase === 'downloading' && updateState.progress && (
                    <div className="update-progress-wrap">
                      <div className="update-progress-track">
                        <div
                          className="update-progress-fill"
                          style={{
                            width: `${Math.min(100, Math.max(0, updateState.progress.percent))}%`
                          }}
                        />
                      </div>
                      <div className="update-progress-meta mono">
                        <span>
                          {t('下载中 {percent}%', {
                            percent: Math.round(updateState.progress.percent)
                          })}
                        </span>
                        <span>
                          {formatUpdateBytes(updateState.progress.transferred)} /{' '}
                          {formatUpdateBytes(updateState.progress.total)}
                        </span>
                        <span>{formatUpdateBytes(updateState.progress.bytesPerSecond)}/s</span>
                      </div>
                    </div>
                  )}
                  <div className="update-actions">
                    {(updateState.phase === 'idle' ||
                      updateState.phase === 'not-available' ||
                      updateState.phase === 'available' ||
                      updateState.phase === 'error') && (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void runUpdateCheck()}
                      >
                        {t('检查更新')}
                      </button>
                    )}
                    {updateState.phase === 'checking' && (
                      <button type="button" className="btn-primary btn-xs" disabled>
                        {t('正在检查…')}
                      </button>
                    )}
                    {updateState.phase === 'error' && updateState.availableVersion && (
                      <>
                        {updateInstallReady ? (
                          <button
                            type="button"
                            className="btn-primary btn-xs"
                            onClick={() => void requestInstallUpdate()}
                          >
                            {t('重启并安装')}
                          </button>
                        ) : (
                          updateState.mode === 'nsis' && (
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              onClick={() => void handleDownloadUpdate()}
                            >
                              {t('重试下载')}
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => void handleOpenReleasePage()}
                        >
                          {t('手动下载')}
                        </button>
                      </>
                    )}
                    {updateState.phase === 'available' && updateState.mode === 'nsis' && (
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        onClick={() => void handleDownloadUpdate()}
                      >
                        {t('下载更新')}
                      </button>
                    )}
                    {updateState.phase === 'available' && updateState.mode === 'portable' && (
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        onClick={() => void handleOpenReleasePage()}
                      >
                        {t('前往发布页下载')}
                      </button>
                    )}
                    {updateState.phase === 'available' &&
                      updateState.availableVersion &&
                      settings.ignoredUpdateVersion === updateState.availableVersion && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => void handleIgnoreUpdate(null)}
                        >
                          {t('清除忽略')}
                        </button>
                      )}
                    {updateState.phase === 'downloading' && (
                      <button type="button" className="btn-primary btn-xs" disabled>
                        {t('下载中 {percent}%', {
                          percent: Math.round(updateState.progress?.percent ?? 0)
                        })}
                      </button>
                    )}
                    {updateState.phase === 'downloaded' && (
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        onClick={() => void requestInstallUpdate()}
                      >
                        {t('重启并安装')}
                      </button>
                    )}
                    {updateState.phase === 'installing' && (
                      <button type="button" className="btn-primary btn-xs" disabled>
                        {t('正在准备重启安装…')}
                      </button>
                    )}
                  </div>
                  {updateState.releaseNotes && (
                    <div className="update-notes-wrap">
                      <div className="update-notes-title">{t('更新摘要')}</div>
                      <pre className="update-notes">{updateState.releaseNotes}</pre>
                    </div>
                  )}
                </div>
              )}
                </>
              ) : settingsTab === 'appearance' ? (
                <AppearanceSettingsSection
                  settings={settings}
                  resolvedTheme={appearance.resolvedTheme}
                  onChange={updateSetting}
                  differingScrollbackCount={scrollbackDiffCount}
                  openTerminalCount={openTerminalCount}
                  focusTerminalPreferences={settingsFocusTerminalPrefs}
                />
              ) : (
                <McpSettingsSection
                  status={mcpStatus}
                  sessions={sessions}
                  states={states}
                  onStatus={setMcpStatus}
                  onNotice={showNotice}
                />
              )}
              <div className="modal-actions">
                <button type="button" className="btn-primary" onClick={() => closeSettings()}>
                  {t('关闭')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {installConfirm && (
        <div className="modal-backdrop">
          <div className="modal update-confirm-modal">
            <div className="modal-header">
              <h2>{t('有任务正在进行')}</h2>
            </div>
            <div className="update-confirm-body">
              <p className="update-confirm-lead">{t('重启更新将断开以下进行中的任务：')}</p>
              <ul className="update-confirm-list">
                {installRisks.map((item) => (
                  <li key={item.key} data-install-risk={item.key}>
                    {exitRiskLabel(item)}
                  </li>
                ))}
              </ul>
              <p className="update-confirm-warn">{t('重启安装会中断以上任务，是否继续？')}</p>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn-ghost" onClick={cancelInstallUpdate}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="btn-ghost"
                data-testid="install-confirm-return"
                onClick={() => {
                  cancelInstallUpdate()
                  handleFocusLoss()
                }}
              >
                {t('返回处理')}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  void confirmInstallUpdate()
                }}
              >
                {t('确认重启安装')}
              </button>
            </div>
          </div>
        </div>
      )}

      {exitDialog && (
        <ExitDialogModal
          request={exitDialog}
          onRespond={(action, remember) => void handleExitDialogRespond(action, remember)}
        />
      )}

      {currentHostkey && (
        <div className="modal-backdrop">
          <div className="modal hostkey-modal">
            <div className="modal-header">
              <h2>{t('确认未知主机指纹')}</h2>
            </div>
            <div className="hostkey-body">
              <p className="hostkey-lead">
                {t('首次连接到此主机，请核对服务器公钥指纹后再继续：')}
              </p>
              {currentHostkey.viaJump && (
                <p className="hostkey-via">
                  {t('正经由跳板机 {name} 连接', { name: currentHostkey.viaJump })}
                </p>
              )}
              <div className="hostkey-kv mono">
                <div>
                  <span>{t('主机')}</span>
                  <strong>
                    {currentHostkey.host}:{currentHostkey.port}
                  </strong>
                </div>
                <div>
                  <span>{t('密钥类型')}</span>
                  <strong>{currentHostkey.keyType}</strong>
                </div>
                <div>
                  <span>{t('SHA256 指纹')}</span>
                  <strong className="fingerprint">{currentHostkey.fingerprint}</strong>
                </div>
              </div>
              <p className="hostkey-warn">
                {t('信任后指纹将写入本地 known_hosts；后续连接若检测到指纹变化会自动硬阻断。')}
              </p>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => void handleConfirmHostkey(false)}
              >
                {t('拒绝连接')}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleConfirmHostkey(true)}
              >
                {t('信任并连接')}
              </button>
            </div>
          </div>
        </div>
      )}
      {sendPreview && (
        <SendPreviewModal
          preview={sendPreview}
          staleReason={sendPreviewStaleReason}
          onCancel={closeSendPreview}
          onConfirm={handleConfirmSend}
        />
      )}
      {closeConfirm && closeConfirmView && (
        <CloseConfirmModal
          kind={closeConfirm.kind}
          activeTargets={closeConfirmView.activeTargets}
          outputTargets={closeConfirmView.outputTargets}
          impact={closeImpact}
          onCancel={closeCloseConfirm}
          onCopyAndClose={() => void handleCopyAndClose()}
          onConfirm={handleConfirmClose}
        />
      )}
      {quickFindOpen && (
        <QuickFindModal
          panes={quickFindPanes}
          sessions={quickFindSessions}
          actions={quickFindActions}
          activeSendSummary={activeSendSummary}
          loadCommands={loadQuickCommands}
          onSwitchPane={(tabId, paneId) => activatePane(tabId, paneId)}
          onOpenSession={(session) => void openSession(session)}
          onRunAction={runQuickFindAction}
          onSendCommand={handleQuickFindSend}
          onNotice={showNotice}
          onClose={() => setQuickFindOpen(false)}
        />
      )}
    </div>
  )
}

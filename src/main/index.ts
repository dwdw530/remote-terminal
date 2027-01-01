import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { join, resolve } from 'path'
import { autoUpdater } from 'electron-updater'
import { registerIpc } from './ipc'
import { initDatabase, closeDatabase, getDb } from './store/db'
import { DatabaseCompatibilityError } from './store/migrations'
import {
  getSettings,
  setSettingsDbProvider,
  settingsEvents,
  updateSettings
} from './store/settings'
import { tr } from './i18n'
import { sshPool, configureSshPoolDependencies } from './ssh/pool'
import { openProxySocket } from './ssh/proxy'
import { PortForwardManager } from './ssh/portForward'
import { getKnownHost, saveKnownHost } from './security/knownHosts'
import {
  getSession,
  getSessionWithSecret,
  listSessions,
  touchSessionLastUsed,
  setSessionDbProvider,
  setSessionSecretCryptoProvider,
  setSessionActivityProvider
} from './store/sessions'
import { setSessionGroupDbProvider } from './store/sessionGroups'
import { createSystemRdpLauncher } from './rdp/launcher'
import { setPortForwardDbProvider } from './store/portForwards'
import { readRemoteFile, readdirRemote } from './sftp/remote'
import { decodeTextBuffer } from './sftp/text'
import { createMcpController, type McpController } from './mcp'
import { setMcpDbProvider } from './mcp/grants'
import { setMcpTokenCryptoProvider } from './mcp/token'
import type { McpToolDeps } from './mcp/tools'
import { encryptSecret, decryptSecret } from './store/secrets'
import { MonitorManager } from './monitor/manager'
import { MONITOR_PROBE_COMMAND } from './monitor/probe'
import { terminalManager, terminalLogManager } from './ssh/shell'
import { setEfficiencyDbProvider } from './efficiency/db'
import { sftpConnection } from './sftp/connection'
import { sftpManager } from './sftp/manager'
import {
  agentRunner,
  contextAttachmentStore,
  recoverInterruptedRuns,
  setMonitorCachedSnapshotProvider,
  setMonitorSnapshotProvider,
  setNetworkContextProvider
} from './ai/runtime'
import { destroyTray, ensureTray, isQuitting, refreshTrayMenu, setQuitting } from './tray'
import { applyAppMenu, refreshAppMenu } from './menu'
import {
  promptCloseActionDialog,
  requestAppExit,
  setExitGuardProvider,
  setExitQuitHandler
} from './exitGuard'
import { AppearanceController } from './appearance'
import { THEME_COLORS } from '@shared/appearanceTheme'
import { pickAppearanceSettings } from '@shared/appearance'
import { setBookmarkDbProvider } from './store/bookmarks'
import {
  createUpdateController,
  fetchGithubLatestRelease,
  type UpdateController
} from './updater'
import type { AppSettings, ResolvedTheme, SessionNetworkContext } from '@shared/types'

let updateController: UpdateController | null = null
let databaseFailureDialogShown = false

/**
 * Reports an unrecoverable database initialization failure once and exits
 * cleanly. The message never includes database rows, secrets or paths that
 * could leak user content.
 */
async function showDatabaseStartupFailure(err: unknown): Promise<void> {
  if (databaseFailureDialogShown) return
  databaseFailureDialogShown = true
  // Only our own compatibility errors are repeated verbatim; generic SQLite or
  // migration failures could mention schema details, so keep the message brief.
  const message =
    err instanceof DatabaseCompatibilityError && err.message
      ? err.message
      : '无法读取数据库版本信息'
  try {
    await dialog.showMessageBox({
      type: 'error',
      title: tr('数据库升级失败'),
      message: tr('数据库无法安全打开，程序已停止启动。'),
      detail: `${tr(message)}\n\n${tr('请保留数据目录，不要删除数据库文件。')}`,
      buttons: [tr('退出程序')],
      defaultId: 0,
      noLink: true
    })
  } catch {
    // Even if the dialog cannot be shown, exit without touching data.
  }
  setQuitting(true)
  app.quit()
}
let mcpController: McpController | null = null
let appearanceController: AppearanceController | null = null
const monitorManager = new MonitorManager({
  pool: sshPool,
  probeCommand: MONITOR_PROBE_COMMAND
})
const portForwardManager = new PortForwardManager({ pool: sshPool })

// Fresh cached snapshots (<= 5s old, with data) are returned directly; otherwise
// a single probe is triggered. Injected here to avoid runtime <-> main cycles.
async function getMonitorSnapshotForAi(sessionId: string, refresh: boolean) {
  const snapshot = monitorManager.getSnapshot(sessionId)
  if (
    !refresh &&
    snapshot.latest &&
    snapshot.lastSampledAt !== null &&
    Date.now() - snapshot.lastSampledAt <= 5000
  ) {
    return snapshot
  }
  return monitorManager.refresh(sessionId)
}
setMonitorSnapshotProvider(getMonitorSnapshotForAi)
setMonitorCachedSnapshotProvider((sessionId) => monitorManager.getSnapshot(sessionId))

/**
 * Read-only network topology for the built-in Agent and MCP tools.
 * Only uses session metadata + jump chain names + port-forward state; never
 * reads any password, proxy secret or private key content.
 */
function getSessionNetworkContext(sessionId: string): SessionNetworkContext | null {
  try {
    const session = listSessions().find((item) => item.id === sessionId)
    if (!session || session.type !== 'ssh') return null
    const { rules, states } = portForwardManager.list(sessionId)
    const stateByRule = new Map(states.map((state) => [state.ruleId, state]))
    const chain = sshPool.getJumpChainSummary(sessionId)
    return {
      sessionId: session.id,
      sessionName: session.name,
      host: session.host,
      port: session.port,
      username: session.username,
      jumpChain: chain.length > 0 ? chain : [session.name],
      proxyType: session.proxyType,
      proxyHost: session.proxyHost,
      proxyPort: session.proxyPort,
      portForwards: rules.map((rule) => {
        const state = stateByRule.get(rule.id)
        return {
          name: rule.name,
          type: rule.type,
          bindHost: rule.bindHost,
          bindPort: rule.bindPort,
          targetHost: rule.targetHost,
          targetPort: rule.targetPort,
          status: state?.status ?? 'stopped',
          activeConnections: state?.activeConnections ?? 0,
          bytesIn: state?.bytesIn ?? 0,
          bytesOut: state?.bytesOut ?? 0
        }
      })
    }
  } catch {
    return null
  }
}
setNetworkContextProvider(getSessionNetworkContext)

function createWindow(): void {
  const snapshot = appearanceController?.getSnapshot()
  const backgroundColor = THEME_COLORS[(snapshot?.resolvedTheme ?? 'dark') as ResolvedTheme].bgRoot
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Remote Terminal',
    show: false,
    backgroundColor,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      additionalArguments: snapshot
        ? [`--appearance-bootstrap=${JSON.stringify(snapshot)}`]
        : []
    }
  })

  win.once('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  // Block in-page navigation away from the bundled renderer.
  // Captured attachment tokens belong to one renderer document; a reload drops them.
  win.webContents.on('did-start-loading', () => {
    contextAttachmentStore.discardAll()
  })
  win.webContents.on('render-process-gone', () => {
    contextAttachmentStore.discardAll()
  })

  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    const allowed = devUrl ? url.startsWith(devUrl) : url.startsWith('file://')
    if (!allowed) {
      event.preventDefault()
      if (/^https?:\/\//.test(url)) shell.openExternal(url)
    }
  })

  // Close behavior: ask the user, or follow the remembered choice (exit / minimize to tray).
  win.on('close', (event) => {
    if (isQuitting()) return
    let closeAction: 'ask' | 'exit' | 'tray' = 'ask'
    try {
      closeAction = getSettings().closeAction
    } catch {
      // Fall back to asking if settings cannot be loaded.
    }
    if (closeAction === 'exit') {
      event.preventDefault()
      requestAppExit('window')
      return
    }
    if (closeAction === 'tray') {
      event.preventDefault()
      win.hide()
      ensureTray()
      return
    }
    // Ask mode: default to minimizing to tray so an accidental click never kills sessions.
    event.preventDefault()
    void promptCloseActionDialog(win).then(({ response, remember }) => {
      if (response === 'cancel' || win.isDestroyed()) return
      if (remember) {
        try {
          updateSettings({ closeAction: response === 'exit' ? 'exit' : 'tray' })
        } catch {
          // Persisting the preference is best-effort.
        }
      }
      if (response === 'exit') {
        requestAppExit('window')
      } else {
        win.hide()
        ensureTray()
      }
    })
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.setName('remote-terminal')

// Isolated verification can redirect userData to a temporary directory without
// touching the user's real session database.
const userDataOverride = process.env.REMOTE_TERMINAL_USER_DATA_DIR
if (userDataOverride && userDataOverride.trim()) {
  // Never fall back to the real profile if test isolation fails.
  app.setPath('userData', resolve(userDataOverride.trim()))
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    app.setAppUserModelId('com.remote-terminal.app')
    try {
      initDatabase()
    } catch (err) {
      // A future/corrupt/unreadable database must stop startup before IPC,
      // windows, tray or background services touch any persisted state.
      void showDatabaseStartupFailure(err)
      return
    }
    setSettingsDbProvider(() => getDb())
    appearanceController = new AppearanceController({
      nativeTheme: {
        get themeSource() {
          return nativeTheme.themeSource
        },
        set themeSource(value: string) {
          nativeTheme.themeSource = value as 'system' | 'light' | 'dark'
        },
        get shouldUseDarkColors() {
          return nativeTheme.shouldUseDarkColors
        },
        on: (event, listener) => nativeTheme.on(event, listener),
        removeListener: (event, listener) => nativeTheme.removeListener(event, listener)
      },
      getAppearance: () => pickAppearanceSettings(getSettings())
    })
    appearanceController.start()
    setSessionDbProvider(() => getDb())
    setSessionSecretCryptoProvider({
      encrypt: (plain) => encryptSecret(plain),
      decrypt: (ciphertext) => decryptSecret(ciphertext)
    })
    setSessionActivityProvider((sessionId) => sshPool.status(sessionId) !== 'disconnected')
    setSessionGroupDbProvider(() => getDb())
    setBookmarkDbProvider(() => getDb())
    setEfficiencyDbProvider(() => getDb())
    setPortForwardDbProvider(() => getDb())
    setMcpDbProvider(() => getDb())
    setMcpTokenCryptoProvider({
      encrypt: (plain) => encryptSecret(plain),
      decrypt: (ciphertext) => decryptSecret(ciphertext)
    })
    configureSshPoolDependencies({
      getSessionWithSecret,
      listSessions,
      getKnownHost,
      saveKnownHost,
      openProxySocket
    })
    recoverInterruptedRuns()
    updateController = createUpdateController({
      isPackaged: app.isPackaged,
      portable: Boolean(process.env.PORTABLE_EXECUTABLE_DIR),
      currentVersion: app.getVersion(),
      updater: autoUpdater,
      getSettings,
      updateSettings,
      setQuitting,
      destroyTray,
      ensureTray,
      getCloseAction: () => getSettings().closeAction,
      fetchLatestRelease: fetchGithubLatestRelease,
      translate: tr
    })
    const mcpToolDeps: McpToolDeps = {
      pool: sshPool,
      getDb,
      listSessions,
      getNetworkContext: getSessionNetworkContext,
      readTerminalOutput: (sessionId, maxChars) => {
        const ids = terminalManager.listTerminalIds(sessionId)
        const terminalId = ids[ids.length - 1]
        return terminalId ? terminalManager.readCleanBuffer(terminalId, maxChars) : ''
      },
      sftp: {
        readFile: (sessionId, path, maxBytes, encoding) =>
          sftpConnection.withChannel(sessionId, async (sftp) => {
            const buffer = await readRemoteFile(sftp, path, maxBytes)
            const decoded = decodeTextBuffer(buffer, encoding)
            return { content: decoded.content, encoding: decoded.encoding }
          }),
        listDir: (sessionId, path) =>
          sftpConnection.withChannel(sessionId, async (sftp) => {
            const entries = await readdirRemote(sftp, path)
            return entries
              .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
              .map((entry) => ({
                filename: entry.filename,
                isDirectory: entry.attrs.isDirectory,
                isSymlink: entry.attrs.isSymlink,
                size: entry.attrs.size
              }))
          })
      },
      getMonitorSnapshot: getMonitorSnapshotForAi
    }
    mcpController = createMcpController({
      getSettings,
      updateSettings,
      toolDeps: mcpToolDeps,
      serverInfo: { name: 'remote-terminal', version: app.getVersion() }
    })
    const rdpLauncher = createSystemRdpLauncher({
      getSession,
      touchLastUsed: touchSessionLastUsed,
      confirmDrives: async (target, drives) => {
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
        if (!win) return 'cancel'
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          title: tr('确认共享本地驱动器'),
          message: `${tr('远程桌面目标：')}${target}`,
          detail: `${tr('将共享以下本地驱动器：')}${drives.map((d) => `${d}:`).join(', ')}\n${tr('请核对目标和盘符。仅此次不共享会同时关闭驱动器和剪贴板共享。')}`,
          buttons: [tr('取消'), tr('仅此次不共享'), tr('确认共享并启动')],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        })
        if (win.isDestroyed()) return 'cancel'
        return response === 2 ? 'share' : response === 1 ? 'no-share' : 'cancel'
      },
      baseDir: () => join(app.getPath('temp'), 'remote-terminal-rdp')
    })
    setExitGuardProvider(() => ({
      activeSshCount: sshPool.activeCount(),
      activeSftpTransferCount: sftpManager.activeTransferCount(),
      activeAiRunCount: agentRunner.activeRunCount(),
      activeExecCount: sshPool.activeExecCount(),
      activePortForwardCount: portForwardManager.activeCount(),
      pendingApprovalCount: agentRunner.pendingApprovalCount()
    }))
    setExitQuitHandler(() => {
      setQuitting(true)
      app.quit()
    })
    registerIpc(
      updateController,
      monitorManager,
      portForwardManager,
      mcpController,
      rdpLauncher,
      appearanceController,
      process.env.REMOTE_TERMINAL_INSTALL_CONFIRM_TTL_MS
        ? Number(process.env.REMOTE_TERMINAL_INSTALL_CONFIRM_TTL_MS)
        : undefined
    )
    applyAppMenu()
    createWindow()
    updateController.start()
    void mcpController.applySettings()

    appearanceController.onChanged((snapshot) => {
      const color = THEME_COLORS[snapshot.resolvedTheme].bgRoot
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.setBackgroundColor(color)
      }
    })

    // Keep the tray icon and native menu in sync with settings changes.
    settingsEvents.on('changed', (next: AppSettings) => {
      appearanceController?.syncFromSettings()
      if (next.closeAction === 'tray') ensureTray()
      refreshTrayMenu()
      refreshAppMenu()
      // Auto-download stays explicitly controlled by the updater controller in
      // update-available; never let electron-updater download on its own.
      if (updateController) autoUpdater.autoDownload = false
    })

    if (getSettings().closeAction === 'tray') ensureTray()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }).catch((err) => {
    void showDatabaseStartupFailure(err)
  })
}

app.on('before-quit', () => {
  appearanceController?.dispose()
  updateController?.dispose()
  void mcpController?.stop()
  setQuitting(true)
  destroyTray()
  agentRunner.dispose()
  monitorManager.dispose()
  terminalManager.closeAll()
  void terminalLogManager.closeAll()
  sftpConnection.closeAll()
  portForwardManager.stopAll()
  sshPool.disconnectAll()
  setSettingsDbProvider(null)
  closeDatabase()
})

app.on('window-all-closed', () => {
  // With tray mode the window is hidden rather than closed, so this only fires on real quit.
  if (process.platform !== 'darwin') app.quit()
})

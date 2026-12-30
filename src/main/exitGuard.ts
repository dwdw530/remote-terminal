import { BrowserWindow, dialog } from 'electron'
import { IPC_EVENTS } from '@shared/ipc'
import { collectExitRisks, type ExitRiskGuard, type ExitRiskItem } from '@shared/exitRisk'
import type {
  ExitDialogRequest,
  ExitDialogResponse,
  ExitDialogRiskKey,
  UpdateInstallGuard
} from '@shared/types'
import { tr, trFormat } from './i18n'
import { ExitDialogManager } from './exitDialogManager'

type GuardProvider = () => Omit<ExitRiskGuard, 'dirtyRemoteEditor'>

let guardProvider: GuardProvider | null = null
let quitHandler: (() => void) | null = null
let uiState = { dirtyRemoteEditor: false }

const EMPTY_GUARD: ExitRiskGuard = {
  activeSshCount: 0,
  activeSftpTransferCount: 0,
  activeAiRunCount: 0,
  activeExecCount: 0,
  activePortForwardCount: 0,
  pendingApprovalCount: 0,
  dirtyRemoteEditor: false
}

const exitDialogManager = new ExitDialogManager()
const EXIT_DIALOG_DELIVERY_TIMEOUT_MS = 5000

export function setExitGuardProvider(provider: GuardProvider): void {
  guardProvider = provider
}

export function setExitQuitHandler(handler: () => void): void {
  quitHandler = handler
}

/** Renderer-pushed UI flags that main cannot read directly (e.g. unsaved remote editor). */
export function setMainUiState(patch: { dirtyRemoteEditor?: boolean }): void {
  if (!patch || typeof patch !== 'object') return
  if (typeof patch.dirtyRemoteEditor === 'boolean') {
    uiState = { ...uiState, dirtyRemoteEditor: patch.dirtyRemoteEditor }
  }
}

export function getMainUiState(): { dirtyRemoteEditor: boolean } {
  return { ...uiState }
}

/** Unified guard used by both the install-update modal and exit confirmations. */
export function getInstallGuard(): UpdateInstallGuard {
  const base = guardProvider?.() ?? EMPTY_GUARD
  const safe = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  return {
    activeSshCount: safe(base.activeSshCount),
    activeSftpTransferCount: safe(base.activeSftpTransferCount),
    activeAiRunCount: safe(base.activeAiRunCount),
    activeExecCount: safe(base.activeExecCount),
    activePortForwardCount: safe(base.activePortForwardCount),
    pendingApprovalCount: safe(base.pendingApprovalCount),
    dirtyRemoteEditor: uiState.dirtyRemoteEditor
  }
}

export function exitRiskLabel(item: ExitRiskItem): string {
  const count = item.count ?? 0
  switch (item.key) {
    case 'ssh':
      return trFormat('活跃 SSH 连接：{count}', { count })
    case 'sftp':
      return trFormat('进行中的 SFTP 传输：{count}', { count })
    case 'exec':
      return trFormat('运行中的 Exec 任务：{count}', { count })
    case 'portForward':
      return trFormat('运行中的端口转发：{count}', { count })
    case 'ai':
      return trFormat('运行中的 AI 任务：{count}', { count })
    case 'pendingApproval':
      return trFormat('待审批的 AI 操作：{count}', { count })
    case 'dirtyEditor':
      return tr('未保存的远程文件编辑')
    default:
      return ''
  }
}

function sendMenuAction(action: string): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (win && !win.isDestroyed()) win.webContents.send(IPC_EVENTS.menuAction, action)
}

function focusWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return
  try {
    if (!win.isVisible()) win.show()
    if (win.isMinimized()) win.restore()
    win.focus()
  } catch {
    // Focus is best-effort.
  }
}

function getDialogWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) return focused
  const all = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
  return all[0] ?? null
}

/**
 * Renders the exit/close prompt inside the app when the renderer is ready.
 * Returns null when the renderer is unavailable, loading or does not respond
 * in time, so callers can fall back to the native dialog.
 */
type ExitDialogInput =
  | { kind: 'exit-risk'; risks: Array<{ key: ExitDialogRiskKey; count?: number }> }
  | { kind: 'close-action' }

function askRenderer(
  win: BrowserWindow | null,
  request: ExitDialogInput
): Promise<ExitDialogResponse | null> {
  if (
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed() ||
    win.webContents.isLoading() ||
    !win.webContents.getURL()
  ) {
    return Promise.resolve(null)
  }
  const opened = exitDialogManager.open(request.kind)
  if (!opened) {
    focusWindow(win)
    return Promise.resolve(null)
  }
  focusWindow(win)
  const { requestId, promise } = opened
  let timer: NodeJS.Timeout | null = null
  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    try {
      win.removeListener('closed', onGone)
      win.webContents.removeListener('destroyed', onGone)
      win.webContents.removeListener('render-process-gone', onGone)
      win.webContents.removeListener('did-start-loading', onReload)
    } catch {
      // The window or webContents may already be gone.
    }
  }
  const onReload = (): void => {
    // A reload replaces the renderer that owns the pending prompt. Finish it
    // as a safe cancel; the next close request shows a fresh prompt.
    exitDialogManager.cancelPending()
  }
  const onGone = (): void => {
    exitDialogManager.disappear()
  }
  try {
    win.once('closed', onGone)
    win.webContents.once('destroyed', onGone)
    win.webContents.once('render-process-gone', onGone)
    win.webContents.once('did-start-loading', onReload)
    timer = setTimeout(() => {
      exitDialogManager.expireUndelivered(requestId)
    }, EXIT_DIALOG_DELIVERY_TIMEOUT_MS)
    const payload: ExitDialogRequest =
      request.kind === 'exit-risk'
        ? { requestId, kind: 'exit-risk', risks: request.risks }
        : { requestId, kind: 'close-action' }
    win.webContents.send(IPC_EVENTS.exitDialog, payload)
  } catch {
    exitDialogManager.disappear()
  }
  return promise.finally(cleanup)
}

export function acknowledgeExitDialog(requestId: unknown): boolean {
  return exitDialogManager.acknowledge(requestId)
}

/** Validates and resolves a pending in-app exit/close dialog response from the renderer. */
export function respondExitDialog(payload: unknown): boolean {
  return exitDialogManager.respond(payload)
}

function showNativeExitRiskDialog(win: BrowserWindow | null, risks: ExitRiskItem[], quit: () => void): void {
  const lines = risks.map((item) => `• ${exitRiskLabel(item)}`).join('\n')
  const detail = `${lines}\n\n${tr('退出后远端进程不一定停止，请确认。')}`
  const options = {
    type: 'warning' as const,
    title: tr('退出确认'),
    message: tr('退出将中断以下任务：'),
    detail,
    buttons: [tr('取消'), tr('返回处理'), tr('仍然退出')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const visibleParent = win && !win.isDestroyed() && win.isVisible() ? win : null
  const pending = visibleParent
    ? dialog.showMessageBox(visibleParent, options)
    : dialog.showMessageBox(options)
  void pending.then((result) => {
    if (result.response === 2) {
      quit()
      return
    }
    if (result.response === 1) {
      focusWindow(win)
      sendMenuAction('focus-loss')
    }
  })
}

/**
 * Single exit entry for the window close button, native menu quit and tray quit.
 * When any app-tracked task or unsaved edit would be lost, show the shared in-app
 * risk dialog (native fallback only when the renderer is unavailable).
 */
export function requestAppExit(_source: 'window' | 'menu' | 'tray' = 'window'): void {
  const guard = getInstallGuard()
  const risks = collectExitRisks(guard)
  const quit = (): void => {
    quitHandler?.()
  }
  if (risks.length === 0) {
    quit()
    return
  }
  const win = getDialogWindow()
  if (exitDialogManager.hasPending) {
    // A prompt is already open; focus it instead of stacking duplicates.
    focusWindow(win)
    return
  }
  const items = risks.map((item) => ({
    key: item.key as ExitDialogRiskKey,
    ...(typeof item.count === 'number' ? { count: item.count } : {})
  }))
  if (win && !win.webContents.isDestroyed() && !win.webContents.isLoading()) {
    void askRenderer(win, { kind: 'exit-risk', risks: items }).then((response) => {
      if (!response) {
        showNativeExitRiskDialog(win, risks, quit)
        return
      }
      if (response.action === 'quit') {
        quit()
        return
      }
      if (response.action === 'handle') {
        focusWindow(win)
        sendMenuAction('focus-loss')
      }
    })
    return
  }
  showNativeExitRiskDialog(win, risks, quit)
}

/**
 * Close-window choice (minimize to tray / exit program / cancel) shown in-app,
 * with a native fallback when the renderer is not ready.
 */
export function promptCloseActionDialog(
  win: BrowserWindow
): Promise<{ response: 'tray' | 'exit' | 'cancel'; remember: boolean }> {
  if (exitDialogManager.hasPending) {
    focusWindow(win)
    return Promise.resolve({ response: 'cancel', remember: false })
  }
  return askRenderer(win, { kind: 'close-action' }).then((reply) => {
    if (reply) {
      const response =
        reply.action === 'tray' ? 'tray' : reply.action === 'exit' ? 'exit' : 'cancel'
      return { response: response as 'tray' | 'exit' | 'cancel', remember: reply.remember === true }
    }
    if (win.isDestroyed()) return { response: 'cancel' as const, remember: false }
    return dialog
      .showMessageBox(win, {
        type: 'question',
        title: tr('关闭主窗口'),
        message: tr('关闭窗口时希望如何处理？'),
        detail: tr('选择“最小化到托盘”会在后台保留 SSH 连接与正在运行的任务；选择“退出程序”会结束所有连接。'),
        buttons: [tr('最小化到托盘'), tr('退出程序'), tr('取消')],
        defaultId: 0,
        cancelId: 2,
        checkboxLabel: tr('记住我的选择'),
        checkboxChecked: false,
        noLink: true
      })
      .then((result) => {
        if (result.response === 2) return { response: 'cancel' as const, remember: false }
        return {
          response: result.response === 1 ? ('exit' as const) : ('tray' as const),
          remember: Boolean(result.checkboxChecked)
        }
      })
  })
}

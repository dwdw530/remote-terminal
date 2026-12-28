import { BrowserWindow, dialog } from 'electron'
import { IPC_EVENTS } from '@shared/ipc'
import { collectExitRisks, type ExitRiskGuard, type ExitRiskItem } from '@shared/exitRisk'
import type { UpdateInstallGuard } from '@shared/types'
import { tr, trFormat } from './i18n'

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

/**
 * Single exit entry for the window close button, native menu quit and tray quit.
 * When any app-tracked task or unsaved edit would be lost, show the shared risk
 * dialog even if the user previously chose to exit directly.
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
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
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
      if (win && !win.isDestroyed()) {
        if (!win.isVisible()) win.show()
        if (win.isMinimized()) win.restore()
        win.focus()
      }
      sendMenuAction('focus-loss')
    }
  })
}

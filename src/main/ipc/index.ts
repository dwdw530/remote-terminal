import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type SaveDialogOptions
} from 'electron'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { IPC, IPC_EVENTS, IPC_SEND } from '@shared/ipc'
import {
  getSession,
  listSessions,
  saveSession,
  deleteSession,
  validateSessionInput,
  moveSession,
  setSessionFavorite,
  assignImportedSessionOrder,
  sessionHasMcpGrant
} from '../store/sessions'
import {
  listSessionGroups,
  saveSessionGroup,
  pruneEmptyImportedGroups,
  deleteSessionGroup,
  moveSessionGroup
} from '../store/sessionGroups'
import { listPortForwards, savePortForward } from '../store/portForwards'
import {
  MAX_IMPORT_JSON_BYTES,
  MAX_IMPORT_SESSIONS,
  MAX_SSH_CONFIG_BYTES,
  buildSessionExportPayload,
  commitSessionImport,
  parseSessionImportJson,
  parseSshConfigText,
  type SessionTransferDeps
} from '../store/sessionTransfer'
import type { PortForwardManager } from '../ssh/portForward'
import { encryptionAvailable } from '../store/secrets'
import type { RdpLauncherService } from '../rdp/launcher'
import { sshPool } from '../ssh/pool'
import { terminalManager, terminalLogManager } from '../ssh/shell'
import { sftpManager } from '../sftp/manager'
import { listLocal, pickLocalPaths } from '../sftp/local'
import { sftpConnection } from '../sftp/connection'
import { SftpCompareManager } from '../sftp/compareManager'
import { SftpCompareFatalError } from '../sftp/compareEngine'
import { bookmarkTargetFingerprint } from '../../shared/sftpTargets'
import { BookmarkDirectoryError, openSftpBookmark } from '../sftp/bookmarkNavigation'
import {
  countBookmarks,
  deleteBookmark,
  listBookmarks,
  saveBookmark
} from '../store/bookmarks'
import {
  deleteProvider,
  getProviderWithKey,
  listProviders,
  saveProvider,
  validateProviderInput
} from '../ai/providers'
import {
  normalizeApiProtocol,
  validateBaseUrl,
  validateCustomHeaders,
  validateProxyConfig
} from '../ai/validation'
import { testProviderConnection } from '../ai/llm'
import { createAiFetch } from '../ai/http'
import { agentRunner, contextAttachmentStore, listAuditLog } from '../ai/runtime'
import { startRunReleasingAttachments } from '../ai/contextAttachments'
import {
  clearHistory,
  conversationOwner,
  createConversation,
  deleteConversation,
  getHistory,
  getMessagePage,
  getTaskDetail,
  listConversations,
  listConversationsPage,
  listTaskPage,
  searchConversations
} from '../ai/history'
import { getSettings, settingsEvents, updateSettings } from '../store/settings'
import {
  listQuickCommands,
  saveQuickCommand,
  deleteQuickCommand
} from '../efficiency/quickCommands'
import {
  listCommandHistory,
  deleteCommandHistory,
  clearCommandHistory
} from '../efficiency/history'
import { tr, trFormat } from '../i18n'
import {
  RELEASE_CONFIG,
  isAllowedReleaseUrl,
  type UpdateController
} from '../updater'
import type { MonitorManager } from '../monitor/manager'
import type { McpController } from '../mcp'
import type { AppearanceController } from '../appearance'
import { acknowledgeExitDialog, getInstallGuard, respondExitDialog, setMainUiState } from '../exitGuard'
import { UpdateInstallCoordinator } from '../updateInstall'
import type {
  AiContextCaptureInput,
  AiRunEvent,
  AiSendInput,
  CommandHistoryQuery,
  ConflictAction,
  ConflictPolicy,
  RemoteTextEol,
  RemoteTextEncoding,
  SftpBookmarkInput,
  SftpBookmarkOpenInput,
  SftpConflictEvent,
  SftpCreateDirInput,
  SftpDeleteInput,
  SftpDownloadInput,
  SftpListRemoteInput,
  SftpPickPathsInput,
  SftpReadFileInput,
  SftpRenameInput,
  SftpSaveFileInput,
  SftpUploadInput,
  PortForwardInput,
  PortForwardRuntimeState,
  SessionImportCommitInput,
  SessionImportPreview,
  McpConfigInput,
  McpGrantInput,
  McpServerStatus,
  TerminalCwdEvent,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalLogState,
  TerminalOpenInput,
  TransferItem
} from '@shared/types'
import type { ExecInput, HostkeyRequest, MonitorSnapshot, NegotiatedInfo } from '@shared/types'

type Handler = (payload: unknown) => unknown | Promise<unknown>
type EventHandler = (payload: unknown, event: IpcMainInvokeEvent) => unknown | Promise<unknown>

function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return false
  return event.senderFrame === event.sender.mainFrame
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function parseExecInput(payload: unknown): ExecInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的执行参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const command = typeof o.command === 'string' ? o.command : ''
  if (!command.trim()) throw new Error('命令不能为空')
  const execId = typeof o.execId === 'string' && o.execId.trim() ? o.execId.trim() : undefined
  const timeoutMs = o.timeoutMs === undefined ? undefined : Number(o.timeoutMs)
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
  ) {
    throw new Error('超时时间必须在 1-600000 毫秒之间')
  }
  const maxOutputBytes = o.maxOutputBytes === undefined ? undefined : Number(o.maxOutputBytes)
  if (
    maxOutputBytes !== undefined &&
    (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > 16 * 1024 * 1024)
  ) {
    throw new Error('输出上限必须在 1024-16777216 字节之间')
  }
  return { sessionId, command, execId, timeoutMs, maxOutputBytes }
}

function parseTerminalOpenInput(payload: unknown): TerminalOpenInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的终端参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const cols = Number(o.cols)
  const rows = Number(o.rows)
  if (!Number.isInteger(cols) || cols < 2 || cols > 500) {
    throw new Error('终端列数必须在 2-500 之间')
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > 200) {
    throw new Error('终端行数必须在 1-200 之间')
  }
  const term = typeof o.term === 'string' && o.term.trim() ? o.term.trim() : undefined
  return { sessionId, cols, rows, term }
}

function parseConflictPolicy(value: unknown): ConflictPolicy {
  if (value === undefined || value === null || value === '') return 'ask'
  if (value === 'ask' || value === 'overwrite' || value === 'skip' || value === 'rename') {
    return value
  }
  throw new Error('无效的冲突处理策略')
}

function parseRemoteList(payload: unknown): SftpListRemoteInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的文件列表参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const targetPath = typeof o.path === 'string' && o.path.trim() ? o.path.trim() : undefined
  return { sessionId, path: targetPath, allowConnect: o.allowConnect === true }
}

function parseUploadInput(payload: unknown): SftpUploadInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的上传参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const remoteDir = typeof o.remoteDir === 'string' ? o.remoteDir.trim() : ''
  if (!remoteDir) throw new Error('缺少远端目录')
  if (!Array.isArray(o.localPaths)) throw new Error('缺少本地文件路径')
  const localPaths = o.localPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  if (localPaths.length === 0) throw new Error('请选择要上传的本地文件或目录')
  if (localPaths.length > 500) throw new Error('单次上传文件数量过多')
  return { sessionId, localPaths, remoteDir, conflictPolicy: parseConflictPolicy(o.conflictPolicy) }
}

function parseDownloadInput(payload: unknown): SftpDownloadInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的下载参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  const localDir = typeof o.localDir === 'string' ? o.localDir.trim() : ''
  if (!localDir) throw new Error('缺少本地目录')
  if (!Array.isArray(o.remotePaths)) throw new Error('缺少远端文件路径')
  const remotePaths = o.remotePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  if (remotePaths.length === 0) throw new Error('请选择要下载的远端文件或目录')
  if (remotePaths.length > 500) throw new Error('单次下载文件数量过多')
  return { sessionId, remotePaths, localDir, conflictPolicy: parseConflictPolicy(o.conflictPolicy) }
}

function requireString(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(message)
  return value.trim()
}

function parseCreateDirInput(payload: unknown): SftpCreateDirInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的新建目录参数')
  const o = payload as Record<string, unknown>
  const sessionId = requireString(o.sessionId, '缺少会话 ID')
  const dir = requireString(o.dir, '缺少远端目录')
  const name = requireString(o.name, '目录名不能为空')
  if (name.length > 255) throw new Error('目录名过长')
  return { sessionId, dir, name }
}

function parseRenameInput(payload: unknown): SftpRenameInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的重命名参数')
  const o = payload as Record<string, unknown>
  const sessionId = requireString(o.sessionId, '缺少会话 ID')
  const path = requireString(o.path, '缺少远端路径')
  const newName = requireString(o.newName, '新名称不能为空')
  if (newName.length > 255) throw new Error('名称过长')
  return { sessionId, path, newName }
}

function parseDeleteInput(payload: unknown): SftpDeleteInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的删除参数')
  const o = payload as Record<string, unknown>
  const sessionId = requireString(o.sessionId, '缺少会话 ID')
  if (!Array.isArray(o.paths)) throw new Error('缺少远端路径')
  const paths = o.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  if (paths.length === 0) throw new Error('请选择要删除的文件或目录')
  if (paths.length > 500) throw new Error('单次删除数量过多')
  return { sessionId, paths }
}

function parseReadFileInput(payload: unknown): SftpReadFileInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的读取参数')
  const o = payload as Record<string, unknown>
  return {
    sessionId: requireString(o.sessionId, '缺少会话 ID'),
    path: requireString(o.path, '缺少远端路径')
  }
}

function parseSaveFileInput(payload: unknown): SftpSaveFileInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的保存参数')
  const o = payload as Record<string, unknown>
  const sessionId = requireString(o.sessionId, '缺少会话 ID')
  const path = requireString(o.path, '缺少远端路径')
  if (typeof o.content !== 'string') throw new Error('缺少文件内容')
  if (o.content.length > 2 * 1024 * 1024) throw new Error('文件内容过大')
  const encoding: RemoteTextEncoding = o.encoding === 'gbk' ? 'gbk' : 'utf8'
  if (o.encoding !== 'utf8' && o.encoding !== 'gbk') throw new Error('无效的编码')
  const eol: RemoteTextEol = o.eol === 'crlf' ? 'crlf' : 'lf'
  if (o.eol !== 'lf' && o.eol !== 'crlf') throw new Error('无效的换行符')
  const expectedSize = Number(o.expectedSize)
  const expectedMtime = Number(o.expectedMtime)
  if (!Number.isFinite(expectedSize) || expectedSize < 0) throw new Error('无效的文件大小')
  if (!Number.isFinite(expectedMtime) || expectedMtime < 0) throw new Error('无效的修改时间')
  return {
    sessionId,
    path,
    content: o.content,
    encoding,
    eol,
    bom: o.bom === true,
    expectedSize: Math.floor(expectedSize),
    expectedMtime: Math.floor(expectedMtime),
    force: o.force === true
  }
}

function parsePickInput(payload: unknown): SftpPickPathsInput {
  if (!payload || typeof payload !== 'object') throw new Error('无效的文件选择参数')
  const o = payload as Record<string, unknown>
  const mode = o.mode === 'folder' ? 'folder' : 'files'
  return { mode, multiple: o.multiple === true }
}

function parseMonitorSubscribe(payload: unknown): { sessionId: string; subscriberId: string } {
  if (!payload || typeof payload !== 'object') throw new Error('无效的监控订阅参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  const subscriberId = typeof o.subscriberId === 'string' ? o.subscriberId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  if (!subscriberId) throw new Error('无效的订阅 ID')
  if (sessionId.length > 128 || subscriberId.length > 128) {
    throw new Error('无效的监控订阅参数')
  }
  return { sessionId, subscriberId }
}

function parseMonitorSessionId(payload: unknown): string {
  if (!payload || typeof payload !== 'object') throw new Error('无效的监控会话参数')
  const o = payload as Record<string, unknown>
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  if (sessionId.length > 128) throw new Error('无效的监控会话参数')
  return sessionId
}

function localizeMonitorSnapshot(snapshot: MonitorSnapshot): MonitorSnapshot {
  return snapshot.error ? { ...snapshot, error: tr(snapshot.error) } : snapshot
}

function parseTerminalId(payload: unknown): string {
  if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的终端 ID')
  return payload.trim()
}

function parseHistoryQuery(payload: unknown): CommandHistoryQuery {
  if (payload === undefined || payload === null) return {}
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('无效的历史查询参数')
  }
  const o = payload as Record<string, unknown>
  const query: CommandHistoryQuery = {}
  if (o.sessionId !== undefined) {
    if (typeof o.sessionId !== 'string') throw new Error('无效的历史查询参数')
    if (o.sessionId.trim()) query.sessionId = o.sessionId.trim()
  }
  if (o.query !== undefined) {
    if (typeof o.query !== 'string') throw new Error('无效的历史查询参数')
    query.query = o.query
  }
  if (o.limit !== undefined) {
    const limit = Number(o.limit)
    if (!Number.isFinite(limit)) throw new Error('无效的历史查询参数')
    query.limit = limit
  }
  return query
}

function localizeLogState(state: TerminalLogState): TerminalLogState {
  return state.error ? { ...state, error: tr(state.error) } : state
}

function localizePortForwardState(state: PortForwardRuntimeState): PortForwardRuntimeState {
  return state.error ? { ...state, error: tr(state.error) } : state
}

function parseOptionalSessionId(payload: unknown): string | undefined {
  if (payload === undefined || payload === null || payload === '') return undefined
  if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的会话 ID')
  return payload.trim()
}

function parseSessionIdList(payload: unknown): string[] | undefined {
  if (payload === undefined || payload === null) return undefined
  if (!Array.isArray(payload)) throw new Error('无效的会话列表')
  if (payload.length > MAX_IMPORT_SESSIONS) throw new Error('单次导出的会话数量过多')
  const ids = payload
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
  return ids
}

function parseExportPayload(payload: unknown): {
  selectedIds?: string[]
  includeNotes: boolean
} {
  if (payload === undefined || payload === null) return { includeNotes: false }
  if (Array.isArray(payload)) {
    return { selectedIds: parseSessionIdList(payload), includeNotes: false }
  }
  if (typeof payload !== 'object') throw new Error('无效的会话列表')
  const o = payload as Record<string, unknown>
  const includeNotes = o.includeNotes === true
  const selectedIds =
    o.ids === undefined ? undefined : parseSessionIdList(o.ids)
  return { selectedIds, includeNotes }
}

function parseFavoritePayload(payload: unknown): { id: string; isFavorite: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('无效的收藏设置')
  }
  const o = payload as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id.trim()) throw new Error('无效的会话 ID')
  if (typeof o.isFavorite !== 'boolean') throw new Error('无效的收藏设置')
  return { id: o.id.trim(), isFavorite: o.isFavorite }
}

function parseImportPreviewPayload(payload: unknown): {
  source: 'json' | 'ssh-config'
  useDefaultSshConfig: boolean
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('无效的导入参数')
  }
  const o = payload as Record<string, unknown>
  if (o.source !== 'json' && o.source !== 'ssh-config') {
    throw new Error('无效的导入来源')
  }
  return { source: o.source, useDefaultSshConfig: o.useDefaultSshConfig === true }
}

function localizePreview(preview: SessionImportPreview): SessionImportPreview {
  preview.warnings = preview.warnings.map(tr)
  for (const candidate of preview.candidates) candidate.warnings = candidate.warnings.map(tr)
  return preview
}

function parseImportCommitInput(payload: unknown): SessionImportCommitInput {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('无效的导入参数')
  }
  const o = payload as Record<string, unknown>
  if (!Array.isArray(o.candidates)) throw new Error('无效的导入候选列表')
  if (!Array.isArray(o.selectedKeys)) throw new Error('无效的导入选择列表')
  if (
    o.conflictMode !== 'skip' &&
    o.conflictMode !== 'duplicate' &&
    o.conflictMode !== 'overwrite'
  ) {
    throw new Error('无效的冲突处理策略')
  }
  return {
    candidates: o.candidates as SessionImportCommitInput['candidates'],
    selectedKeys: o.selectedKeys.filter(
      (key): key is string => typeof key === 'string'
    ),
    conflictMode: o.conflictMode
  }
}

async function showOpenDialogSafe(options: OpenDialogOptions) {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
}

async function showSaveDialogSafe(options: SaveDialogOptions) {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}

async function readFileWithLimit(
  filePath: string,
  maxBytes: number,
  tooLargeMessage: string
): Promise<string> {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('所选路径不是文件')
  if (stat.size > maxBytes) throw new Error(tooLargeMessage)
  const buffer = await fs.readFile(filePath)
  if (buffer.byteLength > maxBytes) throw new Error(tooLargeMessage)
  return buffer.toString('utf8')
}

/**
 * Registers every whitelisted IPC channel. Each handler validates its payload
 * (store/launcher/ssh functions do the validation) and returns a uniform result
 * object so the renderer never sees raw exceptions.
 */
export function registerIpc(
  updater: UpdateController,
  monitorManager: MonitorManager,
  portForwardManager: PortForwardManager,
  mcpController: McpController,
  rdpLauncher: RdpLauncherService,
  appearanceController: AppearanceController,
  installConfirmTtlMs?: number
): void {
  updater.subscribe((state) => {
    broadcast(IPC_EVENTS.updateState, state)
  })
  appearanceController.onChanged((snapshot) => {
    broadcast(IPC_EVENTS.appearanceChanged, snapshot)
  })
  monitorManager.on('update', (snapshot: MonitorSnapshot) => {
    broadcast(IPC_EVENTS.monitorUpdate, localizeMonitorSnapshot(snapshot))
  })
  portForwardManager.on('state', (state: PortForwardRuntimeState) => {
    broadcast(IPC_EVENTS.portForwardState, localizePortForwardState(state))
  })
  sshPool.on('state', (sessionId: string, state, message?: string, negotiated?: NegotiatedInfo) => {
    broadcast(IPC_EVENTS.sshState, { sessionId, state, message: message ? tr(message) : message, negotiated })
  })
  sshPool.on('hostkey', (request: HostkeyRequest) => {
    broadcast(IPC_EVENTS.hostkeyRequest, request)
  })
  terminalManager.on('data', (event: TerminalDataEvent) => {
    broadcast(IPC_EVENTS.terminalData, event)
  })
  terminalManager.on('exit', (event: TerminalExitEvent) => {
    broadcast(IPC_EVENTS.terminalExit, event.reason ? { ...event, reason: tr(event.reason) } : event)
  })
  terminalManager.on('cwd', (event: TerminalCwdEvent) => {
    broadcast(IPC_EVENTS.terminalCwd, event)
  })
  terminalLogManager.on('state', (state: TerminalLogState) => {
    broadcast(IPC_EVENTS.terminalLogState, localizeLogState(state))
  })
  agentRunner.on('event', (event: AiRunEvent) => {
    broadcast(IPC_EVENTS.aiRunEvent, event)
  })
  sftpManager.on('transfer', (item: TransferItem) => {
    broadcast(IPC_EVENTS.sftpTransfer, item.error ? { ...item, error: tr(item.error) } : item)
  })
  sftpManager.on('conflict', (event: SftpConflictEvent) => {
    broadcast(IPC_EVENTS.sftpConflict, event)
  })
  settingsEvents.on('changed', (settings: unknown) => {
    broadcast(IPC_EVENTS.settingsChanged, settings)
  })
  mcpController.on('status', (status: McpServerStatus) => {
    broadcast(IPC_EVENTS.mcpStatus, status)
  })

  const installCoordinator = new UpdateInstallCoordinator({
    getGuard: () => getInstallGuard(),
    getInstallCandidateVersion: () => updater.getInstallCandidateVersion(),
    install: () => updater.installUpdate(),
    confirmationTtlMs: installConfirmTtlMs
  })
  const compareManager = new SftpCompareManager({
    pool: sshPool,
    connection: sftpConnection,
    getSessionInfo: (sessionId) => {
      const session = getSession(sessionId)
      if (!session) return null
      return {
        id: session.id,
        name: session.name,
        host: session.host,
        port: session.port,
        username: session.username,
        type: session.type,
        targetFingerprint: bookmarkTargetFingerprint(session)
      }
    }
  })
  app.once('before-quit', () => compareManager.cancelAll())
  const ownerOf = (event: IpcMainInvokeEvent): number => event.sender.id
  const eventHandlers: Record<string, EventHandler> = {
    [IPC.updateInstall]: (payload, event) => {
      const dirty =
        typeof payload === 'object' &&
        payload !== null &&
        'dirtyRemoteEditor' in payload &&
        payload.dirtyRemoteEditor === true
      return installCoordinator.request({ dirtyRemoteEditor: dirty }, ownerOf(event))
    },
    [IPC.updateInstallConfirm]: (payload, event) =>
      installCoordinator.confirm(payload, ownerOf(event)),
    [IPC.updateInstallCancel]: (payload, event) =>
      installCoordinator.cancel(payload, ownerOf(event)),
    [IPC.sftpCompareDirectories]: (payload, event) =>
      compareManager.start(payload, ownerOf(event)),
    [IPC.sftpCancelCompare]: (payload, event) =>
      compareManager.cancel(payload, ownerOf(event))
  }
  const handlers: Record<string, Handler> = {
    [IPC.sessionList]: () => listSessions(),
    [IPC.sessionSave]: (payload) => saveSession(validateSessionInput(payload)),
    [IPC.sessionMove]: (payload) => moveSession(payload),
    [IPC.sessionSetFavorite]: (payload) => {
      const { id, isFavorite } = parseFavoritePayload(payload)
      return setSessionFavorite(id, isFavorite)
    },
    [IPC.sessionGroupList]: () => listSessionGroups(),
    [IPC.sessionGroupSave]: (payload) => saveSessionGroup(payload),
    [IPC.sessionGroupDelete]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的分组 ID')
      return deleteSessionGroup(payload.trim())
    },
    [IPC.sessionGroupMove]: (payload) => moveSessionGroup(payload),
    [IPC.sessionDelete]: async (payload) => {
      if (typeof payload === 'string' && payload) {
        agentRunner.cancelAllForSession(payload)
        contextAttachmentStore.discardSession(payload)
        await portForwardManager.stopSession(payload)
        sshPool.disconnect(payload)
      }
      deleteSession(payload)
      mcpController.notifyChanged()
      return true
    },
    [IPC.sessionExportJson]: async (payload) => {
      const { selectedIds, includeNotes } = parseExportPayload(payload)
      const { payload: exportPayload, warnings } = buildSessionExportPayload({
        sessions: listSessions(),
        portForwards: listPortForwards(),
        groups: listSessionGroups(),
        selectedIds,
        includeNotes,
        appVersion: app.getVersion()
      })
      const json = JSON.stringify(exportPayload, null, 2)
      if (Buffer.byteLength(json, 'utf8') > MAX_IMPORT_JSON_BYTES) throw new Error('导出文件超过 5 MB，请分批导出')
      const defaultName = `remote-terminal-sessions-${new Date().toISOString().slice(0, 10)}.json`
      const result = await showSaveDialogSafe({
        title: tr('导出会话'),
        defaultPath: defaultName,
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) {
        return { saved: false, count: 0, warnings }
      }
      await fs.writeFile(result.filePath, json, 'utf8')
      return {
        saved: true,
        filePath: result.filePath,
        count: exportPayload.sessions.length,
        warnings: warnings.map(tr)
      }
    },
    [IPC.sessionImportPreview]: async (payload) => {
      const { source, useDefaultSshConfig } = parseImportPreviewPayload(payload)
      const existingSessions = listSessions()
      const groups = listSessionGroups()
      if (source === 'json') {
        const result = await showOpenDialogSafe({
          title: tr('选择会话 JSON 文件'),
          properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json'] }]
        })
        if (result.canceled || result.filePaths.length === 0) return null
        const filePath = result.filePaths[0]
        const text = await readFileWithLimit(
          filePath,
          MAX_IMPORT_JSON_BYTES,
          '导入文件过大（上限 5 MB）'
        )
        return localizePreview(parseSessionImportJson(text, { filePath, existingSessions, groups }))
      }
      let filePath: string
      if (useDefaultSshConfig) {
        filePath = path.join(os.homedir(), '.ssh', 'config')
        let text: string
        try {
          text = await readFileWithLimit(
            filePath,
            MAX_SSH_CONFIG_BYTES,
            'SSH 配置文件过大（上限 1 MB）'
          )
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error('未找到 ~/.ssh/config')
          }
          throw err
        }
        return localizePreview(parseSshConfigText(text, { filePath, existingSessions, groups }))
      }
      const result = await showOpenDialogSafe({
        title: tr('选择 SSH Config 文件'),
        properties: ['openFile'],
        filters: [
          { name: 'SSH Config', extensions: ['config', 'conf', 'txt'] },
          { name: tr('所有文件'), extensions: ['*'] }
        ]
      })
      if (result.canceled || result.filePaths.length === 0) return null
      filePath = result.filePaths[0]
      const text = await readFileWithLimit(
        filePath,
        MAX_SSH_CONFIG_BYTES,
        'SSH 配置文件过大（上限 1 MB）'
      )
      return localizePreview(parseSshConfigText(text, { filePath, existingSessions, groups }))
    },
    [IPC.sessionImportCommit]: async (payload) => {
      const input = parseImportCommitInput(payload)
      const deps: SessionTransferDeps = {
        listSessions: () => listSessions(),
        saveSession: (sessionInput) => saveSession(validateSessionInput(sessionInput)),
        savePortForward: (forwardInput) => savePortForward(forwardInput),
        listSessionGroups: () => listSessionGroups(),
        saveSessionGroup,
        pruneEmptyImportedGroups,
        hasMcpGrant: (sessionId) => sessionHasMcpGrant(sessionId),
        arrangeSessionOrder: (entries) => assignImportedSessionOrder(entries)
      }
      const result = await commitSessionImport(input, deps)
      result.warnings = result.warnings.map(tr)
      return result
    },
    [IPC.portForwardList]: (payload) =>
      portForwardManager.list(parseOptionalSessionId(payload)),
    [IPC.portForwardSave]: (payload) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('无效的端口转发参数')
      }
      return portForwardManager.save(payload as PortForwardInput)
    },
    [IPC.portForwardDelete]: async (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) {
        throw new Error('无效的端口转发规则 ID')
      }
      return portForwardManager.delete(payload.trim())
    },
    [IPC.portForwardStart]: async (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) {
        throw new Error('无效的端口转发规则 ID')
      }
      return localizePortForwardState(await portForwardManager.start(payload.trim()))
    },
    [IPC.portForwardStop]: async (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) {
        throw new Error('无效的端口转发规则 ID')
      }
      return localizePortForwardState(await portForwardManager.stop(payload.trim()))
    },
    [IPC.rdpLaunch]: (payload) => rdpLauncher.launch(payload),
    [IPC.securityStatus]: async () => ({ encryptionAvailable: await encryptionAvailable() }),
    [IPC.appMeta]: () => ({
      name: 'Remote Terminal',
      version: app.getVersion(),
      platform: process.platform
    }),
    [IPC.exitDialogAcknowledge]: (payload) => acknowledgeExitDialog(payload),
    [IPC.exitDialogRespond]: (payload) => respondExitDialog(payload),
    [IPC.appSetUiState]: (payload) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('无效的界面状态参数')
      }
      const o = payload as Record<string, unknown>
      if (typeof o.dirtyRemoteEditor !== 'boolean') {
        throw new Error('无效的界面状态参数')
      }
      setMainUiState({ dirtyRemoteEditor: o.dirtyRemoteEditor })
      return true
    },
    [IPC.appGetCloseImpact]: (payload) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('无效的关闭影响查询参数')
      }
      const o = payload as Record<string, unknown>
      const sessionIds = Array.isArray(o.sessionIds)
        ? o.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : []
      return {
        activeSftpTransferCount: sftpManager.activeTransferCount(sessionIds),
        activePortForwardCount: portForwardManager.activeCount(sessionIds),
        activeAiRunCount: agentRunner.activeRunCount(sessionIds),
        activeExecCount: sshPool.activeExecCount(sessionIds),
        pendingApprovalCount: agentRunner.pendingApprovalCount(sessionIds)
      }
    },
    [IPC.sshConnect]: async (payload) => {
      if (typeof payload !== 'string' || !payload) throw new Error('无效的会话 ID')
      await sshPool.connect(payload)
      return true
    },
    [IPC.sshDisconnect]: (payload) => {
      if (typeof payload !== 'string' || !payload) throw new Error('无效的会话 ID')
      sshPool.disconnect(payload)
      return true
    },
    [IPC.sshExec]: (payload) => sshPool.exec(parseExecInput(payload)),
    [IPC.sshExecCancel]: (payload) => sshPool.cancelExec(payload),
    [IPC.sshStatus]: (payload) => {
      if (typeof payload !== 'string' || !payload) throw new Error('无效的会话 ID')
      return sshPool.status(payload)
    },
    [IPC.sshNegotiated]: (payload) => {
      if (typeof payload !== 'string' || !payload) throw new Error('无效的会话 ID')
      return sshPool.negotiated(payload)
    },
    [IPC.hostkeyConfirm]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的指纹确认参数')
      const o = payload as Record<string, unknown>
      sshPool.confirmHostKey(o.requestId, o.accept)
      return true
    },
    [IPC.terminalOpen]: (payload) => terminalManager.open(parseTerminalOpenInput(payload)),
    [IPC.terminalResize]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的尺寸调整参数')
      const o = payload as Record<string, unknown>
      const terminalId = typeof o.terminalId === 'string' ? o.terminalId.trim() : ''
      if (!terminalId) throw new Error('缺少终端 ID')
      const cols = Number(o.cols)
      const rows = Number(o.rows)
      if (!Number.isInteger(cols) || cols < 2 || cols > 500) {
        throw new Error('终端列数必须在 2-500 之间')
      }
      if (!Number.isInteger(rows) || rows < 1 || rows > 200) {
        throw new Error('终端行数必须在 1-200 之间')
      }
      terminalManager.resize(terminalId, cols, rows)
      return true
    },
    [IPC.terminalClose]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的终端 ID')
      terminalManager.close(payload.trim())
      return true
    },
    [IPC.terminalReadBuffer]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的缓冲读取参数')
      const o = payload as Record<string, unknown>
      const terminalId = typeof o.terminalId === 'string' ? o.terminalId.trim() : ''
      if (!terminalId) throw new Error('缺少终端 ID')
      const maxChars = o.maxChars === undefined ? undefined : Number(o.maxChars)
      return terminalManager.readBuffer(terminalId, maxChars)
    },
    [IPC.terminalLogStart]: (payload) => {
      const terminalId = parseTerminalId(payload)
      const sessionId = terminalManager.getTerminalSessionId(terminalId)
      if (!sessionId) throw new Error('终端不存在或已关闭')
      const settings = getSettings()
      const sessionName = listSessions().find((s) => s.id === sessionId)?.name ?? sessionId
      const state = terminalLogManager.start({
        terminalId,
        sessionId,
        sessionName,
        dir: settings.terminalLogDir || undefined,
        stripAnsi: settings.terminalLogStripAnsi
      })
      return localizeLogState(state)
    },
    [IPC.terminalLogStop]: (payload) => {
      const state = terminalLogManager.stop(parseTerminalId(payload))
      return state ? localizeLogState(state) : null
    },
    [IPC.terminalLogState]: (payload) => {
      const state = terminalLogManager.getState(parseTerminalId(payload))
      return state ? localizeLogState(state) : null
    },
    [IPC.terminalLogOpenDir]: (payload) => {
      const input = requireString(payload, '无效的日志路径')
      const state = terminalLogManager.getState(input)
      const filePath = state?.filePath ?? input
      const opened = terminalLogManager.openLogDir(filePath, (target) =>
        shell.showItemInFolder(target)
      )
      if (!opened) throw new Error('日志文件不存在或未登记')
      return true
    },
    [IPC.quickCmdList]: () => listQuickCommands(),
    [IPC.quickCmdSave]: (payload) => saveQuickCommand(payload),
    [IPC.quickCmdDelete]: (payload) => deleteQuickCommand(payload as string),
    [IPC.historyList]: (payload) => listCommandHistory(parseHistoryQuery(payload)),
    [IPC.historyDelete]: (payload) => {
      if (typeof payload !== 'number') throw new Error('无效的历史记录 ID')
      return deleteCommandHistory(payload)
    },
    [IPC.historyClear]: (payload) =>
      clearCommandHistory(typeof payload === 'string' && payload.trim() ? payload.trim() : undefined),
    [IPC.sftpOpen]: () => sftpManager.snapshot(),
    [IPC.sftpClose]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的会话 ID')
      sftpConnection.closeSession(payload.trim())
      return true
    },
    [IPC.sftpListLocal]: (payload) => {
      const target = typeof payload === 'string' ? payload : undefined
      return listLocal(target)
    },
    [IPC.sftpListRemote]: (payload) => {
      const parsed = parseRemoteList(payload)
      return sftpManager.listRemote(parsed.sessionId, parsed.path, parsed.allowConnect)
    },
    [IPC.bookmarksList]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('缺少会话 ID')
      return listBookmarks(payload.trim())
    },
    [IPC.bookmarksCount]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('缺少会话 ID')
      return countBookmarks(payload.trim())
    },
    [IPC.bookmarksSave]: (payload) => {
      const input = payload as SftpBookmarkInput
      if (input?.rebind === true && !sftpConnection.hasBrowsed(input.sessionId, input.remotePath)) {
        throw new Error('请先在当前连接中成功浏览该远端目录，再重新绑定书签')
      }
      return saveBookmark(input)
    },
    [IPC.bookmarksDelete]: (payload) => {
      deleteBookmark(payload)
      return true
    },
    [IPC.bookmarksOpen]: (payload) => openSftpBookmark(payload as SftpBookmarkOpenInput, {
      connectionId: (id) => {
        if (sshPool.status(id) === 'connecting') throw new Error('会话正在连接，请稍后再打开书签')
        return sshPool.connectionId(id)
      },
      remote: (id, path, signal) => sftpManager.listRemote(id, path, false, signal),
      local: listLocal
    }),
    [IPC.sftpPickPaths]: (payload) => pickLocalPaths(parsePickInput(payload)),
    [IPC.sftpUpload]: (payload) => sftpManager.upload(parseUploadInput(payload)),
    [IPC.sftpDownload]: (payload) => sftpManager.download(parseDownloadInput(payload)),
    [IPC.sftpResolveConflict]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的冲突响应参数')
      const o = payload as Record<string, unknown>
      const requestId = typeof o.requestId === 'string' ? o.requestId.trim() : ''
      if (!requestId) throw new Error('缺少冲突请求 ID')
      const action = o.action
      if (action !== 'overwrite' && action !== 'skip' && action !== 'rename' && action !== 'cancel') {
        throw new Error('无效的冲突处理动作')
      }
      return sftpManager.resolveConflict(requestId, action as ConflictAction, o.applyAll === true)
    },
    [IPC.sftpCancelTransfer]: (payload) => sftpManager.cancelTransfer(payload),
    [IPC.sftpRetryTransfer]: (payload) => sftpManager.retryTransfer(payload),
    [IPC.sftpClearFinished]: () => sftpManager.clearFinished(),
    [IPC.sftpCreateDir]: (payload) => {
      const parsed = parseCreateDirInput(payload)
      return sftpManager.createDirectory(parsed.sessionId, parsed.dir, parsed.name)
    },
    [IPC.sftpRename]: (payload) => {
      const parsed = parseRenameInput(payload)
      return sftpManager.renameEntry(parsed.sessionId, parsed.path, parsed.newName)
    },
    [IPC.sftpDelete]: (payload) => {
      const parsed = parseDeleteInput(payload)
      return sftpManager.deleteEntries(parsed.sessionId, parsed.paths)
    },
    [IPC.sftpReadFile]: (payload) => sftpManager.readFile(parseReadFileInput(payload)),
    [IPC.sftpSaveFile]: (payload) => sftpManager.saveFile(parseSaveFileInput(payload)),
    [IPC.aiProviderList]: () => listProviders(),
    [IPC.aiProviderSave]: (payload) => saveProvider(validateProviderInput(payload)),
    [IPC.aiProviderDelete]: (payload) => {
      deleteProvider(payload)
      return true
    },
    [IPC.aiProviderTest]: async (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的连接测试参数')
      const o = payload as Record<string, unknown>
      const apiProtocol = normalizeApiProtocol(o.apiProtocol)
      const baseUrl = validateBaseUrl(o.baseUrl, apiProtocol)
      const model = typeof o.model === 'string' ? o.model.trim() : ''
      if (!model) throw new Error('模型名称不能为空')
      const stream = o.stream !== false
      const customHeaders = validateCustomHeaders(o.customHeaders)
      const { proxyMode, proxyUrl } = validateProxyConfig(o.proxyMode, o.proxyUrl)
      let apiKey = typeof o.apiKey === 'string' && o.apiKey.trim() ? o.apiKey.trim() : null
      if (!apiKey && typeof o.providerId === 'string' && o.providerId.trim()) {
        const existing = await getProviderWithKey(o.providerId.trim())
        apiKey = existing.apiKey
      }
      return testProviderConnection({
        baseUrl,
        apiKey,
        model,
        apiProtocol,
        stream,
        customHeaders,
        fetchImpl: createAiFetch(proxyMode, proxyUrl)
      })
    },
    [IPC.aiRunStart]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的 Agent 请求')
      const o = payload as Record<string, unknown>
      const sessionId = requireString(o.sessionId, '请选择目标会话')
      if (o.verificationChecks !== undefined && !Array.isArray(o.verificationChecks)) {
        throw new Error('验收项必须为数组')
      }
      const attachmentIds = o.attachmentIds === undefined ? [] : o.attachmentIds
      // Attachments are resolved only from main-process captures owned by this host;
      // renderer-supplied body text is never accepted.
      const resolvedAttachments = contextAttachmentStore.resolveForSend(
        attachmentIds,
        sessionId
      )
      const input: AiSendInput = {
        providerId: requireString(o.providerId, '请选择 AI Provider'),
        sessionId,
        conversationId:
          typeof o.conversationId === 'string' && o.conversationId.trim()
            ? o.conversationId.trim()
            : undefined,
        prompt: typeof o.prompt === 'string' ? o.prompt : '',
        analyzeOnly: o.analyzeOnly === true,
        terminalId: typeof o.terminalId === 'string' && o.terminalId.trim() ? o.terminalId.trim() : undefined,
        requireConversation: o.requireConversation === true,
        verificationChecks: Array.isArray(o.verificationChecks)
          ? (o.verificationChecks as AiSendInput['verificationChecks'])
          : undefined,
        resolvedAttachments
      }
      return startRunReleasingAttachments(contextAttachmentStore, resolvedAttachments, () =>
        agentRunner.start(input)
      )
    },
    [IPC.aiContextCapture]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的附件请求')
      return contextAttachmentStore.capture(payload as AiContextCaptureInput)
    },
    [IPC.aiContextDiscard]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的附件标识')
      return contextAttachmentStore.discard(payload.trim())
    },
    [IPC.aiContextDiscardSession]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的会话标识')
      return contextAttachmentStore.discardSession(payload.trim())
    },
    [IPC.aiRunCancel]: (payload) => agentRunner.cancel(payload),
    [IPC.aiRunList]: () => agentRunner.listRuns(),
    [IPC.aiRunGet]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('无效的运行 ID')
      return agentRunner.getRun(payload.trim())
    },
    [IPC.aiApprovalResolve]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的审批响应')
      const o = payload as Record<string, unknown>
      return agentRunner.resolveApproval({
        requestId: typeof o.requestId === 'string' ? o.requestId : '',
        decision: o.decision === 'approved' ? 'approved' : 'rejected',
        argsHash: typeof o.argsHash === 'string' ? o.argsHash : undefined,
        sensitiveConfirmed: o.sensitiveConfirmed === true
      })
    },
    [IPC.aiQuestionResolve]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的提问响应')
      const o = payload as Record<string, unknown>
      return agentRunner.resolveQuestion({
        requestId: typeof o.requestId === 'string' ? o.requestId : '',
        answer: typeof o.answer === 'string' ? o.answer : ''
      })
    },
    [IPC.aiAuditList]: (payload) => {
      const limit = payload === undefined ? 100 : Number(payload)
      return listAuditLog(Number.isFinite(limit) ? limit : 100)
    },
    [IPC.aiHistory]: (payload) => {
      const o = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const limit = Number(o.limit)
      return getHistory(o.sessionId, Number.isFinite(limit) ? limit : undefined, o.conversationId)
    },
    [IPC.aiHistoryClear]: (payload) => {
      if (typeof payload !== 'string' || !payload.trim()) throw new Error('缺少会话 ID')
      const sid = payload.trim()
      if (agentRunner.hasActiveRunForSession(sid)) {
        throw new Error('该主机有 Agent 任务正在运行，请先停止或等待完成')
      }
      return clearHistory(sid)
    },
    [IPC.aiConversations]: (payload) => listConversations(payload),
    [IPC.aiConversationPage]: (payload) => listConversationsPage(payload),
    [IPC.aiConversationSearch]: (payload) => searchConversations(payload),
    [IPC.aiMessagePage]: (payload) => getMessagePage(payload),
    [IPC.aiConversationCreate]: (payload) => {
      if (!payload || typeof payload !== 'object') throw new Error('无效的对话参数')
      const o = payload as Record<string, unknown>
      const sessionId = requireString(o.sessionId, '缺少会话 ID')
      const title = typeof o.title === 'string' ? o.title : undefined
      return createConversation(sessionId, title)
    },
    [IPC.aiConversationDelete]: (payload) => {
      let sessionId = ''
      let conversationId = ''
      if (typeof payload === 'string' && payload.trim()) {
        conversationId = payload.trim()
        sessionId = conversationOwner(conversationId) ?? ''
        if (!sessionId) return false
      } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const o = payload as Record<string, unknown>
        sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
        conversationId = typeof o.conversationId === 'string' ? o.conversationId.trim() : ''
      }
      if (!sessionId) throw new Error('缺少会话 ID')
      if (!conversationId) throw new Error('缺少对话 ID')
      if (agentRunner.hasActiveRunForSession(sessionId)) {
        throw new Error('该主机有 Agent 任务正在运行，请先停止或等待完成')
      }
      return deleteConversation(conversationId, sessionId)
    },
    [IPC.aiTaskPage]: (payload) => listTaskPage(payload),
    [IPC.aiTaskDetail]: (payload) => getTaskDetail(payload),
    [IPC.monitorStart]: (payload) => {
      const parsed = parseMonitorSubscribe(payload)
      return localizeMonitorSnapshot(monitorManager.start(parsed.sessionId, parsed.subscriberId))
    },
    [IPC.monitorStop]: (payload) => {
      const parsed = parseMonitorSubscribe(payload)
      return monitorManager.stop(parsed.sessionId, parsed.subscriberId)
    },
    [IPC.monitorRefresh]: async (payload) =>
      localizeMonitorSnapshot(await monitorManager.refresh(parseMonitorSessionId(payload))),
    [IPC.monitorGetSnapshot]: (payload) =>
      localizeMonitorSnapshot(monitorManager.getSnapshot(parseMonitorSessionId(payload))),
    [IPC.mcpGetStatus]: () => mcpController.getStatus(),
    [IPC.mcpSetConfig]: (payload) => mcpController.setConfig(payload as McpConfigInput),
    [IPC.mcpGetToken]: () => mcpController.getToken(),
    [IPC.mcpRegenerateToken]: () => mcpController.regenerateToken(),
    [IPC.mcpSetGrant]: (payload) => mcpController.setGrant(payload as McpGrantInput),
    [IPC.mcpRevokeAllGrants]: () => mcpController.revokeAllGrants(),
    [IPC.settingsGet]: () => getSettings(),
    [IPC.settingsSet]: (payload) => updateSettings(payload),
    [IPC.appearanceGetState]: () => appearanceController.getSnapshot(),
    [IPC.settingsPickLogDir]: async () => {
      const options = {
        title: tr('选择终端日志目录'),
        properties: ['openDirectory' as const, 'createDirectory' as const]
      }
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return ''
      return result.filePaths[0]
    },
    [IPC.updateGetState]: () => updater.getState(),
    [IPC.updateCheck]: () => updater.checkForUpdates(false),
    [IPC.updateDownload]: () => updater.downloadUpdate(),
    [IPC.updateGetInstallGuard]: () => getInstallGuard(),
    [IPC.updateIgnoreVersion]: (payload) => {
      if (payload !== null) {
        if (typeof payload !== 'string') throw new Error('无效的版本号')
        const version = payload.trim()
        if (!version || version.length > 64) throw new Error('无效的版本号')
        return updater.ignoreVersion(version)
      }
      return updater.ignoreVersion(null)
    },
    [IPC.updateOpenReleasePage]: async () => {
      const url = updater.resolveReleasePageUrl()
      if (!isAllowedReleaseUrl(url, RELEASE_CONFIG.owner, RELEASE_CONFIG.repo)) {
        throw new Error('无效的发布页链接')
      }
      await shell.openExternal(url)
      return true
    }
  }

  const watchRenderer = (contents: { id: number; on: Function; once: Function }): void => {
    // Pending confirmations and active compares belong to one renderer
    // document. Reload or destroy invalidates them so old work cannot leak.
    const invalidate = (): void => {
      installCoordinator.invalidateSender(contents.id)
      compareManager.invalidateSender(contents.id)
    }
    contents.on('did-start-loading', invalidate)
    contents.once('destroyed', invalidate)
  }
  for (const win of BrowserWindow.getAllWindows()) watchRenderer(win.webContents)
  app.on('web-contents-created', (_event, contents) => watchRenderer(contents))
  for (const [channel, handler] of Object.entries(eventHandlers)) {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!isTrustedSender(event)) {
        return { ok: false, error: tr('拒绝来自未知来源的 IPC 调用') }
      }
      try {
        return { ok: true, data: await handler(payload, event) }
      } catch (err) {
        if (err instanceof SftpCompareFatalError) {
          return {
            ok: false,
            error: tr(err.message),
            code: err.code,
            side: err.side,
            path: err.path
          }
        }
        const message = err instanceof Error ? err.message : '未知错误'
        return { ok: false, error: tr(message) }
      }
    })
  }
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!isTrustedSender(event)) {
        return { ok: false, error: tr('拒绝来自未知来源的 IPC 调用') }
      }
      try {
        return { ok: true, data: await handler(payload) }
      } catch (err) {
        if (err instanceof BookmarkDirectoryError) {
          const message = err.side === 'local'
            ? '本地无法打开 {path}：{reason}。两个文件栏均保留在原位置。'
            : '远端无法打开 {path}：{reason}。两个文件栏均保留在原位置。'
          return {
            ok: false,
            failedSide: err.side,
            error: trFormat(message, { path: err.path, reason: tr(err.message) })
          }
        }
        const message = err instanceof Error ? err.message : '未知错误'
        return { ok: false, error: tr(message) }
      }
    })
  }

  ipcMain.on(IPC_SEND.terminalWrite, (event, payload: unknown) => {
    if (!isTrustedSender(event) || !payload || typeof payload !== 'object') return
    const o = payload as Record<string, unknown>
    if (typeof o.terminalId !== 'string' || typeof o.data !== 'string') return
    if (!o.terminalId || o.data.length === 0 || o.data.length > 4 * 1024 * 1024) return
    terminalManager.write(o.terminalId, o.data)
  })

  ipcMain.on(IPC_SEND.terminalAck, (event, payload: unknown) => {
    if (!isTrustedSender(event) || !payload || typeof payload !== 'object') return
    const o = payload as Record<string, unknown>
    if (typeof o.terminalId !== 'string' || typeof o.bytes !== 'number') return
    if (!o.terminalId || !Number.isFinite(o.bytes) || o.bytes <= 0) return
    terminalManager.ack(o.terminalId, o.bytes)
  })
}

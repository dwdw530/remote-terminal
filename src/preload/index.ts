import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC, IPC_EVENTS, IPC_SEND } from '@shared/ipc'
import { normalizeAppearanceSnapshot } from '@shared/appearance'
import type {
  AiApprovalInput,
  AiAuditEntry,
  AiContextAttachment,
  AiContextCaptureInput,
  AiConversationPage,
  AiConversationPageInput,
  AiConversationSearchInput,
  AiConversationSearchPage,
  AiConversationSummary,
  AiHistorySnapshot,
  AiMessagePage,
  AiMessagePageInput,
  AppSettings,
  AppSettingsPatch,
  AppearanceStateSnapshot,
  AiProviderInput,
  AiProviderRecord,
  AiQuestionInput,
  AiRunEvent,
  AiRunSnapshot,
  AiSendInput,
  AiTaskDetailInput,
  AiTaskPage,
  AiTaskPageInput,
  AiTaskRecordDetail,
  AiTestProviderInput,
  CommandHistoryEntry,
  CommandHistoryQuery,
  ConnectionState,
  ExecInput,
  ExecResult,
  CloseImpactGuard,
  CloseImpactInput,
  ExitDialogRequest,
  ExitDialogResponse,
  HostkeyRequest,
  McpConfigInput,
  McpGrantInput,
  McpServerStatus,
  McpTokenInfo,
  MonitorSnapshot,
  MonitorSubscribeInput,
  NegotiatedInfo,
  PortForwardInput,
  PortForwardListResult,
  PortForwardRecord,
  PortForwardRuntimeState,
  QuickCommandInput,
  QuickCommandRecord,
  SessionExportResult,
  SessionGroupInput,
  SessionGroupMoveInput,
  SessionGroupRecord,
  SessionDeleteGroupResult,
  SessionImportCommitInput,
  SessionImportPreview,
  SessionImportResult,
  SessionInput,
  SessionMoveInput,
  SessionRecord,
  SftpBookmark,
  SftpBookmarkInput,
  SftpBookmarkOpenInput,
  SftpBookmarkOpenResult,
  RdpLaunchInput,
  RdpLaunchResult,
  SftpCompareErrorCode,
  SftpCompareInput,
  SftpCompareResult,
  SftpConflictEvent,
  SftpCreateDirInput,
  SftpDeleteInput,
  SftpDownloadInput,
  SftpListing,
  SftpPickPathsInput,
  SftpReadFileInput,
  SftpReadFileResult,
  SftpRenameInput,
  SftpResolveConflictInput,
  SftpSaveFileInput,
  SftpSaveFileResult,
  SftpStateSnapshot,
  SftpUploadInput,
  SshStateEvent,
  TerminalAckInput,
  TerminalCwdEvent,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalLogState,
  TerminalOpenInput,
  TerminalOpenResult,
  TerminalResizeInput,
  TerminalWriteInput,
  TransferItem,
  UiStateInput,
  UpdateInstallGuard,
  UpdateInstallInput,
  UpdateInstallConfirmInput,
  UpdateInstallCancelInput,
  UpdateInstallDecision,
  UpdateStateSnapshot
} from '@shared/types'

type Result<T> = { ok: true; data: T } | { ok: false; error: string }
type CompareResult<T> =
  | { ok: true; data: T }
  | {
      ok: false
      error: string
      code?: SftpCompareErrorCode
      side?: 'local' | 'remote'
      path?: string
    }

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: unknown, payload: T): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

/** Reads the small startup snapshot passed via webPreferences.additionalArguments. */
function readBootstrapAppearance(): AppearanceStateSnapshot {
  const prefix = '--appearance-bootstrap='
  const arg = process.argv.find((value) => value.startsWith(prefix))
  if (!arg) {
    return normalizeAppearanceSnapshot(null)
  }
  try {
    return normalizeAppearanceSnapshot(JSON.parse(arg.slice(prefix.length)))
  } catch {
    return normalizeAppearanceSnapshot(null)
  }
}

const api = {
  session: {
    list: (): Promise<Result<SessionRecord[]>> => ipcRenderer.invoke(IPC.sessionList),
    save: (input: SessionInput): Promise<Result<SessionRecord>> =>
      ipcRenderer.invoke(IPC.sessionSave, input),
    delete: (id: string): Promise<Result<boolean>> => ipcRenderer.invoke(IPC.sessionDelete, id),
    move: (input: SessionMoveInput): Promise<Result<SessionRecord>> =>
      ipcRenderer.invoke(IPC.sessionMove, input),
    setFavorite: (id: string, isFavorite: boolean): Promise<Result<{ id: string; isFavorite: boolean }>> =>
      ipcRenderer.invoke(IPC.sessionSetFavorite, { id, isFavorite }),
    exportJson: (
      input?: string[] | { ids?: string[]; includeNotes?: boolean }
    ): Promise<Result<SessionExportResult>> =>
      ipcRenderer.invoke(IPC.sessionExportJson, input),
    importPreview: (input: {
      source: 'json' | 'ssh-config'
      useDefaultSshConfig?: boolean
    }): Promise<Result<SessionImportPreview | null>> =>
      ipcRenderer.invoke(IPC.sessionImportPreview, input),
    importCommit: (input: SessionImportCommitInput): Promise<Result<SessionImportResult>> =>
      ipcRenderer.invoke(IPC.sessionImportCommit, input),
    groups: {
      list: (): Promise<Result<SessionGroupRecord[]>> =>
        ipcRenderer.invoke(IPC.sessionGroupList),
      save: (input: SessionGroupInput): Promise<Result<SessionGroupRecord>> =>
        ipcRenderer.invoke(IPC.sessionGroupSave, input),
      delete: (id: string): Promise<Result<SessionDeleteGroupResult>> =>
        ipcRenderer.invoke(IPC.sessionGroupDelete, id),
      move: (input: SessionGroupMoveInput): Promise<Result<SessionGroupRecord[]>> =>
        ipcRenderer.invoke(IPC.sessionGroupMove, input)
    }
  },
  rdp: {
    launch: (input: RdpLaunchInput): Promise<Result<RdpLaunchResult>> =>
      ipcRenderer.invoke(IPC.rdpLaunch, input)
  },
  security: {
    status: (): Promise<Result<{ encryptionAvailable: boolean }>> =>
      ipcRenderer.invoke(IPC.securityStatus)
  },
  app: {
    meta: (): Promise<Result<{ name: string; version: string; platform: string }>> =>
      ipcRenderer.invoke(IPC.appMeta),
    setUiState: (input: UiStateInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.appSetUiState, input),
    getCloseImpact: (input: CloseImpactInput): Promise<Result<CloseImpactGuard>> =>
      ipcRenderer.invoke(IPC.appGetCloseImpact, input),
    onExitDialog: (listener: (request: ExitDialogRequest) => void): (() => void) =>
      subscribe<ExitDialogRequest>(IPC_EVENTS.exitDialog, async (request) => {
        // A busy renderer may receive a request after the main process gave up.
        // Only show prompts that are still live, then wait for the user's choice.
        const ack: Result<boolean> | null = await ipcRenderer
          .invoke(IPC.exitDialogAcknowledge, request.requestId)
          .catch(() => null)
        if (ack?.ok && ack.data) listener(request)
      }),
    respondExitDialog: (response: ExitDialogResponse): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.exitDialogRespond, response),
    onMenuAction: (listener: (action: string) => void): (() => void) =>
      subscribe<string>(IPC_EVENTS.menuAction, listener)
  },
  ssh: {
    connect: (sessionId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sshConnect, sessionId),
    disconnect: (sessionId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sshDisconnect, sessionId),
    exec: (input: ExecInput): Promise<Result<ExecResult>> => ipcRenderer.invoke(IPC.sshExec, input),
    cancelExec: (execId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sshExecCancel, execId),
    status: (sessionId: string): Promise<Result<ConnectionState>> =>
      ipcRenderer.invoke(IPC.sshStatus, sessionId),
    negotiated: (sessionId: string): Promise<Result<NegotiatedInfo | null>> =>
      ipcRenderer.invoke(IPC.sshNegotiated, sessionId),
    onState: (listener: (event: SshStateEvent) => void): (() => void) =>
      subscribe<SshStateEvent>(IPC_EVENTS.sshState, listener),
    onHostkey: (listener: (request: HostkeyRequest) => void): (() => void) =>
      subscribe<HostkeyRequest>(IPC_EVENTS.hostkeyRequest, listener)
  },
  terminal: {
    open: (input: TerminalOpenInput): Promise<Result<TerminalOpenResult>> =>
      ipcRenderer.invoke(IPC.terminalOpen, input),
    resize: (input: TerminalResizeInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.terminalResize, input),
    close: (terminalId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.terminalClose, terminalId),
    readBuffer: (terminalId: string, maxChars?: number): Promise<Result<string>> =>
      ipcRenderer.invoke(IPC.terminalReadBuffer, { terminalId, maxChars }),
    logStart: (terminalId: string): Promise<Result<TerminalLogState>> =>
      ipcRenderer.invoke(IPC.terminalLogStart, terminalId),
    logStop: (terminalId: string): Promise<Result<TerminalLogState | null>> =>
      ipcRenderer.invoke(IPC.terminalLogStop, terminalId),
    logState: (terminalId: string): Promise<Result<TerminalLogState | null>> =>
      ipcRenderer.invoke(IPC.terminalLogState, terminalId),
    logOpenDir: (terminalIdOrPath: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.terminalLogOpenDir, terminalIdOrPath),
    onLogState: (listener: (state: TerminalLogState) => void): (() => void) =>
      subscribe<TerminalLogState>(IPC_EVENTS.terminalLogState, listener),
    write: (input: TerminalWriteInput): void => ipcRenderer.send(IPC_SEND.terminalWrite, input),
    ack: (input: TerminalAckInput): void => ipcRenderer.send(IPC_SEND.terminalAck, input),
    onData: (listener: (event: TerminalDataEvent) => void): (() => void) =>
      subscribe<TerminalDataEvent>(IPC_EVENTS.terminalData, listener),
    onExit: (listener: (event: TerminalExitEvent) => void): (() => void) =>
      subscribe<TerminalExitEvent>(IPC_EVENTS.terminalExit, listener),
    onCwd: (listener: (event: TerminalCwdEvent) => void): (() => void) =>
      subscribe<TerminalCwdEvent>(IPC_EVENTS.terminalCwd, listener)
  },
  hostkey: {
    confirm: (requestId: string, accept: boolean): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.hostkeyConfirm, { requestId, accept })
  },
  bookmarks: {
    list: (sessionId: string): Promise<Result<SftpBookmark[]>> =>
      ipcRenderer.invoke(IPC.bookmarksList, sessionId),
    count: (sessionId: string): Promise<Result<number>> =>
      ipcRenderer.invoke(IPC.bookmarksCount, sessionId),
    save: (input: SftpBookmarkInput): Promise<Result<SftpBookmark>> =>
      ipcRenderer.invoke(IPC.bookmarksSave, input),
    delete: (id: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.bookmarksDelete, id),
    open: (input: SftpBookmarkOpenInput): Promise<
      Result<SftpBookmarkOpenResult> & { failedSide?: 'local' | 'remote' }
    > =>
      ipcRenderer.invoke(IPC.bookmarksOpen, input)
  },
  sftp: {
    openPanel: (): Promise<Result<SftpStateSnapshot>> => ipcRenderer.invoke(IPC.sftpOpen),
    closePanel: (sessionId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sftpClose, sessionId),
    listLocal: (path?: string): Promise<Result<SftpListing>> =>
      ipcRenderer.invoke(IPC.sftpListLocal, path),
    listRemote: (sessionId: string, path?: string, allowConnect = true): Promise<Result<SftpListing>> =>
      ipcRenderer.invoke(IPC.sftpListRemote, { sessionId, path, allowConnect }),
    pickPaths: (input: SftpPickPathsInput): Promise<Result<string[]>> =>
      ipcRenderer.invoke(IPC.sftpPickPaths, input),
    upload: (input: SftpUploadInput): Promise<Result<string[]>> =>
      ipcRenderer.invoke(IPC.sftpUpload, input),
    download: (input: SftpDownloadInput): Promise<Result<string[]>> =>
      ipcRenderer.invoke(IPC.sftpDownload, input),
    resolveConflict: (input: SftpResolveConflictInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sftpResolveConflict, input),
    cancelTransfer: (transferId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sftpCancelTransfer, transferId),
    retryTransfer: (transferId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sftpRetryTransfer, transferId),
    clearFinished: (): Promise<Result<boolean>> => ipcRenderer.invoke(IPC.sftpClearFinished),
    createDir: (input: SftpCreateDirInput): Promise<Result<string>> =>
      ipcRenderer.invoke(IPC.sftpCreateDir, input),
    rename: (input: SftpRenameInput): Promise<Result<string>> =>
      ipcRenderer.invoke(IPC.sftpRename, input),
    delete: (input: SftpDeleteInput): Promise<Result<number>> =>
      ipcRenderer.invoke(IPC.sftpDelete, input),
    readFile: (input: SftpReadFileInput): Promise<Result<SftpReadFileResult>> =>
      ipcRenderer.invoke(IPC.sftpReadFile, input),
    saveFile: (input: SftpSaveFileInput): Promise<Result<SftpSaveFileResult>> =>
      ipcRenderer.invoke(IPC.sftpSaveFile, input),
    compareDirectories: (input: SftpCompareInput): Promise<CompareResult<SftpCompareResult>> =>
      ipcRenderer.invoke(IPC.sftpCompareDirectories, input),
    cancelCompare: (requestId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.sftpCancelCompare, { requestId }),
    onTransfer: (listener: (item: TransferItem) => void): (() => void) =>
      subscribe<TransferItem>(IPC_EVENTS.sftpTransfer, listener),
    onConflict: (listener: (event: SftpConflictEvent) => void): (() => void) =>
      subscribe<SftpConflictEvent>(IPC_EVENTS.sftpConflict, listener),
    getPathForFile: (file: File): string => webUtils.getPathForFile(file)
  },
  ai: {
    listProviders: (): Promise<Result<AiProviderRecord[]>> => ipcRenderer.invoke(IPC.aiProviderList),
    saveProvider: (input: AiProviderInput): Promise<Result<AiProviderRecord>> =>
      ipcRenderer.invoke(IPC.aiProviderSave, input),
    deleteProvider: (id: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiProviderDelete, id),
    testProvider: (
      input: AiTestProviderInput
    ): Promise<Result<{ ok: boolean; model: string; message: string }>> =>
      ipcRenderer.invoke(IPC.aiProviderTest, input),
    startRun: (input: AiSendInput): Promise<Result<AiRunSnapshot>> =>
      ipcRenderer.invoke(IPC.aiRunStart, input),
    cancelRun: (runId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiRunCancel, runId),
    listRuns: (): Promise<Result<AiRunSnapshot[]>> => ipcRenderer.invoke(IPC.aiRunList),
    getRun: (runId: string): Promise<Result<AiRunSnapshot | null>> =>
      ipcRenderer.invoke(IPC.aiRunGet, runId),
    resolveApproval: (input: AiApprovalInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiApprovalResolve, input),
    resolveQuestion: (input: AiQuestionInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiQuestionResolve, input),
    auditList: (limit?: number): Promise<Result<AiAuditEntry[]>> =>
      ipcRenderer.invoke(IPC.aiAuditList, limit),
    history: (
      sessionId: string,
      limit?: number,
      conversationId?: string
    ): Promise<Result<AiHistorySnapshot>> =>
      ipcRenderer.invoke(IPC.aiHistory, { sessionId, limit, conversationId }),
    clearHistory: (sessionId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiHistoryClear, sessionId),
    listConversations: (sessionId: string): Promise<Result<AiConversationSummary[]>> =>
      ipcRenderer.invoke(IPC.aiConversations, sessionId),
    listConversationsPage: (
      input: AiConversationPageInput
    ): Promise<Result<AiConversationPage>> => ipcRenderer.invoke(IPC.aiConversationPage, input),
    searchConversations: (
      input: AiConversationSearchInput
    ): Promise<Result<AiConversationSearchPage>> =>
      ipcRenderer.invoke(IPC.aiConversationSearch, input),
    getMessagePage: (input: AiMessagePageInput): Promise<Result<AiMessagePage>> =>
      ipcRenderer.invoke(IPC.aiMessagePage, input),
    createConversation: (
      sessionId: string,
      title?: string
    ): Promise<Result<AiConversationSummary>> =>
      ipcRenderer.invoke(IPC.aiConversationCreate, { sessionId, title }),
    deleteConversation: (sessionId: string, conversationId: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiConversationDelete, { sessionId, conversationId }),
    listTaskPage: (input: AiTaskPageInput): Promise<Result<AiTaskPage>> =>
      ipcRenderer.invoke(IPC.aiTaskPage, input),
    getTaskDetail: (
      input: AiTaskDetailInput
    ): Promise<Result<AiTaskRecordDetail | null>> =>
      ipcRenderer.invoke(IPC.aiTaskDetail, input),
    captureContext: (input: AiContextCaptureInput): Promise<Result<AiContextAttachment>> =>
      ipcRenderer.invoke(IPC.aiContextCapture, input),
    discardContext: (id: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.aiContextDiscard, id),
    discardContextSession: (sessionId: string): Promise<Result<number>> =>
      ipcRenderer.invoke(IPC.aiContextDiscardSession, sessionId),
    onRunEvent: (listener: (event: AiRunEvent) => void): (() => void) =>
      subscribe<AiRunEvent>(IPC_EVENTS.aiRunEvent, listener)
  },
  monitor: {
    start: (input: MonitorSubscribeInput): Promise<Result<MonitorSnapshot>> =>
      ipcRenderer.invoke(IPC.monitorStart, input),
    stop: (input: MonitorSubscribeInput): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.monitorStop, input),
    refresh: (sessionId: string): Promise<Result<MonitorSnapshot>> =>
      ipcRenderer.invoke(IPC.monitorRefresh, { sessionId }),
    getSnapshot: (sessionId: string): Promise<Result<MonitorSnapshot>> =>
      ipcRenderer.invoke(IPC.monitorGetSnapshot, { sessionId }),
    onUpdate: (listener: (snapshot: MonitorSnapshot) => void): (() => void) =>
      subscribe<MonitorSnapshot>(IPC_EVENTS.monitorUpdate, listener)
  },
  portForward: {
    list: (sessionId?: string): Promise<Result<PortForwardListResult>> =>
      ipcRenderer.invoke(IPC.portForwardList, sessionId),
    save: (input: PortForwardInput): Promise<Result<PortForwardRecord>> =>
      ipcRenderer.invoke(IPC.portForwardSave, input),
    delete: (id: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.portForwardDelete, id),
    start: (id: string): Promise<Result<PortForwardRuntimeState>> =>
      ipcRenderer.invoke(IPC.portForwardStart, id),
    stop: (id: string): Promise<Result<PortForwardRuntimeState>> =>
      ipcRenderer.invoke(IPC.portForwardStop, id),
    onState: (listener: (state: PortForwardRuntimeState) => void): (() => void) =>
      subscribe<PortForwardRuntimeState>(IPC_EVENTS.portForwardState, listener)
  },
  efficiency: {
    listQuickCommands: (): Promise<Result<QuickCommandRecord[]>> =>
      ipcRenderer.invoke(IPC.quickCmdList),
    saveQuickCommand: (input: QuickCommandInput): Promise<Result<QuickCommandRecord>> =>
      ipcRenderer.invoke(IPC.quickCmdSave, input),
    deleteQuickCommand: (id: string): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.quickCmdDelete, id),
    listHistory: (query?: CommandHistoryQuery): Promise<Result<CommandHistoryEntry[]>> =>
      ipcRenderer.invoke(IPC.historyList, query),
    deleteHistory: (id: number): Promise<Result<boolean>> =>
      ipcRenderer.invoke(IPC.historyDelete, id),
    clearHistory: (sessionId?: string | null): Promise<Result<number>> =>
      ipcRenderer.invoke(IPC.historyClear, sessionId ?? null)
  },
  mcp: {
    getStatus: (): Promise<Result<McpServerStatus>> => ipcRenderer.invoke(IPC.mcpGetStatus),
    setConfig: (input: McpConfigInput): Promise<Result<McpServerStatus>> =>
      ipcRenderer.invoke(IPC.mcpSetConfig, input),
    getToken: (): Promise<Result<McpTokenInfo>> => ipcRenderer.invoke(IPC.mcpGetToken),
    regenerateToken: (): Promise<Result<McpTokenInfo>> =>
      ipcRenderer.invoke(IPC.mcpRegenerateToken),
    setGrant: (input: McpGrantInput): Promise<Result<McpServerStatus>> =>
      ipcRenderer.invoke(IPC.mcpSetGrant, input),
    revokeAllGrants: (): Promise<Result<McpServerStatus>> =>
      ipcRenderer.invoke(IPC.mcpRevokeAllGrants),
    onStatus: (listener: (status: McpServerStatus) => void): (() => void) =>
      subscribe<McpServerStatus>(IPC_EVENTS.mcpStatus, listener)
  },
  settings: {
    get: (): Promise<Result<AppSettings>> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: AppSettingsPatch): Promise<Result<AppSettings>> =>
      ipcRenderer.invoke(IPC.settingsSet, patch),
    pickLogDir: (): Promise<Result<string>> => ipcRenderer.invoke(IPC.settingsPickLogDir),
    onChanged: (listener: (settings: AppSettings) => void): (() => void) =>
      subscribe<AppSettings>(IPC_EVENTS.settingsChanged, listener)
  },
  appearance: {
    initial: readBootstrapAppearance(),
    getState: (): Promise<Result<AppearanceStateSnapshot>> =>
      ipcRenderer.invoke(IPC.appearanceGetState),
    onChanged: (listener: (snapshot: AppearanceStateSnapshot) => void): (() => void) =>
      subscribe<AppearanceStateSnapshot>(IPC_EVENTS.appearanceChanged, listener)
  },
  updateGetState: (): Promise<Result<UpdateStateSnapshot>> => ipcRenderer.invoke(IPC.updateGetState),
  updateCheck: (): Promise<Result<UpdateStateSnapshot>> => ipcRenderer.invoke(IPC.updateCheck),
  updateDownload: (): Promise<Result<UpdateStateSnapshot>> => ipcRenderer.invoke(IPC.updateDownload),
  updateGetInstallGuard: (): Promise<Result<UpdateInstallGuard>> =>
    ipcRenderer.invoke(IPC.updateGetInstallGuard),
  updateInstall: (input?: UpdateInstallInput): Promise<Result<UpdateInstallDecision>> =>
    ipcRenderer.invoke(IPC.updateInstall, input),
  updateInstallConfirm: (
    input: UpdateInstallConfirmInput
  ): Promise<Result<UpdateInstallDecision>> => ipcRenderer.invoke(IPC.updateInstallConfirm, input),
  updateInstallCancel: (input: UpdateInstallCancelInput): Promise<Result<boolean>> =>
    ipcRenderer.invoke(IPC.updateInstallCancel, input),
  updateIgnoreVersion: (version: string | null): Promise<Result<AppSettings>> =>
    ipcRenderer.invoke(IPC.updateIgnoreVersion, version),
  updateOpenReleasePage: (): Promise<Result<boolean>> =>
    ipcRenderer.invoke(IPC.updateOpenReleasePage),
  onUpdateState: (listener: (state: UpdateStateSnapshot) => void): (() => void) =>
    subscribe<UpdateStateSnapshot>(IPC_EVENTS.updateState, listener)
}

contextBridge.exposeInMainWorld('remoteApi', api)

export type RemoteApi = typeof api

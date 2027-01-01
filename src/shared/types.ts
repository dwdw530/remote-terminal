export type SessionType = 'ssh' | 'rdp'
export type SshProxyType = 'none' | 'http' | 'socks5'

export type RdpDisplayMode = 'window' | 'fullscreen'
export type RdpAudioMode = 'local' | 'remote' | 'off'
export type RdpPerformanceMode = 'auto' | 'lowBandwidth'
export type SessionColor =
  | 'slate'
  | 'red'
  | 'orange'
  | 'amber'
  | 'green'
  | 'teal'
  | 'blue'
  | 'indigo'
  | 'purple'
  | 'pink'

/** Saved RDP display, audio and local-resource preferences (M5-A). */
export interface RdpOptions {
  displayMode: RdpDisplayMode
  multiMonitor: boolean
  /** Both null for system auto-size; otherwise fixed window size. */
  width: number | null
  height: number | null
  clipboard: boolean
  /** Uppercase single drive letters, deduplicated and sorted. */
  drives: string[]
  audio: RdpAudioMode
  performance: RdpPerformanceMode
}

export interface RdpLaunchInput {
  sessionId: string
}

export type RdpLaunchResult =
  | { status: 'launched'; target: string }
  | { status: 'cancelled' }

export interface SessionRecord {
  id: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath: string | null
  hasSecret: boolean
  jumpSessionId: string | null
  proxyType: SshProxyType
  proxyHost: string
  proxyPort: number
  proxyUsername: string
  hasProxySecret: boolean
  createdAt: string
  updatedAt: string
  /** M5-B organization metadata. */
  groupId: string | null
  sortOrder: number
  isFavorite: boolean
  lastUsedAt: string | null
  note: string
  tags: string[]
  color: SessionColor | null
  /** Null for SSH; normalized RDP options for RDP (safe defaults when legacy row had none). */
  rdpOptions: RdpOptions | null
  /** True when stored RDP options JSON was corrupted and safe defaults were substituted. */
  rdpOptionsCorrupted?: boolean
}

export interface SessionInput {
  /** Present when updating an existing session; omitted when creating. */
  id?: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath?: string | null
  /** Only used when creating/updating a password-auth SSH session. Omit to keep the stored secret. */
  password?: string | null
  jumpSessionId?: string | null
  proxyType?: SshProxyType
  proxyHost?: string
  proxyPort?: number
  proxyUsername?: string
  /** Only used when creating/updating a proxy password. Omit to keep the stored ciphertext. */
  proxyPassword?: string | null
  /** Explicitly clears the stored proxy password. */
  clearProxySecret?: boolean
  /** Organization metadata. Omitted fields keep their existing value on update. */
  groupId?: string | null
  isFavorite?: boolean
  note?: string
  tags?: string[]
  color?: SessionColor | null
  rdpOptions?: RdpOptions | null
}

export interface SessionGroupRecord {
  id: string
  parentId: string | null
  name: string
  sortOrder: number
}

export interface SessionGroupInput {
  id?: string
  parentId?: string | null
  name: string
}

export interface SessionGroupMoveInput {
  id: string
  targetParentId: string | null
  beforeId?: string | null
}

export interface SessionMoveInput {
  id: string
  targetGroupId: string | null
  beforeId?: string | null
}

export interface SessionDeleteGroupResult {
  movedSessions: number
  movedGroups: number
  children: number
  sessions: number
}

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'awaiting-hostkey'

export interface NegotiatedInfo {
  kex: string
  hostKey: string
  cipherCs: string
  cipherSc: string
  macCs: string
  macSc: string
  compressCs: string
  compressSc: string
}

export interface SshStateEvent {
  sessionId: string
  state: ConnectionState
  message?: string
  negotiated?: NegotiatedInfo
}

export interface HostkeyRequest {
  requestId: string
  sessionId: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  /** Name of the jump host this connection is tunnelled through, if any. */
  viaJump?: string
}

export interface ExecInput {
  sessionId: string
  command: string
  execId?: string
  timeoutMs?: number
  maxOutputBytes?: number
}

export interface ExecResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
}

export interface TerminalOpenInput {
  sessionId: string
  cols: number
  rows: number
  term?: string
}

export interface TerminalOpenResult {
  terminalId: string
  sessionId: string
  negotiated?: NegotiatedInfo
}

export interface TerminalResizeInput {
  terminalId: string
  cols: number
  rows: number
}

export interface TerminalWriteInput {
  terminalId: string
  data: string
}

export interface TerminalAckInput {
  terminalId: string
  bytes: number
}

export interface TerminalDataEvent {
  terminalId: string
  data: string
  bytes: number
}

export interface TerminalCwdEvent {
  terminalId: string
  sessionId: string
  path: string
}

export interface TerminalExitEvent {
  terminalId: string
  sessionId: string
  code?: number | null
  signal?: string | null
  reason?: string
}

export interface SftpEntry {
  name: string
  path: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
  mtime: number | null
}

export interface SftpListing {
  path: string
  parent: string | null
  entries: SftpEntry[]
}

export type ConflictPolicy = 'ask' | 'overwrite' | 'skip' | 'rename'
export type ConflictAction = 'overwrite' | 'skip' | 'rename' | 'cancel'
export type TransferDirection = 'upload' | 'download'
export type TransferState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'

export interface SftpPickPathsInput {
  mode: 'files' | 'folder'
  multiple?: boolean
}

export interface SftpListRemoteInput {
  sessionId: string
  path?: string
  /** Only an explicit browse action may start an SSH connection. */
  allowConnect?: boolean
}

export interface SftpUploadInput {
  sessionId: string
  localPaths: string[]
  remoteDir: string
  conflictPolicy: ConflictPolicy
}

export interface SftpDownloadInput {
  sessionId: string
  remotePaths: string[]
  localDir: string
  conflictPolicy: ConflictPolicy
}

export interface TransferItem {
  id: string
  sessionId: string
  direction: TransferDirection
  kind: 'file' | 'directory'
  name: string
  localPath: string
  remotePath: string
  size: number
  transferred: number
  state: TransferState
  isDirectory?: boolean
  error?: string
  speedBps: number
  etaSeconds: number | null
  createdAt: number
  updatedAt: number
}

export interface ConflictRequest {
  requestId: string
  transferId: string
  sessionId: string
  direction: TransferDirection
  name: string
  localPath: string
  remotePath: string
  existingSize: number
  existingMtime: number | null
  incomingSize: number
}

export interface SftpResolveConflictInput {
  requestId: string
  action: ConflictAction
  applyAll?: boolean
}

export interface SftpConflictEvent {
  kind: 'open' | 'closed'
  request?: ConflictRequest
  requestId?: string
}

export interface SftpBookmark {
  id: string
  sessionId: string
  name: string
  remotePath: string
  localPath: string | null
  targetFingerprint: string
  version: number
  createdAt: string
  updatedAt: string
  /** True when the session target/type no longer matches the saved binding. */
  stale: boolean
}

export interface SftpBookmarkInput {
  /** Present when updating an existing bookmark. */
  id?: string
  sessionId: string
  name: string
  remotePath: string
  localPath?: string | null
  /** Explicitly bind a changed target/path to the current session target. */
  rebind?: boolean
}

export interface SftpBookmarkOpenInput {
  id: string
  version: number
  /** When false only the remote half is read (used by "仅打开远端" and remote-only bookmarks). */
  includeLocal: boolean
}

export interface SftpBookmarkOpenResult {
  bookmark: SftpBookmark
  sessionId: string
  remote: SftpListing
  local: SftpListing | null
}

export interface SftpStateSnapshot {
  transfers: TransferItem[]
  conflicts: ConflictRequest[]
}

/** Result of validating renderer-supplied IPC payloads. */
export type Msg = { ok: true; data?: unknown } | { ok: false; error: string }

export type RemoteTextEncoding = 'utf8' | 'gbk'
export type RemoteTextEol = 'lf' | 'crlf'

export interface SftpCreateDirInput {
  sessionId: string
  dir: string
  name: string
}

export interface SftpRenameInput {
  sessionId: string
  path: string
  newName: string
}

export interface SftpDeleteInput {
  sessionId: string
  paths: string[]
}

export interface SftpReadFileInput {
  sessionId: string
  path: string
}

export interface SftpReadFileResult {
  path: string
  content: string
  encoding: RemoteTextEncoding
  eol: RemoteTextEol
  bom: boolean
  size: number
  mtime: number
}

export interface SftpSaveFileInput {
  sessionId: string
  path: string
  content: string
  encoding: RemoteTextEncoding
  eol: RemoteTextEol
  bom: boolean
  expectedSize: number
  expectedMtime: number
  force?: boolean
}

export type SftpSaveFileResult =
  | { status: 'saved'; size: number; mtime: number }
  | { status: 'conflict'; remoteExists: boolean; remoteSize: number; remoteMtime: number }

/* ---------- SFTP read-only directory compare ---------- */

export type SftpCompareKind = 'file' | 'directory' | 'symlink' | 'special' | 'unknown'
export type SftpCompareSideStatus = 'present' | 'missing' | 'unknown'
export type SftpCompareResultKind =
  | 'name-conflict'
  | 'type-conflict'
  | 'attributes-different'
  | 'only-local'
  | 'only-remote'
  | 'attributes-same'
  | 'common-directory'
  | 'uncompared'

export type SftpCompareReasonCode =
  | 'name-case-collision'
  | 'same-side-collision'
  | 'size-different'
  | 'mtime-different'
  | 'missing-remote'
  | 'missing-local'
  | 'content-not-checked'
  | 'not-recursive'
  | 'skipped-symlink'
  | 'special-type'
  | 'unknown-type'
  | 'unknown-attributes'
  | 'unreadable'
  | 'timeout'
  | 'limit-depth'
  | 'limit-entries'
  | 'limit-bytes'
  | 'directory-unreadable'
  | 'directory-changed'
  | 'invalid-name'
  | 'invalid-encoding'
  | 'windows-reserved-name'
  | 'unrepresentable-name'
  | 'duplicate-name'
  | 'index-incomplete'

export interface SftpCompareSideEntry {
  name: string
  /** Original absolute path on this side; null when the name cannot form a safe path. */
  path: string | null
  /** Original relative path using '/' below the compared root. */
  relativePath: string
  kind: SftpCompareKind
  /** Exact byte size for ordinary files; null when unknown or not applicable. */
  size: number | null
  /** Raw modification time in seconds; null when unknown or not applicable. */
  mtimeSec: number | null
}

export interface SftpCompareSide {
  status: SftpCompareSideStatus
  entries: SftpCompareSideEntry[]
  reasonCodes: SftpCompareReasonCode[]
}

export interface SftpCompareRow {
  id: string
  result: SftpCompareResultKind
  /** Stable primary relative path for sorting and display. */
  relativePath: string
  /** Every original relative path in this row (conflict groups may contain several). */
  relativePaths: string[]
  local: SftpCompareSide
  remote: SftpCompareSide
  reasonCodes: SftpCompareReasonCode[]
}

export interface SftpCompareSummary {
  total: number
  differences: number
  uncompared: number
  same: number
  directories: number
}

export interface SftpCompareScope {
  sessionId: string
  sessionName: string
  localRoot: string
  remoteRoot: string
  userHostPort: string
  recursive: boolean
  targetFingerprint: string
}

export interface SftpCompareInput {
  requestId: string
  sessionId: string
  localRoot: string
  remoteRoot: string
  recursive: boolean
  targetFingerprint: string
}

export interface SftpCompareCancelInput {
  requestId: string
}

export interface SftpCompareResult {
  requestId: string
  scope: SftpCompareScope
  /** False when traversal stopped early because of a limit or timeout. */
  completed: boolean
  partial: boolean
  partialReasons: SftpCompareReasonCode[]
  rows: SftpCompareRow[]
  summary: SftpCompareSummary
}

export type SftpCompareErrorCode =
  | 'cancelled'
  | 'already-running'
  | 'duplicate-request'
  | 'invalid-request'
  | 'target-invalid'
  | 'root-unreadable'
  | 'root-limit'
  | 'timeout'
  | 'unknown'

export interface SftpCompareFailure {
  error: string
  code: SftpCompareErrorCode
  side?: 'local' | 'remote'
  path?: string
}

/* ---------- App settings ---------- */

export type AppLanguage = 'zh' | 'en'
export type CloseAction = 'ask' | 'exit' | 'tray'
export type TerminalFontFamily =
  | 'Cascadia Mono'
  | 'Consolas'
  | 'JetBrains Mono'
  | 'Fira Code'
  | 'Sarasa Mono SC'
  | 'Courier New'

export type ThemeMode = 'dark' | 'light' | 'system'
export type UiDensity = 'compact' | 'standard' | 'comfortable'
export type ResolvedTheme = 'dark' | 'light'
export type TerminalCursorStyle = 'bar' | 'block' | 'underline'

export interface AppearanceSettings {
  themeMode: ThemeMode
  uiDensity: UiDensity
  uiFontSize: number
  terminalFontFamily: TerminalFontFamily
  terminalFontSize: number
  terminalLineHeight: number
  terminalCursorStyle: TerminalCursorStyle
  terminalCursorBlink: boolean
  terminalScrollbackLines: number
}

/** Read-only appearance snapshot pushed by the main process (the single theme source). */
export interface AppearanceStateSnapshot {
  preferences: AppearanceSettings
  resolvedTheme: ResolvedTheme
  revision: number
}

export interface AppSettings extends AppearanceSettings {
  language: AppLanguage
  closeAction: CloseAction
  autoCheckUpdates: boolean
  autoDownloadUpdates: boolean
  ignoredUpdateVersion: string | null
  terminalLogEnabled: boolean
  terminalLogDir: string
  terminalLogStripAnsi: boolean
  aiSaveHistory: boolean
  restoreWorkspace: boolean
  mcpEnabled: boolean
  mcpPort: number
}

export type AppSettingsPatch = Partial<AppSettings>

/* ---------- Auto update ---------- */

export type UpdateMode = 'nsis' | 'portable' | 'dev'

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

export interface UpdateStateSnapshot {
  mode: UpdateMode
  phase: UpdatePhase
  currentVersion: string
  availableVersion: string | null
  /** Version whose installer is already downloaded and eligible for install. */
  downloadedVersion: string | null
  releaseNotes: string | null
  releaseUrl: string | null
  progress: UpdateProgress | null
  error: string | null
  lastCheckedAt: number | null
  /** True when the latest check was triggered silently on startup. */
  silent: boolean
}

export interface UpdateInstallGuard {
  activeSshCount: number
  activeSftpTransferCount: number
  activeAiRunCount: number
  activeExecCount: number
  activePortForwardCount: number
  pendingApprovalCount: number
  dirtyRemoteEditor: boolean
}

export interface UpdateInstallInput {
  /** Renderer-local unsaved edit state that may not have reached main yet. */
  dirtyRemoteEditor?: boolean
}

export interface UpdateInstallConfirmInput extends UpdateInstallInput {
  requestId: string
}

export interface UpdateInstallCancelInput {
  requestId: string
}

export type UpdateInstallDecision =
  | { status: 'installing'; version: string }
  | {
      status: 'confirmation-required'
      requestId: string
      version: string
      risks: ExitDialogRiskItem[]
    }
  | { status: 'stale' }

/** Tasks that keep running after closing a terminal pane/tab. */
export interface CloseImpactGuard {
  activeSftpTransferCount: number
  activePortForwardCount: number
  activeAiRunCount: number
  activeExecCount: number
  pendingApprovalCount: number
}

export interface CloseImpactInput {
  sessionIds: string[]
}

export interface UiStateInput {
  dirtyRemoteEditor: boolean
}

/** In-app exit / close-window prompt exchanged between main and renderer. */
export type ExitDialogRiskKey =
  | 'ssh'
  | 'sftp'
  | 'exec'
  | 'portForward'
  | 'ai'
  | 'pendingApproval'
  | 'dirtyEditor'

export interface ExitDialogRiskItem {
  key: ExitDialogRiskKey
  count?: number
}

export type ExitDialogRequest =
  | { requestId: string; kind: 'exit-risk'; risks: ExitDialogRiskItem[] }
  | { requestId: string; kind: 'close-action' }

export type ExitDialogAction = 'cancel' | 'handle' | 'quit' | 'tray' | 'exit'

export interface ExitDialogResponse {
  requestId: string
  action: ExitDialogAction
  remember?: boolean
}

/* ---------- Server monitoring (M3) ---------- */

export type MonitorStatus =
  | 'idle'
  | 'sampling'
  | 'ready'
  | 'stale'
  | 'disconnected'
  | 'unsupported'
  | 'error'

export interface MonitorNetInterface {
  name: string
  rxBps: number | null
  txBps: number | null
}

export interface MonitorDiskMount {
  filesystem: string
  mountPoint: string
  totalBytes: number
  usedBytes: number
  availableBytes: number
  usedPercent: number
}

export interface MonitorProcess {
  pid: number
  ppid: number
  user: string
  cpuPercent: number | null
  memPercent: number | null
  command: string
  args: string
}

export interface MonitorSample {
  sampledAt: number
  osName: string
  cpuPercent: number | null
  cpuCores: number | null
  loadAvg: [number, number, number] | null
  uptimeSeconds: number | null
  memTotalBytes: number | null
  memUsedBytes: number | null
  memAvailableBytes: number | null
  memPercent: number | null
  swapTotalBytes: number | null
  swapUsedBytes: number | null
  swapPercent: number | null
  diskReadBps: number | null
  diskWriteBps: number | null
  netRxBps: number | null
  netTxBps: number | null
  interfaces: MonitorNetInterface[]
  mounts: MonitorDiskMount[]
  processes: MonitorProcess[]
}

export interface MonitorHistoryPoint {
  sampledAt: number
  cpuPercent: number | null
  memPercent: number | null
  netRxBps: number | null
  netTxBps: number | null
  diskReadBps: number | null
  diskWriteBps: number | null
}

export interface MonitorSnapshot {
  sessionId: string
  status: MonitorStatus
  intervalMs: number
  osName: string | null
  /** True once at least two samples on the same connection established rate deltas. */
  deltaReady: boolean
  latest: MonitorSample | null
  history: MonitorHistoryPoint[]
  lastSampledAt: number | null
  staleSince: number | null
  error: string | null
}

export interface MonitorSubscribeInput {
  sessionId: string
  subscriberId: string
}

/* ---------- AI Agent (M1.5) ---------- */

export type AiApiProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
export type AiProxyMode = 'system' | 'direct' | 'custom'

export interface AiProviderRecord {
  id: string
  name: string
  apiProtocol: AiApiProtocol
  baseUrl: string
  model: string
  supportsTools: boolean
  stream: boolean
  contextLimit: number
  customHeaders: Record<string, string>
  proxyMode: AiProxyMode
  proxyUrl: string
  hasKey: boolean
  createdAt: string
  updatedAt: string
}

export interface AiProviderInput {
  id?: string
  name: string
  apiProtocol?: AiApiProtocol
  baseUrl: string
  model: string
  apiKey?: string | null
  supportsTools: boolean
  stream?: boolean
  contextLimit: number
  customHeaders?: Record<string, string>
  proxyMode?: AiProxyMode
  proxyUrl?: string
}

export interface AiConversationSummary {
  id: string
  sessionId: string
  title: string
  messageCount: number
  createdAt: string
  updatedAt: string
  /** Latest user/assistant message summary for list rows. */
  snippet?: string
  /** First non-empty user message used when the stored title is empty. */
  fallbackTitle?: string
}

export interface AiConversationPageInput {
  sessionId: string
  cursor?: string | null
  limit?: number
}

export interface AiConversationPage {
  conversations: AiConversationSummary[]
  nextCursor: string | null
  total: number
}

export interface AiConversationSearchInput {
  sessionId: string
  query: string
  cursor?: string | null
  limit?: number
}

export interface AiConversationSearchResult extends AiConversationSummary {
  titleMatched: boolean
  matchMessageIds: number[]
  matchCount: number
  /** Snippet centered on the first matching message, or the latest message for title-only hits. */
  snippet: string
}

export interface AiConversationSearchPage {
  results: AiConversationSearchResult[]
  nextCursor: string | null
  total: number
}

export interface AiMessagePageInput {
  sessionId: string
  conversationId: string
  beforeId?: number
  afterId?: number
  aroundId?: number
  limit?: number
}

export interface AiMessagePage {
  conversationId: string
  exists: boolean
  messages: AiHistoryMessage[]
  hasMoreBefore: boolean
  hasMoreAfter: boolean
}

export type AiRiskLevel = 'low' | 'medium' | 'high'

export type AiApprovalDecision = 'approved' | 'rejected' | 'auto' | 'policy' | 'cancelled'

export interface AiPlanStep {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'done' | 'blocked'
}

/** Structured, authoritative tool execution outcome (never derived from formatted output text). */
export type AiToolOutcomeKind =
  | 'success'
  | 'non_zero_exit'
  | 'timeout'
  | 'cancelled'
  | 'connection_lost'
  | 'unknown'
  | 'error'
  | 'written'

export interface AiToolCallInfo {
  toolCallId: string
  name: string
  arguments: string
  risk: AiRiskLevel
  riskReason: string
  approval: AiApprovalDecision | null
  status: 'pending' | 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'rejected' | 'cancelled'
  output?: string
  error?: string
  /** Actionable hint appended when the tool call fails. */
  suggestion?: string
  /** Structured outcome; authoritative over the formatted output text. */
  outcome?: AiToolOutcomeKind
  exitCode?: number | null
  timedOut?: boolean
  cancelled?: boolean
  truncated?: boolean
  /** True when the result could not be confirmed (for example the connection dropped mid-call). */
  resultUnknown?: boolean
  /** File writes: true once the write was confirmed at the SFTP layer. */
  wrote?: boolean
  /** Bounded, redacted structured stdout/stderr from the SSH executor (never raw). */
  stdout?: string
  stderr?: string
  /** Structured pagination info when the output was paged. */
  pagination?: { page: number; totalPages: number }
  startedAt?: number
  endedAt?: number
}

export type AiVerificationStatus = 'unverified' | 'passed' | 'failed'

export interface AiVerificationCheckInput {
  id?: string
  command: string
  cwd?: string
  /** Default 0. */
  expectedExitCode?: number
  /** Optional literal output condition (searched in structured stdout+stderr). */
  expectedOutputContains?: string
}

export interface AiVerificationCheckDefinition {
  id: string
  command: string
  cwd: string
  expectedExitCode: number
  expectedOutputContains?: string
}

export interface AiVerificationCheckResult {
  checkId: string
  command: string
  cwd: string
  expectedExitCode: number
  expectedOutputContains?: string
  /** passed = contract matched; failed = contract mismatch; unverified = could not judge. */
  status: 'passed' | 'failed' | 'unverified'
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  /** Connection generation at execution time. */
  connectionId: number | null
  /** Host bound at execution time (when available). */
  host?: string | null
  /** Change generation at execution time; stale results are not counted as passed. */
  changeGeneration: number
  executedAt: number
  reason?: string
  /** True when a later change or reconnection invalidated this result. */
  stale?: boolean
  /** True when only the exit code condition was checked. */
  exitCodeOnly: boolean
}

export interface AiTaskVerification {
  /** Whether the user confirmed explicit checks before sending. */
  configured: boolean
  status: AiVerificationStatus
  /** Confirmed check definitions (immutable for the run). */
  definitions: AiVerificationCheckDefinition[]
  checks: AiVerificationCheckResult[]
  /** Number of completed changes during the run; stale results are invalidated on change. */
  changeGeneration: number
  /** True when all current check results are fresh for the latest change and connection. */
  stale: boolean
}

export type AiAttachmentKind =
  | 'terminal_selection'
  | 'terminal_recent'
  | 'file_snippet'
  | 'monitor_snapshot'
  | 'tool_result'

export interface AiAttachmentSource {
  kind: AiAttachmentKind
  sessionId: string
  /** Host display name at capture time. */
  hostName: string
  /** Human-readable origin (terminal id, absolute file path + line range, monitor, tool call). */
  sourceLabel: string
  capturedAt: number
  /** Character count of the captured (redacted) text. */
  charCount: number
  truncated: boolean
  /** True when heuristic redaction changed the captured text. */
  redacted: boolean
  monitorStatus?: string
  page?: number
  totalPages?: number
}

/** Memory-only captured context attachment. Content stays in main memory until sent. */
export interface AiContextAttachment {
  id: string
  source: AiAttachmentSource
  /** Display preview text (bounded, redacted). Never persisted. */
  preview: string
}

export interface AiContextCaptureInput {
  /** Target session; injected by the renderer capture helper and validated in main. */
  sessionId?: string
  kind: AiAttachmentKind
  terminalId?: string
  /** Renderer selection text for terminal_selection. */
  text?: string
  /** File snippet source. */
  path?: string
  startLine?: number
  endLine?: number
  /** Monitor snapshot: force a fresh sample instead of cached data. */
  refresh?: boolean
  /** Tool result source. */
  runId?: string
  toolCallId?: string
  /** Explicit user confirmation for sensitive read paths. */
  sensitiveConfirmed?: boolean
}

/** Main-process resolved attachment payload passed to the runner (never from renderer directly). */
export interface AiResolvedAttachment {
  id: string
  kind: AiAttachmentKind
  hostName: string
  sessionId: string
  sourceLabel: string
  capturedAt: number
  truncated: boolean
  redacted: boolean
  monitorStatus?: string
  page?: number
  totalPages?: number
  text: string
}

export interface AiWritePreviewLine {
  type: 'context' | 'add' | 'remove' | 'gap'
  oldLine?: number
  newLine?: number
  text: string
  /** Number of unchanged lines collapsed into a gap marker. */
  skipped?: number
}

/**
 * Local-only write review attached to write_file approvals. The current file
 * content is read and compared in the main-process memory only; it is never
 * sent to the model, audit log or persisted history.
 */
export interface AiWritePreview {
  kind: 'create' | 'overwrite' | 'blocked'
  /** Canonical reason key when kind === 'blocked'. */
  blockedReason?: string
  host: string
  sessionName?: string
  path: string
  /** Actual encoding of the bytes that would be written. */
  encoding: RemoteTextEncoding
  /** Actual line ending of the bytes that would be written. */
  eol: RemoteTextEol
  bom: boolean
  currentEncoding?: RemoteTextEncoding
  currentEol?: RemoteTextEol
  currentBom?: boolean
  /** Final written content decoded back from the actual encoded bytes (create/blocked). */
  proposedText?: string
  lines: AiWritePreviewLine[]
  additions: number
  deletions: number
  /** False when the current file cannot be reliably compared; direct overwrite is blocked. */
  canOverwrite: boolean
  /** True when the target path is sensitive. */
  sensitive?: boolean
}

export interface AiApprovalRequest {
  requestId: string
  runId: string
  sessionId: string
  toolCallId: string
  toolName: string
  arguments: Record<string, unknown>
  argsHash: string
  risk: AiRiskLevel
  reason: string
  summary: string
  /** Pre-write diff review for write_file approvals (local display only). */
  writePreview?: AiWritePreview
  /** True when the call targets a sensitive system path and needs an explicit second confirmation. */
  sensitive?: boolean
  /** Distinguishes sensitive reads from sensitive writes in the confirmation UI. */
  sensitiveKind?: 'write' | 'read'
  /** SSH connection generation the approval is bound to. */
  connectionId?: number | null
  createdAt: number
}

export interface AiQuestionRequest {
  requestId: string
  runId: string
  sessionId: string
  question: string
  options: string[]
  createdAt: number
}

export interface AiQuestionInput {
  requestId: string
  answer: string
}

export type AiRunEvent =
  | {
      type: 'run_started'
      runId: string
      sessionId: string
      conversationId?: string
      userMessageId?: number | null
    }
  | { type: 'run_progress'; runId: string; progress: AiRunProgress }
  | { type: 'assistant_delta'; runId: string; text: string }
  | { type: 'assistant_reasoning_delta'; runId: string; text: string }
  | {
      type: 'assistant_message'
      runId: string
      text: string
      reasoning?: string
      messageId?: number | null
    }
  | { type: 'tool_call'; runId: string; call: AiToolCallInfo }
  | { type: 'tool_update'; runId: string; call: AiToolCallInfo }
  | { type: 'approval_request'; runId: string; request: AiApprovalRequest }
  | { type: 'question_request'; runId: string; request: AiQuestionRequest }
  | { type: 'question_resolved'; runId: string; requestId: string; cancelled?: boolean }
  | {
      type: 'approval_resolved'
      runId: string
      requestId: string
      decision: 'approved' | 'rejected'
      cancelled?: boolean
    }
  | { type: 'plan'; runId: string; steps: AiPlanStep[] }
  | { type: 'verification_update'; runId: string; verification: AiTaskVerification }
  | {
      type: 'run_finished'
      runId: string
      status: AiRunStatus
      error?: string
      conversationId?: string
      verification?: AiTaskVerification
      stopReason?: AiStopReason
      progress?: AiRunProgress
      recordState?: AiTaskRecordSaveState
    }
  | { type: 'run_error'; runId: string; message: string }

export type AiRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'max_steps'

export type AiRunPhase =
  | 'preparing'
  | 'waiting_model'
  | 'receiving'
  | 'tool'
  | 'awaiting_approval'
  | 'awaiting_question'
  | 'verifying'
  | 'stopping'
  | 'finished'

export type AiStopReason =
  | 'user_stop'
  | 'disconnected'
  | 'session_deleted'
  | 'time_limit'
  | 'round_limit'
  | 'app_restart'

export type AiTaskRecordSaveState = 'saved' | 'history_off' | 'not_saved' | 'incomplete'

/**
 * Progress snapshot for one run. `revision` increases monotonically and the
 * renderer ignores stale progress/terminal updates for the same run.
 */
export interface AiRunProgress {
  runId: string
  revision: number
  phase: AiRunPhase
  phaseStartedAt: number
  /** Model requests actually started (1-based) and the fixed per-run limit. */
  round: number
  roundLimit: number
  /** Remaining time budget at the time this snapshot was produced. */
  remainingMs: number
  timeLimitMs: number
  toolCount: number
  /** Older messages omitted by context compression in the current round. */
  omittedMessages: number
  checkIndex?: number
  checkCount?: number
  stopReason?: AiStopReason
  /** Timestamp of the latest phase/key-number change (expanded row). */
  lastActivityAt: number
  /** Whether the task record for this run was saved, skipped or failed. */
  recordState?: AiTaskRecordSaveState
}

export interface AiSendInput {
  providerId: string
  sessionId: string
  conversationId?: string
  prompt: string
  /** When true the agent may not execute tools; it can only analyze. */
  analyzeOnly: boolean
  /** Optional terminal whose buffer may be read by read_terminal_output. */
  terminalId?: string
  /** Explicit history continuation: fail instead of falling back when the conversation is gone. */
  requireConversation?: boolean
  /** Main-issued context attachment ids; resolved and re-validated in the main process. */
  attachmentIds?: string[]
  /** User-confirmed read-only verification checks for this run. */
  verificationChecks?: AiVerificationCheckInput[]
  /** Resolved attachments (main-process only; never accepted from IPC payloads). */
  resolvedAttachments?: AiResolvedAttachment[]
}

export interface AiTestProviderInput {
  apiProtocol?: AiApiProtocol
  baseUrl: string
  apiKey?: string | null
  model: string
  stream?: boolean
  customHeaders?: Record<string, string>
  proxyMode?: AiProxyMode
  proxyUrl?: string
  providerId?: string
}

export interface AiApprovalInput {
  requestId: string
  decision: 'approved' | 'rejected'
  /** Must match the pending request's argsHash when supplied by the renderer. */
  argsHash?: string
  /** Must be true to approve a call whose request is flagged sensitive. */
  sensitiveConfirmed?: boolean
}

export interface AiHistoryMessage {
  id: number
  role: 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string | null
  createdAt: string
}

export interface AiHistorySnapshot {
  conversationId: string | null
  messages: AiHistoryMessage[]
}

export interface AiRunSnapshot {
  runId: string
  sessionId: string
  providerId: string
  conversationId?: string
  status: AiRunStatus
  prompt: string
  error?: string
  calls: AiToolCallInfo[]
  steps: AiPlanStep[]
  pendingApproval: AiApprovalRequest | null
  pendingQuestion: AiQuestionRequest | null
  startedAt: number
  endedAt?: number
  /** Persisted user message ID for this run when history saving succeeded. */
  userMessageId?: number | null
  /** Task acceptance state, separate from protocol run status. */
  verification: AiTaskVerification
  /** Incremental run progress (phase, round, remaining budget). */
  progress?: AiRunProgress
  stopReason?: AiStopReason
  recordState?: AiTaskRecordSaveState
  /** Attachment source summaries for the current run (no attachment bodies). */
  attachments?: Array<{
    id: string
    kind: AiAttachmentKind
    hostName: string
    sourceLabel: string
    capturedAt: number
    charCount: number
    truncated: boolean
    redacted: boolean
  }>
}

export interface AiAuditEntry {
  id: number
  runId: string
  sessionId: string
  toolName: string
  command: string
  riskLevel: AiRiskLevel
  approval: string
  resultSummary: string
  createdAt: string
}

export type AiTaskVerificationFilter =
  | 'all'
  | 'passed'
  | 'failed'
  | 'unverified'
  | 'not_configured'

export type AiTaskRunStatusFilter = 'all' | AiRunStatus

/** Stored verification status column value for a task record. */
export type AiTaskRecordVerificationStatus =
  | 'passed'
  | 'failed'
  | 'unverified'
  | 'not_configured'

export interface AiTaskRecordSummary {
  runId: string
  sessionId: string
  conversationId: string
  userMessageId: number
  questionSnippet: string
  startedAt: string
  endedAt: string | null
  status: AiRunStatus
  stopReason?: AiStopReason
  verificationStatus?: AiTaskRecordVerificationStatus
  verificationPassed?: number
  verificationTotal?: number
  recordIncomplete?: boolean
}

export interface AiTaskPageInput {
  sessionId: string
  query?: string
  runStatus?: AiTaskRunStatusFilter
  verificationFilter?: AiTaskVerificationFilter
  cursor?: string | null
  limit?: number
}

export interface AiTaskPage {
  tasks: AiTaskRecordSummary[]
  nextCursor: string | null
  total: number
}

/** Frozen per-check result saved with a finished task record. */
export interface AiTaskCheckSummary {
  /** 1-based position in the user's confirmation order. */
  index: number
  checkId: string
  status: 'passed' | 'failed' | 'unverified'
  expectedExitCode: number
  exitCode: number | null
  /** True when only the exit code condition could be checked. */
  exitCodeOnly: boolean
  expectedOutputContains?: string
  outputMatched?: boolean
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
  /** True when a later change or reconnection invalidated this result. */
  stale: boolean
  reason?: string
}

export interface AiTaskVerificationSummary {
  configured: boolean
  status: 'passed' | 'failed' | 'unverified'
  passed: number
  total: number
  evaluatedAt: number
  checks: AiTaskCheckSummary[]
}

export interface AiTaskEvent {
  seq: number
  /** Offset from run start in milliseconds (bounded). */
  offsetMs: number
  kind: 'tool' | 'approval' | 'check' | 'change'
  toolName?: string
  risk?: AiRiskLevel
  /** Approval method recorded for the tool call (auto/approved/rejected/cancelled/policy). */
  approval?: string
  outcome?: AiToolOutcomeKind
  wrote?: boolean
  exitCode?: number | null
  truncated?: boolean
  resultUnknown?: boolean
  rejected?: boolean
  /** Approval decision event. */
  decision?: 'approved' | 'rejected' | 'cancelled'
  /** Check event fields. */
  checkIndex?: number
  checkId?: string
  checkStatus?: 'passed' | 'failed' | 'unverified'
  expectedExitCode?: number
  exitCodeOnly?: boolean
  outputExpected?: string
  outputMatched?: boolean
  stale?: boolean
  reason?: string
}

/** Bounded summary persisted in ai_runs.task_summary_json (max 64 KiB). */
export interface AiTaskSummaryV1 {
  version: 1
  stopReason?: AiStopReason
  rounds: number
  roundLimit: number
  durationMs?: number
  toolCount: number
  changeCount: number
  omittedMessages: number
  /** True when some persisted fields/events could not be saved completely. */
  incomplete?: boolean
  verification?: AiTaskVerificationSummary
  events: AiTaskEvent[]
  omittedEvents?: number
  /** Source attachment categories and counts only (no labels or paths). */
  sourceCounts?: Array<{ kind: AiAttachmentKind; count: number }>
}

export interface AiTaskDetailInput {
  sessionId: string
  runId: string
}

export interface AiTaskRecordDetail {
  runId: string
  sessionId: string
  conversationId: string
  userMessageId: number
  question: string
  /** False when the original user message is gone or no longer belongs to the conversation. */
  questionAvailable: boolean
  startedAt: string
  endedAt: string | null
  status: AiRunStatus
  stopReason?: AiStopReason
  verificationStatus?: AiTaskRecordVerificationStatus
  summary: AiTaskSummaryV1 | null
  /** True when the stored summary JSON could not be parsed. */
  summaryCorrupt?: boolean
  recordIncomplete?: boolean
}

/* ---------- Efficiency (M4-A) ---------- */

export interface QuickCommandRecord {
  id: string
  groupName: string
  name: string
  command: string
  autoEnter: boolean
  sortOrder: number
}

export interface QuickCommandInput {
  id?: string
  groupName?: string
  name: string
  command: string
  autoEnter?: boolean
  sortOrder?: number
}

export interface CommandHistoryEntry {
  id: number
  sessionId: string | null
  command: string
  executedAt: string
}

export interface CommandHistoryQuery {
  sessionId?: string
  query?: string
  limit?: number
}

export interface TerminalLogState {
  terminalId: string
  sessionId: string
  recording: boolean
  filePath: string | null
  bytesWritten: number
  stripAnsi: boolean
  startedAt: number | null
  error: string | null
}

/* ---------- Port forwarding & session transfer (M4-B) ---------- */

export type PortForwardType = 'local' | 'remote' | 'dynamic'
export type PortForwardStatus = 'stopped' | 'starting' | 'active' | 'error'

export interface PortForwardRecord {
  id: string
  sessionId: string
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
  createdAt: string
  updatedAt: string
}

export interface PortForwardInput {
  id?: string
  sessionId: string
  name?: string
  type: PortForwardType
  bindHost?: string
  bindPort: number
  targetHost?: string
  targetPort?: number
  autoStart?: boolean
}

export interface PortForwardRuntimeState {
  ruleId: string
  sessionId: string
  status: PortForwardStatus
  activeConnections: number
  bytesIn: number
  bytesOut: number
  error: string | null
  startedAt: number | null
}

export interface PortForwardListResult {
  rules: PortForwardRecord[]
  states: PortForwardRuntimeState[]
}

export type SessionImportConflictMode = 'skip' | 'duplicate' | 'overwrite'

export interface SessionExportPortForward {
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
}

export interface SessionExportPayload {
  schemaVersion: 1
  exportedAt: string
  appVersion: string
  sessions: Array<{
    exportKey: string
    name: string
    type: SessionType
    host: string
    port: number
    username: string
    authType: 'password' | 'key'
    keyPath: string | null
    jumpExportKey: string | null
    proxyType: SshProxyType
    proxyHost: string
    proxyPort: number
    proxyUsername: string
    portForwards: SessionExportPortForward[]
    /** Optional M5-B organization fields (exchange schemaVersion stays 1). */
    groupPath?: string[]
    groupOrder?: number[]
    isFavorite?: boolean
    note?: string
    tags?: string[]
    color?: SessionColor | null
    rdpOptions?: RdpOptions
  }>
}

export interface SessionImportCandidate {
  exportKey: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath: string | null
  jumpExportKey: string | null
  proxyType: SshProxyType
  proxyHost: string
  proxyPort: number
  proxyUsername: string
  portForwards: SessionExportPortForward[]
  /** Unique match by name and, when provided, the full group path. Preview only. */
  conflictWithSessionId: string | null
  conflictTarget?: {
    type: SessionType
    host: string
    port: number
    username: string
    groupPath: string[]
    updatedAt: string
  }
  /** True when multiple existing sessions match and must not be auto-selected. */
  conflictAmbiguous?: boolean
  /** Present when multiple existing sessions match the same name/path. */
  conflictCandidateIds?: string[]
  groupPath?: string[]
  groupOrder?: number[]
  isFavorite?: boolean
  note?: string
  tags?: string[]
  color?: SessionColor | null
  rdpOptions?: RdpOptions
  warnings: string[]
}

export interface SessionImportPreview {
  source: 'json' | 'ssh-config'
  filePath: string
  candidates: SessionImportCandidate[]
  warnings: string[]
}

export interface SessionImportCommitInput {
  candidates: SessionImportCandidate[]
  selectedKeys: string[]
  conflictMode: SessionImportConflictMode
}

export interface SessionImportResult {
  created: number
  updated: number
  skipped: number
  failed: number
  portForwardsCreated: number
  groupsCreated: number
  warnings: string[]
}

export interface SessionExportResult {
  saved: boolean
  filePath?: string
  count: number
  warnings: string[]
}

/* ---------- M4.5 AI network context & controlled read-only MCP ---------- */

export interface SessionNetworkContext {
  sessionId: string
  sessionName: string
  host: string
  port: number
  username: string
  jumpChain: string[]
  proxyType: SshProxyType
  proxyHost: string
  proxyPort: number
  portForwards: Array<{
    name: string
    type: PortForwardType
    bindHost: string
    bindPort: number
    targetHost: string
    targetPort: number
    status: PortForwardStatus
    activeConnections: number
    bytesIn: number
    bytesOut: number
  }>
}

export interface McpSessionGrant {
  sessionId: string
  enabled: boolean
  expiresAt: string | null
  updatedAt: string
}

export interface McpGrantInput {
  sessionId: string
  enabled: boolean
  /** TTL in minutes: null means permanent, a positive integer is minutes from now. */
  ttlMinutes?: number | null
}

export interface McpConfigInput {
  enabled?: boolean
  port?: number
}

export interface McpTokenInfo {
  token: string
  endpoint: string
}

export interface McpServerStatus {
  enabled: boolean
  running: boolean
  host: '127.0.0.1'
  port: number
  endpoint: string
  hasToken: boolean
  activeCalls: number
  totalCalls: number
  lastError: string | null
  grants: McpSessionGrant[]
}

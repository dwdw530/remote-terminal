import { EventEmitter } from 'events'
import { randomBytes } from 'crypto'
import type {
  AiRiskLevel,
  ExecInput,
  ExecResult,
  MonitorSnapshot,
  SessionNetworkContext,
  SessionRecord
} from '@shared/types'
import {
  assessToolRisk,
  encodeCommandForCwd,
  isSensitiveReadPath,
  isUnexpandedSftpPath,
  redactSensitive,
  resolveRemotePath
} from '../ai/risk.ts'
import { formatPortForwardList } from '../ai/networkContext.ts'
import { formatMonitorSnapshot } from '../ai/monitorFormat.ts'
import { formatAuditCommand } from '../ai/runner.ts'
import { isSessionMcpAuthorized, type McpDb } from './grants.ts'

export const MCP_MAX_CONCURRENT_CALLS = 4
export const MCP_MAX_OUTPUT_BYTES = 16 * 1024
export const MCP_MAX_FILE_BYTES = 256 * 1024
export const MCP_MAX_DIR_ENTRIES = 200
export const MCP_DEFAULT_EXEC_TIMEOUT_MS = 15_000
export const MCP_MAX_EXEC_TIMEOUT_MS = 30_000

export interface McpToolAnnotations {
  readOnlyHint: true
  destructiveHint: false
  idempotentHint: true
  openWorldHint: false
}

const READONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: McpToolAnnotations
}

function def(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>
): McpToolDefinition {
  return { name, description, inputSchema, annotations: { ...READONLY_ANNOTATIONS } }
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  def(
    'list_authorized_sessions',
    'List SSH sessions that currently have a valid MCP grant, with connection state, jump chain and active port-forward count. Never returns credentials.',
    { type: 'object', properties: {}, additionalProperties: false }
  ),
  def(
    'exec_readonly',
    'Run a low-risk read-only diagnostic shell command on an authorized, connected SSH session. High-risk, write or medium-risk commands are rejected.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' },
        command: { type: 'string', description: 'Read-only shell command' },
        cwd: { type: 'string', description: 'Optional working directory' },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds (max 30000, default 15000)'
        }
      },
      required: ['sessionId', 'command'],
      additionalProperties: false
    }
  ),
  def(
    'read_file',
    'Read a regular remote text file (up to 256 KB) via SFTP. Sensitive credential paths and unexpanded ~ paths are rejected.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' },
        path: { type: 'string', description: 'Remote POSIX path' },
        encoding: { type: 'string', enum: ['utf8', 'gbk'], description: 'Optional text encoding' }
      },
      required: ['sessionId', 'path'],
      additionalProperties: false
    }
  ),
  def(
    'list_dir',
    'List a remote directory via SFTP (up to 200 entries). Output is redacted.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' },
        path: { type: 'string', description: 'Remote POSIX directory path (default .)' }
      },
      required: ['sessionId'],
      additionalProperties: false
    }
  ),
  def(
    'read_terminal_output',
    'Read recent clean terminal output (ANSI escaped sequences stripped) for an authorized, connected session. Output is redacted.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' },
        lines: { type: 'number', description: 'Return only the most recent N lines' },
        filter: { type: 'string', description: 'Only keep lines containing this substring' }
      },
      required: ['sessionId'],
      additionalProperties: false
    }
  ),
  def(
    'get_monitor_snapshot',
    'Read a structured server monitoring snapshot (CPU, load, memory, disk, network, mounts, top processes) for an authorized, connected session.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' },
        refresh: {
          type: 'boolean',
          description: 'Force a fresh probe instead of reusing a cache up to 5 seconds old'
        }
      },
      required: ['sessionId'],
      additionalProperties: false
    }
  ),
  def(
    'list_port_forwards',
    'List configured and live local/remote/dynamic port forwarding rules and traffic state for an authorized session.',
    {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Authorized SSH session id' }
      },
      required: ['sessionId'],
      additionalProperties: false
    }
  )
]

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface McpExecPool {
  connectionId(sessionId: string): number | null
  execIfConnected(
    input: ExecInput
  ): Promise<{ connectionId: number; result: ExecResult } | null>
  cancelExec(execId: unknown): boolean
}

export interface McpSftpFile {
  content: string
  encoding: string
}

export interface McpSftpEntry {
  filename: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
}

export interface McpSftpDeps {
  readFile(
    sessionId: string,
    path: string,
    maxBytes: number,
    encoding?: 'utf8' | 'gbk'
  ): Promise<McpSftpFile>
  listDir(sessionId: string, path: string): Promise<McpSftpEntry[]>
}

export interface McpToolDeps {
  pool: McpExecPool
  getDb: () => McpDb
  listSessions: () => SessionRecord[]
  getNetworkContext: (sessionId: string) => SessionNetworkContext | null
  readTerminalOutput: (sessionId: string, maxChars: number) => string
  sftp: McpSftpDeps
  getMonitorSnapshot: (sessionId: string, refresh: boolean) => Promise<MonitorSnapshot | null>
  now?: () => number
}

interface AuditState {
  toolName: string
  sessionId: string
  args: Record<string, unknown>
  risk: AiRiskLevel
  approval: 'mcp-readonly' | 'mcp-denied'
  summary: string
}

function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const marker = '\n[输出已截断]'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, maxBytes - markerBytes)
  let decoded = new TextDecoder('utf-8').decode(Buffer.from(text, 'utf8').subarray(0, budget))
  while (decoded && Buffer.byteLength(decoded + marker, 'utf8') > maxBytes) {
    decoded = decoded.slice(0, -1)
  }
  return decoded + marker
}

function parseArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) return {}
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error('参数必须是 JSON 对象')
  }
  return rawArgs as Record<string, unknown>
}

function stringArg(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === 'string' ? (args[key] as string).trim() : ''
}

export class McpToolExecutor extends EventEmitter {
  private readonly deps: McpToolDeps
  private activeCalls = 0
  private totalCalls = 0

  constructor(deps: McpToolDeps) {
    super()
    this.deps = deps
  }

  listTools(): McpToolDefinition[] {
    return MCP_TOOL_DEFINITIONS.map((tool) => ({
      ...tool,
      inputSchema: { ...tool.inputSchema },
      annotations: { ...tool.annotations }
    }))
  }

  getStats(): { activeCalls: number; totalCalls: number } {
    return { activeCalls: this.activeCalls, totalCalls: this.totalCalls }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private emitStats(): void {
    this.emit('stats', this.getStats())
  }

  private deny(message: string): McpToolResult {
    return textResult(message, true)
  }

  private checkAccess(
    sessionId: string,
    requireConnected: boolean,
    audit: AuditState
  ): string | null {
    const auth = isSessionMcpAuthorized(sessionId, this.deps.getDb(), this.now())
    if (!auth.authorized) {
      return auth.reason === 'expired'
        ? '该会话的 MCP 授权已过期，请重新授权'
        : '该会话未获得 MCP 访问授权'
    }
    if (requireConnected && this.deps.pool.connectionId(sessionId) === null) {
      return '会话当前未连接，MCP 不会自动发起 SSH 连接'
    }
    audit.sessionId = sessionId
    return null
  }

  async callTool(name: string, rawArgs: unknown): Promise<McpToolResult> {
    this.totalCalls += 1
    this.emitStats()
    if (this.activeCalls >= MCP_MAX_CONCURRENT_CALLS) {
      let args: Record<string, unknown> = {}
      try {
        args = parseArgs(rawArgs)
      } catch {
        // Keep empty args for the audit row.
      }
      this.writeAudit({
        toolName: name || 'unknown',
        sessionId: typeof args.sessionId === 'string' ? args.sessionId.trim() : '',
        args,
        risk: 'low',
        approval: 'mcp-denied',
        summary: 'MCP 并发调用达到上限，请稍后重试'
      })
      return textResult('MCP 并发调用达到上限，请稍后重试', true)
    }

    this.activeCalls += 1
    this.emitStats()
    const audit: AuditState = {
      toolName: name || 'unknown',
      sessionId: '',
      args: {},
      risk: 'low',
      approval: 'mcp-denied',
      summary: ''
    }
    try {
      let args: Record<string, unknown>
      try {
        args = parseArgs(rawArgs)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        audit.summary = message
        return textResult(message, true)
      }
      audit.args = args
      if (typeof args.sessionId === 'string') audit.sessionId = args.sessionId.trim()
      const result = await this.dispatch(name, args, audit)
      if (result.isError) {
        audit.approval = 'mcp-denied'
        audit.summary = result.content[0]?.text ?? '调用被拒绝'
      } else {
        audit.approval = 'mcp-readonly'
        audit.summary = result.content[0]?.text ?? ''
      }
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      audit.approval = 'mcp-denied'
      audit.summary = `执行失败：${message}`
      return textResult(`MCP 工具执行失败：${message}`, true)
    } finally {
      this.writeAudit(audit)
      this.activeCalls -= 1
      this.emitStats()
    }
  }

  private async dispatch(
    name: string,
    args: Record<string, unknown>,
    audit: AuditState
  ): Promise<McpToolResult> {
    if (!MCP_TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
      audit.risk = 'high'
      audit.summary = `未知的 MCP 工具：${name}`
      return this.deny(`未知的 MCP 工具：${name}`)
    }
    switch (name) {
      case 'list_authorized_sessions':
        return this.listAuthorizedSessions(audit)
      case 'exec_readonly':
        return this.execReadonly(args, audit)
      case 'read_file':
        return this.readFile(args, audit)
      case 'list_dir':
        return this.listDir(args, audit)
      case 'read_terminal_output':
        return this.readTerminalOutput(args, audit)
      case 'get_monitor_snapshot':
        return this.getMonitorSnapshot(args, audit)
      case 'list_port_forwards':
        return this.listPortForwards(args, audit)
      default:
        audit.risk = 'high'
        return this.deny(`未知的 MCP 工具：${name}`)
    }
  }

  private listAuthorizedSessions(audit: AuditState): McpToolResult {
    audit.risk = 'low'
    const nowMs = this.now()
    const db = this.deps.getDb()
    const sessions = this.deps.listSessions()
    const rows: Array<Record<string, unknown>> = []
    for (const session of sessions) {
      if (session.type !== 'ssh') continue
      if (!isSessionMcpAuthorized(session.id, db, nowMs).authorized) continue
      const context = this.deps.getNetworkContext(session.id)
      rows.push({
        sessionId: session.id,
        name: session.name,
        host: session.host,
        port: session.port,
        username: session.username,
        connected: this.deps.pool.connectionId(session.id) !== null,
        jumpChain: context?.jumpChain?.length ? context.jumpChain : [session.name],
        activePortForwards: context
          ? context.portForwards.filter((pf) => pf.status === 'active').length
          : 0
      })
    }
    const output = truncateUtf8(
      redactSensitive(JSON.stringify({ sessions: rows }, null, 2)),
      MCP_MAX_OUTPUT_BYTES
    )
    return textResult(output)
  }

  private async execReadonly(
    args: Record<string, unknown>,
    audit: AuditState
  ): Promise<McpToolResult> {
    const sessionId = stringArg(args, 'sessionId')
    const command = stringArg(args, 'command')
    if (!sessionId) return this.deny('缺少 sessionId')
    if (!command) return this.deny('command 不能为空')
    if (command.length > 4000) return this.deny('command 过长')
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, true, audit)
    if (accessError) return this.deny(accessError)

    let effectiveCwd = '/'
    if (typeof args.cwd === 'string' && args.cwd.trim()) {
      try {
        effectiveCwd = resolveRemotePath(args.cwd.trim(), '/')
      } catch {
        audit.risk = 'high'
        return this.deny('无效的工作目录')
      }
    }
    const risk = assessToolRisk({
      name: 'exec_command',
      args: { command },
      cwd: effectiveCwd
    })
    audit.risk = risk.risk
    if (risk.risk !== 'low') {
      return this.deny(
        `MCP 只读模式拒绝执行（风险等级：${risk.risk}，原因：${risk.reason}）`
      )
    }
    const timeoutRaw = args.timeoutMs === undefined ? NaN : Number(args.timeoutMs)
    const timeoutMs = Number.isFinite(timeoutRaw)
      ? Math.max(1000, Math.min(MCP_MAX_EXEC_TIMEOUT_MS, Math.floor(timeoutRaw)))
      : MCP_DEFAULT_EXEC_TIMEOUT_MS
    const execId = `mcp:${randomBytes(6).toString('hex')}`
    const outcome = await this.deps.pool.execIfConnected({
      sessionId,
      command: encodeCommandForCwd(command, effectiveCwd),
      execId,
      timeoutMs,
      maxOutputBytes: 256 * 1024
    })
    if (!outcome) return this.deny('SSH 连接已断开，无法执行命令')
    const result = outcome.result
    const parts: string[] = []
    if (result.timedOut) parts.push('[命令超时]')
    if (result.truncated) parts.push('[输出已截断]')
    parts.push(`exitCode=${result.exitCode ?? 'null'}`)
    if (result.stdout) parts.push(`stdout:\n${result.stdout}`)
    if (result.stderr) parts.push(`stderr:\n${result.stderr}`)
    return textResult(truncateUtf8(redactSensitive(parts.join('\n')), MCP_MAX_OUTPUT_BYTES))
  }

  private async readFile(
    args: Record<string, unknown>,
    audit: AuditState
  ): Promise<McpToolResult> {
    const sessionId = stringArg(args, 'sessionId')
    const rawPath = stringArg(args, 'path')
    if (!sessionId) return this.deny('缺少 sessionId')
    if (!rawPath) return this.deny('path 不能为空')
    let encoding: 'utf8' | 'gbk' | undefined
    const encodingRaw = args.encoding
    if (encodingRaw !== undefined) {
      if (encodingRaw !== 'utf8' && encodingRaw !== 'gbk') {
        audit.risk = 'high'
        return this.deny('无效的编码')
      }
      encoding = encodingRaw
    }
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, true, audit)
    if (accessError) return this.deny(accessError)

    let resolved: string
    try {
      resolved = resolveRemotePath(rawPath, '/')
    } catch {
      audit.risk = 'high'
      return this.deny('无效的远端路径')
    }
    const risk = assessToolRisk({ name: 'read_file', args: { path: resolved }, cwd: '/' })
    audit.risk = risk.risk
    if (isUnexpandedSftpPath(resolved) || rawPath.startsWith('~')) {
      return this.deny('MCP 不支持未展开的 ~ 路径，请使用展开后的绝对路径')
    }
    if (isSensitiveReadPath(resolved) || risk.risk === 'high') {
      return this.deny(`MCP 只读模式禁止读取敏感路径：${resolved}`)
    }
    const file = await this.deps.sftp.readFile(sessionId, resolved, MCP_MAX_FILE_BYTES, encoding)
    const header = `# ${resolved} (${(file.encoding || encoding || 'utf8').toUpperCase()}, ${file.content.length} chars)`
    return textResult(
      truncateUtf8(redactSensitive(`${header}\n${file.content}`), MCP_MAX_OUTPUT_BYTES)
    )
  }

  private async listDir(args: Record<string, unknown>, audit: AuditState): Promise<McpToolResult> {
    const sessionId = stringArg(args, 'sessionId')
    if (!sessionId) return this.deny('缺少 sessionId')
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    if (rawPath.includes('\0')) {
      audit.risk = 'high'
      return this.deny('无效的目录路径')
    }
    if (rawPath.startsWith('~')) {
      return this.deny('MCP 不支持未展开的 ~ 路径，请使用展开后的绝对路径')
    }
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, true, audit)
    if (accessError) return this.deny(accessError)
    let dir = rawPath
    if (dir.startsWith('/')) {
      try {
        dir = resolveRemotePath(dir, '/')
      } catch {
        audit.risk = 'high'
        return this.deny('无效的目录路径')
      }
    }
    const entries = await this.deps.sftp.listDir(sessionId, dir)
    const limited = entries.slice(0, MCP_MAX_DIR_ENTRIES)
    const lines = limited.map((entry) => {
      const kind = entry.isDirectory ? 'DIR ' : entry.isSymlink ? 'LNK ' : 'FILE'
      return `${kind} ${String(entry.size).padStart(10)} ${entry.filename}`
    })
    let text = lines.length > 0 ? lines.join('\n') : '（空目录）'
    if (entries.length > MCP_MAX_DIR_ENTRIES) {
      text += `\n[目录项超过 ${MCP_MAX_DIR_ENTRIES} 条，已截断，共 ${entries.length} 条]`
    }
    return textResult(truncateUtf8(redactSensitive(text), MCP_MAX_OUTPUT_BYTES))
  }

  private async readTerminalOutput(
    args: Record<string, unknown>,
    audit: AuditState
  ): Promise<McpToolResult> {
    const sessionId = stringArg(args, 'sessionId')
    if (!sessionId) return this.deny('缺少 sessionId')
    let lines: number | undefined
    if (args.lines !== undefined) {
      const parsed = Number(args.lines)
      if (!Number.isFinite(parsed) || parsed < 1) return this.deny('lines 参数无效')
      lines = Math.min(1000, Math.floor(parsed))
    }
    const filter = typeof args.filter === 'string' ? args.filter : ''
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, true, audit)
    if (accessError) return this.deny(accessError)
    const raw = this.deps.readTerminalOutput(sessionId, 64 * 1024)
    if (!raw) return textResult('当前会话没有可读取的交互式终端输出')
    let text = raw
    if (lines !== undefined) {
      const allLines = text.split(/\r?\n/)
      text = allLines.slice(-lines).join('\n')
    }
    if (filter.trim()) {
      text = text
        .split(/\r?\n/)
        .filter((line) => line.includes(filter.trim()))
        .join('\n')
    }
    return textResult(truncateUtf8(redactSensitive(text || '（终端输出为空）'), MCP_MAX_OUTPUT_BYTES))
  }

  private async getMonitorSnapshot(
    args: Record<string, unknown>,
    audit: AuditState
  ): Promise<McpToolResult> {
    const sessionId = stringArg(args, 'sessionId')
    if (!sessionId) return this.deny('缺少 sessionId')
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, true, audit)
    if (accessError) return this.deny(accessError)
    const refresh = args.refresh === true
    const snapshot = await this.deps.getMonitorSnapshot(sessionId, refresh)
    if (!snapshot) return this.deny('无法获取监控快照')
    return textResult(
      truncateUtf8(redactSensitive(formatMonitorSnapshot(snapshot)), MCP_MAX_OUTPUT_BYTES)
    )
  }

  private listPortForwards(args: Record<string, unknown>, audit: AuditState): McpToolResult {
    const sessionId = stringArg(args, 'sessionId')
    if (!sessionId) return this.deny('缺少 sessionId')
    audit.risk = 'low'
    const accessError = this.checkAccess(sessionId, false, audit)
    if (accessError) return this.deny(accessError)
    const context = this.deps.getNetworkContext(sessionId)
    if (!context) return this.deny('无法获取当前会话的端口转发信息')
    return textResult(
      truncateUtf8(redactSensitive(formatPortForwardList(context, 'zh')), MCP_MAX_OUTPUT_BYTES)
    )
  }

  private writeAudit(audit: AuditState): void {
    try {
      const db = this.deps.getDb()
      const args = audit.args ?? {}
      let command: string
      if (audit.toolName === 'exec_readonly') {
        command = formatAuditCommand(
          'exec_command',
          { command: typeof args.command === 'string' ? args.command : '' },
          { cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '/' }
        )
      } else {
        command = formatAuditCommand(audit.toolName, args, { cwd: '/' })
      }
      const safeCommand = redactSensitive(command).slice(0, 2000)
      const safeSummary = redactSensitive(audit.summary || '').slice(0, 500)
      const runId = `mcp:${randomBytes(6).toString('hex')}`
      db.prepare(
        `INSERT INTO ai_audit_log
          (run_id, session_id, tool_name, command, risk_level, approval, result_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        runId,
        audit.sessionId || '',
        audit.toolName || 'unknown',
        safeCommand,
        audit.risk,
        audit.approval,
        safeSummary,
        new Date(this.now()).toISOString()
      )
    } catch {
      // Audit is best-effort and must never crash tool execution.
    }
  }
}

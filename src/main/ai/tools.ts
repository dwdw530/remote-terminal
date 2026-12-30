import type { AiPlanStep, AiToolOutcomeKind, MonitorSnapshot, SessionNetworkContext } from '@shared/types'
import { sshPool } from '../ssh/pool'
import { terminalManager } from '../ssh/shell'
import { sftpConnection } from '../sftp/connection'
import { readdirRemote, statRemoteOptional, lstatRemoteOptional, readRemoteFile, writeRemoteFile, renameReplaceRemote, unlinkRemote } from '../sftp/remote'
import { decodeTextBuffer, encodeText } from '../sftp/text'
import { encodeCommandForCwd, isUnexpandedSftpPath, redactSensitive, resolveRemotePath } from './risk'
import { formatMonitorSnapshot } from './monitorFormat'
import { formatPortForwardList } from './networkContext'
import { classifyExecResult } from './execOutcome.ts'
import type { WritePreviewBaseline } from './writePreview'
import { createHash, randomUUID } from 'crypto'

export interface ToolContext {
  sessionId: string
  terminalId?: string
  analyzeOnly: boolean
  runId: string
  signal: AbortSignal
  onPlanUpdate: (steps: AiPlanStep[]) => void
  askUser: (question: string, options: string[]) => Promise<string>
  /** Agent-maintained working directory for exec_command. */
  getCwd: () => string
  setCwd: (cwd: string) => void
  /** Connection generation the approval was bound to; tools reject any drift. */
  expectedConnectionId?: number
  /** Baseline captured at preview time; write_file re-checks it right before writing. */
  writeBaseline?: WritePreviewBaseline
  /** Last paginated tool output, keyed by page token (run-scoped). */
  pagination: Map<string, PaginatedOutput>
  /** Monitor snapshot provider injected by the main process. */
  getMonitorSnapshot?: (sessionId: string, refresh: boolean) => Promise<MonitorSnapshot | null>
  /** Read-only network topology provider injected by the main process. */
  getNetworkContext?: (sessionId: string) => SessionNetworkContext | null
  /** Optional UI language provider for tool output formatting. */
  getLanguage?: () => 'en' | 'zh'
  /** Runner-provided handler for verify_check: only user-confirmed definitions are runnable. */
  runVerificationCheck?: (checkId: string) => Promise<ToolExecutionResult>
}

export interface PaginatedOutput {
  chunk: string
  totalPages: number
  page: number
}

export interface ToolExecutionOutcome {
  kind: AiToolOutcomeKind
  exitCode?: number | null
  timedOut?: boolean
  cancelled?: boolean
  truncated?: boolean
  /** True when the result could not be confirmed (for example the connection dropped). */
  resultUnknown?: boolean
  /** write_file: true once the write was confirmed at the SFTP layer. */
  wrote?: boolean
  /** Structured command streams (bounded by exec limits); used for verification checks. */
  stdout?: string
  stderr?: string
}

export interface ToolExecutionResult {
  output: string
  error?: string
  /** Actionable hint for the user/model when the call fails. */
  suggestion?: string
  /** Optional model-assessed risk supplied by the model alongside arguments. */
  modelRisk?: 'low' | 'medium' | 'high' | null
  /** Structured, authoritative execution outcome; runner/UI must use this instead of parsing output. */
  outcome?: ToolExecutionOutcome
  /** Structured pagination info when the output was split into pages. */
  pagination?: { page: number; totalPages: number }
}

const PAGE_SIZE_CHARS = 8000

export { TOOL_DEFINITIONS, getToolDefinition } from './toolDefs'

const MAX_READ_FILE_BYTES = 256 * 1024
const MAX_WRITE_FILE_BYTES = 512 * 1024

function connectionError(ctx: ToolContext): string | null {
  const current = sshPool.connectionId(ctx.sessionId)
  if (current === null) return 'SSH 连接已断开，请先重新连接会话'
  if (ctx.expectedConnectionId !== undefined && current !== ctx.expectedConnectionId) {
    return 'SSH 连接状态已变更，已取消执行已审批操作'
  }
  return null
}

/** True when the session connection is gone or drifted from the expected generation. */
function connectionStateLost(ctx: ToolContext): boolean {
  const current = sshPool.connectionId(ctx.sessionId)
  if (current === null) return true
  if (ctx.expectedConnectionId !== undefined && current !== ctx.expectedConnectionId) return true
  return false
}

/** Error-message heuristic used only to flag unknown outcomes, never to derive exit codes. */
function looksLikeConnectionLoss(message: string): boolean {
  return /connection|连接|channel|not connected|ECONNRESET|EPIPE|closed|disconnected/i.test(
    message
  )
}

/** Returns the target of a standalone "cd" command, or null when it is not a pure cd. */
function parsePureCd(command: string): string | null {
  if (/[\r\n;&|<>`]|\$\(/.test(command)) return null
  const match = /^cd(?:\s+(.+))?$/.exec(command.trim())
  if (!match) return null
  const rawTarget = (match[1] ?? '~').trim()
  if (!rawTarget) return null
  let target: string
  if ((rawTarget.startsWith("'") && rawTarget.endsWith("'")) || (rawTarget.startsWith('"') && rawTarget.endsWith('"'))) {
    target = rawTarget.slice(1, -1)
  } else {
    if (/\s/.test(rawTarget)) return null
    target = rawTarget
  }
  return target || null
}

/** Splits a long output into pages and registers them in the run-scoped pagination map. */
function paginateOutput(
  ctx: ToolContext,
  text: string,
  label: string
): { output: string; pagination?: { page: number; totalPages: number } } {
  const totalPages = Math.max(1, Math.ceil(text.length / PAGE_SIZE_CHARS))
  if (totalPages <= 1) return { output: text }
  const outputId = randomUUID().slice(0, 8)
  const pages: string[] = []
  for (let i = 0; i < totalPages; i++) {
    pages.push(text.slice(i * PAGE_SIZE_CHARS, (i + 1) * PAGE_SIZE_CHARS))
  }
  const entry: PaginatedOutput = { chunk: pages[0], totalPages, page: 1 }
  ctx.pagination.set(outputId, entry)
  // Store remaining pages as synthetic entries keyed `${id}#${n}` for simplicity.
  for (let i = 1; i < totalPages; i++) {
    ctx.pagination.set(`${outputId}#${i + 1}`, { chunk: pages[i], totalPages, page: i + 1 })
  }
  return {
    output:
      `${pages[0]}\n[${label} 内容较长，共 ${totalPages} 页，已返回第 1 页。` +
      `可用 read_output 工具并传入 output_id="${outputId}", page=1..${totalPages} 继续读取。]`,
    pagination: { page: 1, totalPages }
  }
}

// Error-to-suggestion mapping for common failures.
function suggestForError(message: string, toolName: string): string | undefined {
  if (/会话不存在/.test(message)) {
    return '未找到目标会话，可能已被删除；请让用户确认会话后重试。'
  }
  if (/权限不足|permission denied/i.test(message)) {
    return '当前账号没有权限访问该路径；检查文件属主/权限，或改用可写的目录（如用户主目录）。'
  }
  if (/不存在|not found|no such file/i.test(message)) {
    if (toolName === 'read_file' || toolName === 'list_dir') {
      return '路径可能写错或文件尚未创建；先用 list_dir 查看父目录确认实际名称。'
    }
    return '目标路径不存在；先用 list_dir 或 exec_command ls 确认路径。'
  }
  if (/连接已断开|SSH 连接已断开|not connected|channel/i.test(message)) {
    return 'SSH 连接已断开，请让用户重新连接会话后再试；不要自动重试有副作用的操作。'
  }
  if (/超时|timed out/i.test(message)) {
    return '命令执行超过超时时间；可缩小目标范围或单独增加 timeoutMs 后重试只读命令。'
  }
  if (/超过.*KB|too large/i.test(message)) {
    return '文件过大；改用 exec_command 的 head/tail/grep 局部查看，避免整文件读取。'
  }
  if (/不是合法 JSON|JSON/i.test(message)) {
    return '工具参数不是合法 JSON；重新生成调用并确保 arguments 是完整合法的 JSON 对象。'
  }
  if (/未知工具/.test(message)) {
    return '只使用工具列表中已定义的名称，不要编造工具。'
  }
  if (toolName === 'write_file' && /已存在|exists/i.test(message)) {
    return '目标已存在；若确实要覆盖，去掉 create_only 再发起新的写入调用（仍需用户审批）。'
  }
  return undefined
}

export async function executeTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext
): Promise<ToolExecutionResult> {
  let args: Record<string, unknown>
  try {
    const parsed = JSON.parse(rawArgs || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('参数必须是 JSON 对象')
    args = parsed as Record<string, unknown>
  } catch (err) {
    const message = `工具参数不是合法 JSON：${err instanceof Error ? err.message : String(err)}`
    return { output: '', error: message, suggestion: suggestForError(message, name) }
  }

  const modelRiskRaw = typeof args.model_risk === 'string' ? args.model_risk : null
  const modelRisk =
    modelRiskRaw === 'low' || modelRiskRaw === 'medium' || modelRiskRaw === 'high' ? modelRiskRaw : null

  const fail = (message: string, outcome: ToolExecutionOutcome = { kind: 'error' }): ToolExecutionResult => ({
    output: '',
    error: message,
    suggestion: suggestForError(message, name),
    modelRisk,
    outcome
  })

  switch (name) {
    case 'exec_command': {
      const command = typeof args.command === 'string' ? args.command.trim() : ''
      if (!command) return fail('command 不能为空')
      if (command.length > 4000) return fail('command 过长')
      const preConnErr = connectionError(ctx)
      if (preConnErr) return fail(preConnErr, { kind: 'connection_lost', resultUnknown: true })
      const expectedConnId = ctx.expectedConnectionId ?? sshPool.connectionId(ctx.sessionId)
      const cwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? resolveRemotePath(args.cwd, ctx.getCwd())
          : ctx.getCwd()
      const timeoutMsRaw = Number(args.timeoutMs)
      const timeoutMs = Number.isFinite(timeoutMsRaw)
        ? Math.max(1000, Math.min(120_000, Math.floor(timeoutMsRaw)))
        : 30_000
      const execId = `ai-${ctx.runId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const execPromise = sshPool.execIfConnected({
        sessionId: ctx.sessionId,
        command: encodeCommandForCwd(command, cwd),
        execId,
        timeoutMs,
        maxOutputBytes: 256 * 1024
      })
      const onAbort = (): void => {
        sshPool.cancelExec(execId)
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const execOutcome = await execPromise
        if (!execOutcome) {
          return fail('SSH 连接已断开，结果未知', {
            kind: 'connection_lost',
            resultUnknown: true
          })
        }
        if (expectedConnId === null || execOutcome.connectionId !== expectedConnId) {
          return fail('SSH 连接状态已变更，结果未知', {
            kind: 'connection_lost',
            resultUnknown: true
          })
        }
        const result = execOutcome.result
        const classified = classifyExecResult(result)
        const structured: ToolExecutionOutcome = {
          kind: classified.kind,
          exitCode: classified.exitCode,
          timedOut: classified.timedOut,
          cancelled: classified.cancelled,
          truncated: classified.truncated,
          resultUnknown: classified.resultUnknown,
          stdout: redactSensitive(classified.stdout),
          stderr: redactSensitive(classified.stderr)
        }
        const parts: string[] = []
        if (result.timedOut) parts.push('[命令超时]')
        if (result.truncated) parts.push('[输出已截断]')
        parts.push(`exitCode=${result.exitCode ?? 'null'}`)
        if (result.stdout) parts.push(`stdout:\n${result.stdout}`)
        if (result.stderr) parts.push(`stderr:\n${result.stderr}`)
        // Only a pure standalone `cd` that succeeded updates the agent cwd.
        const cdTarget = parsePureCd(command)
        if (cdTarget !== null && result.exitCode === 0 && !result.timedOut && !result.cancelled) {
          if (cdTarget.startsWith('/')) ctx.setCwd(resolveRemotePath(cdTarget, cwd))
          else if (cdTarget === '~' || cdTarget === '$HOME') ctx.setCwd('/')
          else ctx.setCwd(resolveRemotePath(cdTarget, cwd))
        }
        const redacted = redactSensitive(parts.join('\n'))
        const paged = paginateOutput(ctx, redacted, '命令输出')
        const failureSuggestion =
          result.exitCode !== 0 && result.exitCode !== null && !result.timedOut && !result.cancelled
            ? (result.stderr ? suggestForError(result.stderr, name) ?? '命令以非零退出码结束；检查 stderr 内容并调整命令参数。' : '命令以非零退出码结束；检查是否缺少参数、路径或权限。')
            : result.timedOut
              ? '命令超时；如只是诊断，可缩小范围或适当提高 timeoutMs 后重新执行只读命令。'
              : undefined
        return {
          output: paged.output,
          pagination: paged.pagination,
          error: result.cancelled ? '命令已取消' : undefined,
          suggestion: failureSuggestion,
          modelRisk,
          outcome: structured
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const currentId = sshPool.connectionId(ctx.sessionId)
        if (currentId === null || (expectedConnId !== null && currentId !== expectedConnId)) {
          return fail(`SSH 连接中断，命令结果未知：${message}`, {
            kind: 'connection_lost',
            resultUnknown: true
          })
        }
        return fail(message, { kind: 'error' })
      } finally {
        ctx.signal.removeEventListener('abort', onAbort)
      }
    }
    case 'read_output': {
      const outputId = typeof args.output_id === 'string' ? args.output_id.trim() : ''
      if (!outputId) return fail('output_id 不能为空')
      const pageRaw = Number(args.page)
      const page = Number.isFinite(pageRaw) ? Math.max(1, Math.floor(pageRaw)) : 1
      const key = page === 1 ? outputId : `${outputId}#${page}`
      const entry = ctx.pagination.get(key)
      if (!entry) {
        return fail('output_id 不存在或已过期，请重新执行对应命令获取分页输出')
      }
      const header = `[输出第 ${entry.page} 页（共 ${entry.totalPages} 页）]`
      const footer =
        entry.page < entry.totalPages
          ? `\n[还有 ${entry.totalPages - entry.page} 页；继续读取请使用 output_id="${outputId}", page=${entry.page + 1}]`
          : '\n[已到达最后一页]'
      return {
        output: `${header}\n${entry.chunk}${footer}`,
        pagination: { page: entry.page, totalPages: entry.totalPages },
        modelRisk,
        outcome: { kind: 'success' }
      }
    }
    case 'read_terminal_output': {
      const maxCharsRaw = Number(args.max_chars)
      const maxChars = Number.isFinite(maxCharsRaw)
        ? Math.max(256, Math.min(16_384, Math.floor(maxCharsRaw)))
        : 8_000
      const filter = typeof args.filter === 'string' ? args.filter : ''
      // Only honor a preferred terminal if it belongs to the run's SSH session.
      const ids = terminalManager.listTerminalIds(ctx.sessionId)
      const terminalId = ctx.terminalId && ids.includes(ctx.terminalId) &&
        terminalManager.readBuffer(ctx.terminalId, 256)
        ? ctx.terminalId
        : ids[ids.length - 1]
      if (!terminalId) {
        return {
          output: '当前会话没有可读取的交互式终端输出',
          error: undefined,
          modelRisk,
          outcome: { kind: 'success' }
        }
      }
      let text = terminalManager.readCleanBuffer(terminalId, maxChars)
      if (filter) {
        text = text
          .split(/\r?\n/)
          .filter((line) => line.includes(filter))
          .join('\n')
      }
      return {
        output: redactSensitive(text || '（终端输出为空）'),
        modelRisk,
        outcome: { kind: 'success' }
      }
    }
    case 'list_dir': {
      const target = typeof args.path === 'string' ? args.path.trim() : ''
      if (!target) return fail('path 不能为空')
      const preConnErr = connectionError(ctx)
      if (preConnErr) {
        return fail(preConnErr, { kind: 'connection_lost', resultUnknown: true })
      }
      try {
        return await sftpConnection.withChannel(ctx.sessionId, async (sftp) => {
          const postConnErr = connectionError(ctx)
          if (postConnErr) return fail(postConnErr)
          const dir = resolveRemotePath(target, ctx.getCwd())
          if (isUnexpandedSftpPath(dir)) {
            return fail('SFTP 路径请使用绝对路径，不支持未展开的 ~')
          }
          const entries = await readdirRemote(sftp, dir)
          const lines = entries
            .filter((e) => e.filename !== '.' && e.filename !== '..')
            .map((e) => {
              const kind = e.attrs.isDirectory ? 'DIR ' : e.attrs.isSymlink ? 'LNK ' : 'FILE'
              return `${kind} ${String(e.attrs.size).padStart(10)} ${e.filename}`
            })
          const paged = paginateOutput(
            ctx,
            lines.length > 0 ? lines.join('\n') : '（空目录）',
            '目录列表'
          )
          return {
            output: paged.output,
            pagination: paged.pagination,
            modelRisk,
            outcome: { kind: 'success' }
          }
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const lost = looksLikeConnectionLoss(message)
        return fail(message, { kind: lost ? 'connection_lost' : 'error', resultUnknown: lost })
      }
    }
    case 'read_file': {
      const target = typeof args.path === 'string' ? args.path.trim() : ''
      if (!target) return fail('path 不能为空')
      const preConnErr = connectionError(ctx)
      if (preConnErr) {
        return fail(preConnErr, { kind: 'connection_lost', resultUnknown: true })
      }
      try {
        return await sftpConnection.withChannel(ctx.sessionId, async (sftp) => {
          const postConnErr = connectionError(ctx)
          if (postConnErr) return fail(postConnErr)
          const filePath = resolveRemotePath(target, ctx.getCwd())
          if (isUnexpandedSftpPath(filePath)) {
            return fail('SFTP 路径请使用绝对路径，不支持未展开的 ~')
          }
          const linkStat = await lstatRemoteOptional(sftp, filePath)
          if (linkStat?.isSymlink) {
            return fail('不支持直接读写符号链接，请使用目标真实路径')
          }
          const stat = await statRemoteOptional(sftp, filePath)
          if (!stat) return fail('文件不存在')
          if (!stat.isFile) return fail('只能读取普通文件')
          if (stat.size > MAX_READ_FILE_BYTES) {
            return fail(`文件超过 ${MAX_READ_FILE_BYTES / 1024} KB，无法读取`)
          }
          const buf = await readRemoteFile(sftp, filePath, MAX_READ_FILE_BYTES)
          const decoded = decodeTextBuffer(buf)
          const redacted = redactSensitive(decoded.content)
          const paged = paginateOutput(
            ctx,
            `# ${filePath} (${decoded.encoding.toUpperCase()}, ${decoded.eol.toUpperCase()}${decoded.bom ? ', BOM' : ''}, ${decoded.content.length} chars)\n${redacted}`,
            '文件内容'
          )
          return {
            output: paged.output,
            pagination: paged.pagination,
            modelRisk,
            outcome: { kind: 'success' }
          }
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const lost = looksLikeConnectionLoss(message)
        return fail(message, { kind: lost ? 'connection_lost' : 'error', resultUnknown: lost })
      }
    }
    case 'write_file': {
      const target = typeof args.path === 'string' ? args.path.trim() : ''
      if (!target) return fail('path 不能为空')
      if (typeof args.content !== 'string') return fail('缺少文件内容')
      const content = args.content
      if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_FILE_BYTES) {
        return fail('文件内容过大')
      }
      const encoding = args.encoding === 'gbk' ? 'gbk' : 'utf8'
      if (args.encoding !== undefined && args.encoding !== 'utf8' && args.encoding !== 'gbk') {
        return fail('无效的编码')
      }
      const createOnly = args.create_only === true
      const preConnErr = connectionError(ctx)
      if (preConnErr) {
        return fail(preConnErr, { kind: 'connection_lost', resultUnknown: true })
      }
      try {
        return await sftpConnection.withChannel(ctx.sessionId, async (sftp) => {
          const postConnErr = connectionError(ctx)
          if (postConnErr) return fail(postConnErr)
          const filePath = resolveRemotePath(target, ctx.getCwd())
          if (isUnexpandedSftpPath(filePath)) {
            return fail('SFTP 路径请使用绝对路径，不支持未展开的 ~')
          }
          const linkStat = await lstatRemoteOptional(sftp, filePath)
          if (linkStat?.isSymlink) {
            return fail('不支持直接读写符号链接，请使用目标真实路径')
          }
          const existing = await statRemoteOptional(sftp, filePath)
          if (createOnly && existing) return fail('目标文件已存在')
          if (existing && !existing.isFile) return fail('只能写入普通文件')
          // Pre-submit re-check: refuse to overwrite when the file changed after preview.
          if (ctx.writeBaseline) {
            const baseline = ctx.writeBaseline
            if (baseline.path !== filePath) return fail('远端写入目标已变化，已取消写入')
            if (baseline.exists) {
              if (!existing) return fail('远端文件在提交前已被删除，已取消写入')
              if (!existing.isFile) return fail('远端写入目标已变化，已取消写入')
              if (existing.size !== baseline.size) return fail('远端文件在提交前已变化，已取消写入')
              const currentBytes = await readRemoteFile(sftp, filePath, baseline.size + 1)
              const digest = createHash('sha256').update(currentBytes).digest('hex')
              if (currentBytes.length !== baseline.size || digest !== baseline.digest) {
                return fail('远端文件在提交前已变化，已取消写入')
              }
            } else if (existing) {
              return fail('远端文件在提交前已出现，已取消写入')
            }
          }
          // Normalize to LF so content round-trips consistently; encode GBK when asked.
          const normalized = content.replace(/\r\n/g, '\n')
          const data =
            encoding === 'gbk'
              ? encodeText(normalized, 'gbk', 'lf', false)
              : Buffer.from(normalized, 'utf8')
          const tempPath = `${filePath}.${randomUUID()}.part`
          try {
            await writeRemoteFile(sftp, tempPath, data)
            await renameReplaceRemote(sftp, tempPath, filePath)
          } catch (err) {
            try {
              await unlinkRemote(sftp, tempPath)
            } catch {
              // Temporary file may not have been created.
            }
            const message = err instanceof Error ? err.message : String(err)
            const lost = connectionStateLost(ctx) || looksLikeConnectionLoss(message)
            return fail(lost ? `写入过程中连接中断，结果未知：${message}` : message, {
              kind: lost ? 'connection_lost' : 'error',
              resultUnknown: lost
            })
          }
          const saved = await statRemoteOptional(sftp, filePath)
          return {
            output: `已写入 ${filePath}（${saved?.size ?? data.length} 字节，编码 ${encoding.toUpperCase()}）；写入成功仅表示文件已保存，不代表服务已生效`,
            modelRisk,
            outcome: { kind: 'written', wrote: true }
          }
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const lost = looksLikeConnectionLoss(message)
        return fail(lost ? `写入结果未知：${message}` : message, {
          kind: lost ? 'connection_lost' : 'error',
          resultUnknown: lost
        })
      }
    }
    case 'list_port_forwards': {
      const networkContext = ctx.getNetworkContext?.(ctx.sessionId) ?? null
      if (!networkContext) return fail('无法获取当前会话的网络上下文')
      return {
        output: formatPortForwardList(networkContext, ctx.getLanguage?.() ?? 'zh'),
        modelRisk,
        outcome: { kind: 'success' }
      }
    }
    case 'get_monitor_snapshot': {
      const preConnErr = connectionError(ctx)
      if (preConnErr) return fail(preConnErr)
      if (!ctx.getMonitorSnapshot) return fail('监控快照工具不可用')
      const refresh = args.refresh === true
      try {
        const snapshot = await ctx.getMonitorSnapshot(ctx.sessionId, refresh)
        if (!snapshot) return fail('无法获取监控快照')
        return { output: formatMonitorSnapshot(snapshot), modelRisk, outcome: { kind: 'success' } }
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    }
    case 'verify_check': {
      const checkId = typeof args.check_id === 'string' ? args.check_id.trim() : ''
      if (!checkId) return fail('check_id 不能为空')
      if (!ctx.runVerificationCheck) return fail('当前运行未配置验收检查')
      return ctx.runVerificationCheck(checkId)
    }
    case 'update_plan': {
      if (!Array.isArray(args.steps)) return fail('steps 必须是数组')
      const allowed: Record<string, true> = {
        pending: true,
        in_progress: true,
        done: true,
        blocked: true
      }
      const steps: AiPlanStep[] = []
      for (let i = 0; i < args.steps.length && i < 40; i++) {
        const raw = args.steps[i] as Record<string, unknown>
        if (!raw || typeof raw.title !== 'string' || !raw.title.trim()) continue
        const status = typeof raw.status === 'string' && allowed[raw.status] ? raw.status : 'pending'
        steps.push({
          id: `step-${i + 1}`,
          title: raw.title.trim().slice(0, 200),
          status: status as AiPlanStep['status']
        })
      }
      ctx.onPlanUpdate(steps)
      return { output: `计划已更新（${steps.length} 步）`, modelRisk, outcome: { kind: 'success' } }
    }
    case 'ask_user': {
      const question = typeof args.question === 'string' ? args.question.trim() : ''
      if (!question) return fail('question 不能为空')
      const options = Array.isArray(args.options)
        ? args.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).slice(0, 10)
        : []
      if (ctx.analyzeOnly) {
        return fail('“只分析不执行”模式下不允许向用户提问')
      }
      const answer = await ctx.askUser(question.slice(0, 1000), options)
      return { output: `用户回答：${answer}`, modelRisk, outcome: { kind: 'success' } }
    }
    default:
      return fail(`未知工具：${name}`)
  }
}

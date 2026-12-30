import { randomUUID } from 'crypto'
import type {
  AiAttachmentKind,
  AiContextAttachment,
  AiContextCaptureInput,
  AiResolvedAttachment,
  MonitorSnapshot
} from '@shared/types'
import {
  AI_ATTACHMENT_LIMITS,
  SENSITIVE_READ_CONFIRM_PREFIX,
  boundAttachmentText,
  totalAttachmentUtf8Bytes
} from '../../shared/aiAttachments.ts'
import { isSensitiveReadPath, redactSensitive } from './risk.ts'
import { normalizeRemotePath } from '../sftp/paths.ts'
import { formatMonitorSnapshot } from './monitorFormat.ts'

export interface ToolCallLookup {
  sessionId: string
  toolName: string
  output?: string
  status: string
  truncated?: boolean
  pagination?: { page: number; totalPages: number }
  startedAt?: number
  endedAt?: number
}

/** Injectable authoritative lookups used to capture and re-validate attachments. */
export interface ContextAttachmentDeps {
  getSessionInfo: (sessionId: string) => { name: string; host: string } | null
  listTerminalIds: (sessionId: string) => string[]
  readTerminalBuffer: (terminalId: string, maxChars: number) => string
  getConnectionId: (sessionId: string) => number | null
  readRemoteTextFile: (
    sessionId: string,
    absolutePath: string
  ) => Promise<{ content: string; encoding: string; size: number }>
  getCachedMonitorSnapshot: (sessionId: string) => MonitorSnapshot | null
  readMonitorSnapshot: (
    sessionId: string,
    refresh: boolean
  ) => Promise<MonitorSnapshot | null>
  getToolCall: (runId: string, toolCallId: string) => ToolCallLookup | null
  now?: () => number
}

interface StoredAttachment {
  id: string
  sessionId: string
  kind: AiAttachmentKind
  hostName: string
  sourceLabel: string
  capturedAt: number
  text: string
  truncated: boolean
  redacted: boolean
  monitorStatus?: string
  page?: number
  totalPages?: number
}

const MAX_STORED_ATTACHMENTS = 64
const ATTACHMENT_TTL_MS = AI_ATTACHMENT_LIMITS.ttlMs
const MAX_FILE_SNIPPET_BYTES = 256 * 1024

function offlineMonitorSnapshot(sessionId: string): MonitorSnapshot {
  return {
    sessionId,
    status: 'disconnected',
    intervalMs: 0,
    osName: null,
    deltaReady: false,
    latest: null,
    history: [],
    lastSampledAt: null,
    staleSince: null,
    error: null
  }
}

function hostLabel(session: { name: string; host: string }): string {
  return session.host ? `${session.name} (${session.host})` : session.name
}

/**
 * Memory-only attachment store. Captures are created by the main process from
 * authoritative sources (terminal manager, SFTP, monitor manager, agent run)
 * and are referenced from the renderer only by opaque ids. Bodies are never
 * accepted from renderer payloads and are discarded on removal, host switch or
 * TTL expiry.
 */
export class ContextAttachmentStore {
  private items = new Map<string, StoredAttachment>()
  private readonly deps: ContextAttachmentDeps
  private readonly nowFn: () => number

  constructor(deps: ContextAttachmentDeps) {
    this.deps = deps
    this.nowFn = deps.now ?? (() => Date.now())
  }

  private prune(): void {
    const now = this.nowFn()
    for (const [id, item] of this.items) {
      if (now - item.capturedAt > ATTACHMENT_TTL_MS) this.items.delete(id)
    }
    while (this.items.size > MAX_STORED_ATTACHMENTS) {
      const oldest = this.items.keys().next().value
      if (oldest === undefined) break
      this.items.delete(oldest)
    }
  }

  discard(id: unknown): boolean {
    if (typeof id !== 'string' || !id.trim()) return false
    return this.items.delete(id.trim())
  }

  discardSession(sessionId: string): number {
    let removed = 0
    for (const [id, item] of [...this.items]) {
      if (item.sessionId === sessionId) {
        this.items.delete(id)
        removed += 1
      }
    }
    return removed
  }

  discardAll(): void {
    this.items.clear()
  }

  /** Releases bodies of attachments accepted by a run (success path only). */
  releaseUsed(ids: readonly string[]): number {
    let removed = 0
    for (const raw of ids) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      if (this.items.delete(raw.trim())) removed += 1
    }
    return removed
  }

  private toSource(item: StoredAttachment): AiContextAttachment['source'] {
    return {
      kind: item.kind,
      sessionId: item.sessionId,
      hostName: item.hostName,
      sourceLabel: item.sourceLabel,
      capturedAt: item.capturedAt,
      charCount: item.text.length,
      truncated: item.truncated,
      redacted: item.redacted,
      ...(item.monitorStatus ? { monitorStatus: item.monitorStatus } : {}),
      ...(typeof item.totalPages === 'number' ? { page: item.page ?? 1, totalPages: item.totalPages } : {})
    }
  }

  private store(input: {
    sessionId: string
    kind: AiAttachmentKind
    hostName: string
    sourceLabel: string
    text: string
    truncated: boolean
    monitorStatus?: string
    page?: number
    totalPages?: number
  }): AiContextAttachment {
    this.prune()
    const id = randomUUID()
    const redactedText = redactSensitive(input.text)
    const item: StoredAttachment = {
      id,
      sessionId: input.sessionId,
      kind: input.kind,
      hostName: input.hostName,
      sourceLabel: input.sourceLabel,
      capturedAt: this.nowFn(),
      text: redactedText,
      truncated: input.truncated,
      redacted: redactedText !== input.text,
      ...(input.monitorStatus ? { monitorStatus: input.monitorStatus } : {}),
      ...(typeof input.totalPages === 'number' ? { page: input.page ?? 1, totalPages: input.totalPages } : {})
    }
    this.items.set(id, item)
    while (this.items.size > MAX_STORED_ATTACHMENTS) {
      const oldest = this.items.keys().next().value
      if (oldest === undefined) break
      this.items.delete(oldest)
    }
    return {
      id,
      source: this.toSource(item),
      preview: item.text
    }
  }

  private resolveSession(sessionId: unknown): { sessionId: string; hostName: string } {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('缺少目标会话')
    const sid = sessionId.trim()
    const info = this.deps.getSessionInfo(sid)
    if (!info) throw new Error('目标会话不存在或已删除')
    return { sessionId: sid, hostName: hostLabel(info) }
  }

  async capture(input: AiContextCaptureInput): Promise<AiContextAttachment> {
    if (!input || typeof input !== 'object') throw new Error('无效的附件请求')
    const { sessionId, hostName } = this.resolveSession(input.sessionId)
    const maxChars = AI_ATTACHMENT_LIMITS.maxCharsPerAttachment
    switch (input.kind) {
      case 'terminal_selection': {
        const terminalId = typeof input.terminalId === 'string' ? input.terminalId.trim() : ''
        if (!terminalId) throw new Error('缺少终端标识，无法核对选区来源')
        const ids = this.deps.listTerminalIds(sessionId)
        if (!ids.includes(terminalId)) {
          throw new Error('终端不属于当前目标主机或已关闭，已拒绝附加选区')
        }
        const raw = typeof input.text === 'string' ? input.text : ''
        if (!raw.trim()) throw new Error('当前没有选中的终端文本')
        if (raw.length > maxChars) {
          throw new Error(
            `选区内容超过 ${maxChars} 字符，请缩小选区后重新附加`
          )
        }
        return this.store({
          sessionId,
          kind: input.kind,
          hostName,
          sourceLabel: `终端 ${terminalId}`,
          text: raw,
          truncated: false
        })
      }
      case 'terminal_recent': {
        const ids = this.deps.listTerminalIds(sessionId)
        let terminalId = typeof input.terminalId === 'string' ? input.terminalId.trim() : ''
        if (terminalId) {
          if (!ids.includes(terminalId)) {
            throw new Error('终端不属于当前目标主机或已关闭，已拒绝读取最近输出')
          }
        } else {
          terminalId = ids[ids.length - 1] ?? ''
        }
        if (!terminalId) throw new Error('当前会话没有可读取的终端输出')
        const raw = this.deps.readTerminalBuffer(terminalId, maxChars + 1)
        if (!raw.trim()) throw new Error('当前终端最近输出为空')
        const bounded = boundAttachmentText(raw, maxChars)
        return this.store({
          sessionId,
          kind: input.kind,
          hostName,
          sourceLabel: `终端 ${terminalId} 最近输出`,
          text: bounded.text,
          truncated: bounded.truncated
        })
      }
      case 'file_snippet': {
        const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
        if (!rawPath) throw new Error('缺少远端文件路径')
        if (!rawPath.startsWith('/')) throw new Error('请使用远端绝对路径')
        const absPath = normalizeRemotePath(rawPath)
        if (isSensitiveReadPath(absPath) && input.sensitiveConfirmed !== true) {
          throw new Error(
            `${SENSITIVE_READ_CONFIRM_PREFIX} 读取敏感路径 ${absPath} 需要明确确认`
          )
        }
        if (this.deps.getConnectionId(sessionId) === null) {
          throw new Error('SSH 连接未就绪，请先连接会话后再获取文件片段（不会自动连接）')
        }
        const file = await this.deps.readRemoteTextFile(sessionId, absPath)
        const content = file.content
        const lines = content.split(/\r?\n/)
        // A single trailing newline terminates the last line; it is not an extra blank line.
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
        const totalLines = lines.length
        const start = Number.isFinite(input.startLine)
          ? Math.max(1, Math.min(totalLines, Math.floor(input.startLine as number)))
          : 1
        const end = Number.isFinite(input.endLine)
          ? Math.max(start, Math.min(totalLines, Math.floor(input.endLine as number)))
          : totalLines
        const selected = lines.slice(start - 1, end).join('\n')
        if (!selected) throw new Error('所选行范围内容为空')
        if (selected.length > maxChars) {
          throw new Error(
            `所选片段超过 ${maxChars} 字符，请缩小行范围后重新附加`
          )
        }
        return this.store({
          sessionId,
          kind: input.kind,
          hostName,
          sourceLabel: `${absPath}（第 ${start}–${end} 行 / 共 ${totalLines} 行${file.encoding === 'gbk' ? '，GBK' : '，UTF-8'}）`,
          text: selected,
          truncated: false
        })
      }
      case 'monitor_snapshot': {
        const refresh = input.refresh === true
        const connected = this.deps.getConnectionId(sessionId) !== null
        let snapshot: MonitorSnapshot | null = null
        try {
          snapshot = this.deps.getCachedMonitorSnapshot(sessionId)
        } catch {
          snapshot = null
        }
        let note = ''
        if (refresh) {
          if (connected) {
            try {
              snapshot = (await this.deps.readMonitorSnapshot(sessionId, true)) ?? snapshot
            } catch (err) {
              note = `\n（刷新失败：${err instanceof Error ? err.message : String(err)}；保留已有快照）`
            }
          } else {
            note = '\n（连接未就绪，未执行刷新；不会自动连接或启动监控）'
          }
        } else if (connected && (!snapshot || !snapshot.latest)) {
          try {
            snapshot = (await this.deps.readMonitorSnapshot(sessionId, false)) ?? snapshot
          } catch (err) {
            note = `\n（获取快照失败：${err instanceof Error ? err.message : String(err)}）`
          }
        }
        if (!snapshot) snapshot = offlineMonitorSnapshot(sessionId)
        if (!connected) snapshot = { ...snapshot, status: 'disconnected' }
        const sampledAt = snapshot.lastSampledAt
          ? new Date(snapshot.lastSampledAt).toISOString()
          : '无'
        const header =
          `监控状态：${snapshot.status}；最近采样时间：${sampledAt}` +
          `${snapshot.status === 'stale' ? '（缓存已过期）' : ''}` +
          `${snapshot.status === 'disconnected' ? '（离线）' : ''}`
        const body = `${header}\n${formatMonitorSnapshot(snapshot)}${note}`
        const bounded = boundAttachmentText(body, maxChars)
        return this.store({
          sessionId,
          kind: input.kind,
          hostName,
          sourceLabel: `监控快照（${snapshot.status}）`,
          text: bounded.text,
          truncated: bounded.truncated,
          monitorStatus: snapshot.status
        })
      }
      case 'tool_result': {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : ''
        const toolCallId = typeof input.toolCallId === 'string' ? input.toolCallId.trim() : ''
        if (!runId || !toolCallId) throw new Error('缺少工具调用标识')
        const call = this.deps.getToolCall(runId, toolCallId)
        if (!call) throw new Error('未找到该工具调用结果（可能已过期）')
        if (call.sessionId !== sessionId) {
          throw new Error('该工具调用不属于当前目标主机，已拒绝附加')
        }
        if (!call.output || !call.output.trim()) {
          throw new Error('该工具调用没有可附加的输出内容')
        }
        const bounded = boundAttachmentText(call.output, maxChars)
        const totalPages = call.pagination?.totalPages ?? 1
        const page = call.pagination?.page ?? 1
        const pageSuffix = totalPages > 1 ? ` · 第 ${page}/${totalPages} 页` : ''
        return this.store({
          sessionId,
          kind: input.kind,
          hostName,
          sourceLabel: `工具 ${call.toolName}${pageSuffix}`,
          text: bounded.text,
          truncated: bounded.truncated || call.truncated === true,
          page,
          totalPages
        })
      }
      default:
        throw new Error('不支持的附件类型')
    }
  }

  /**
   * Re-validates selected attachment ids for a send to the target session.
   * Rejects forged, expired, duplicate or cross-host ids; never drops silently.
   */
  resolveForSend(attachmentIds: unknown, sessionId: string): AiResolvedAttachment[] {
    if (attachmentIds === undefined || attachmentIds === null) return []
    if (typeof sessionId !== 'string' || !sessionId.trim() || !this.deps.getSessionInfo(sessionId)) {
      throw new Error('目标会话不存在或已删除')
    }
    if (!Array.isArray(attachmentIds)) throw new Error('附件参数无效')
    if (attachmentIds.length === 0) return []
    this.prune()
    if (attachmentIds.length > AI_ATTACHMENT_LIMITS.maxAttachments) {
      throw new Error(`一次最多附加 ${AI_ATTACHMENT_LIMITS.maxAttachments} 个材料`)
    }
    const out: AiResolvedAttachment[] = []
    const seen = new Set<string>()
    for (const rawId of attachmentIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) throw new Error('无效的附件标识')
      const id = rawId.trim()
      if (seen.has(id)) throw new Error('附件标识重复')
      seen.add(id)
      const item = this.items.get(id)
      if (!item) throw new Error('附件已失效或已删除，请重新附加')
      if (item.sessionId !== sessionId) {
        throw new Error('附件来源主机不属于本次目标会话，已拒绝发送')
      }
      const text = redactSensitive(item.text)
      if (text.length > AI_ATTACHMENT_LIMITS.maxCharsPerAttachment) {
        throw new Error(`单个附件正文不能超过 ${AI_ATTACHMENT_LIMITS.maxCharsPerAttachment} 字符`)
      }
      out.push({
        id: item.id,
        kind: item.kind,
        sessionId: item.sessionId,
        hostName: item.hostName,
        sourceLabel: item.sourceLabel,
        capturedAt: item.capturedAt,
        truncated: item.truncated,
        redacted: item.redacted || text !== item.text,
        ...(item.monitorStatus ? { monitorStatus: item.monitorStatus } : {}),
        ...(typeof item.totalPages === 'number' ? { page: item.page ?? 1, totalPages: item.totalPages } : {}),
        text
      })
    }
    if (totalAttachmentUtf8Bytes(out) > AI_ATTACHMENT_LIMITS.maxTotalUtf8Bytes) {
      throw new Error('附件正文总量超过 64 KiB，请减少或缩小附件后重试')
    }
    return out
  }
}

/**
 * Starts an Agent run with the resolved attachments. Bodies are released from
 * the capture store only after the main process accepts the run; a rejected
 * start leaves them intact so the user can retry the send.
 */
export function startRunReleasingAttachments<T>(
  store: ContextAttachmentStore,
  resolvedAttachments: readonly AiResolvedAttachment[],
  start: () => T
): T {
  const result = start()
  store.releaseUsed(resolvedAttachments.map((item) => item.id))
  return result
}

export const MAX_REMOTE_TEXT_FILE_BYTES = MAX_FILE_SNIPPET_BYTES

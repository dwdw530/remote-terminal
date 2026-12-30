import { sshPool } from '../ssh/pool'
import { getDb } from '../store/db'
import { getSettings } from '../store/settings'
import { getProviderWithKey, listProviders } from './providers'
import { chatCompletion } from './llm'
import { createAiFetch } from './http'
import { executeTool } from './tools'
import { sftpConnection } from '../sftp/connection'
import { lstatRemoteOptional, readRemoteFile, statRemoteOptional } from '../sftp/remote'
import { decodeTextBuffer } from '../sftp/text'
import { terminalManager } from '../ssh/shell'
import { getSession } from '../store/sessions'
import { MAX_WRITE_PREVIEW_BYTES } from './writePreview.ts'
import {
  ContextAttachmentStore,
  MAX_REMOTE_TEXT_FILE_BYTES
} from './contextAttachments.ts'
import {
  appendMessage,
  conversationExists,
  ensureConversation,
  listConversationMessages,
  setHistoryDbProvider
} from './history'
import { currentLanguage, tr } from '../i18n'
import type { MonitorSnapshot, SessionNetworkContext } from '@shared/types'
import {
  agentRunner,
  listAuditLog,
  recoverInterruptedRuns,
  setAgentRunnerProductionDeps
} from './runner'

let monitorSnapshotProvider:
  | ((sessionId: string, refresh: boolean) => Promise<MonitorSnapshot | null>)
  | null = null

let monitorCachedSnapshotProvider: ((sessionId: string) => MonitorSnapshot | null) | null = null

let networkContextProvider:
  | ((sessionId: string) => SessionNetworkContext | null)
  | null = null

/** Injected by main/index.ts to combine session, jump-chain and port-forward state. */
export function setNetworkContextProvider(
  provider: ((sessionId: string) => SessionNetworkContext | null) | null
): void {
  networkContextProvider = provider
}

/** Injected by main/index.ts to avoid a runtime <-> main module cycle. */
export function setMonitorSnapshotProvider(
  provider: ((sessionId: string, refresh: boolean) => Promise<MonitorSnapshot | null>) | null
): void {
  monitorSnapshotProvider = provider
}

/** Injected by main/index.ts to read the cached monitor snapshot without probing. */
export function setMonitorCachedSnapshotProvider(
  provider: ((sessionId: string) => MonitorSnapshot | null) | null
): void {
  monitorCachedSnapshotProvider = provider
}

setHistoryDbProvider(getDb)

setAgentRunnerProductionDeps({
  pool: sshPool,
  getDb,
  getProviderWithKey,
  chatCompletion,
  createFetch: createAiFetch,
  executeTool,
  ensureConversation,
  listConversationMessages: (conversationId) => listConversationMessages(conversationId),
  appendMessage,
  shouldSaveHistory: () => getSettings().aiSaveHistory,
  conversationExists: (sessionId, conversationId) => conversationExists(sessionId, conversationId),
  getProviderContextLimit: (providerId) => {
    try {
      return listProviders().find((provider) => provider.id === providerId)?.contextLimit ?? null
    } catch {
      return null
    }
  },
  getSessionHost: (sessionId) => {
    try {
      return getSession(sessionId)?.host ?? null
    } catch {
      return null
    }
  },
  getMonitorSnapshot: async (sessionId, refresh) =>
    monitorSnapshotProvider ? monitorSnapshotProvider(sessionId, refresh) : null,
  getSessionNetworkContext: (sessionId) =>
    networkContextProvider ? networkContextProvider(sessionId) : null,
  readWriteTarget: async (sessionId, path, options) => {
    try {
      return await sftpConnection.withChannel(sessionId, async (sftp) => {
        const linkStat = await lstatRemoteOptional(sftp, path)
        if (linkStat?.isSymlink) {
          return {
            exists: true,
            isSymlink: true,
            isFile: false,
            size: linkStat.size,
            mtime: linkStat.mtime
          }
        }
        const stat = await statRemoteOptional(sftp, path)
        if (!stat) return { exists: false }
        if (!stat.isFile) {
          return { exists: true, isFile: false, size: stat.size, mtime: stat.mtime }
        }
        if (stat.size > MAX_WRITE_PREVIEW_BYTES) {
          return {
            exists: true,
            isFile: true,
            size: stat.size,
            mtime: stat.mtime,
            error: 'too_large' as const
          }
        }
        if (options && options.allowContent === false) {
          return { exists: true, isFile: true, size: stat.size, mtime: stat.mtime }
        }
        const bytes = await readRemoteFile(sftp, path, MAX_WRITE_PREVIEW_BYTES)
        return { exists: true, isFile: true, size: stat.size, mtime: stat.mtime, bytes }
      })
    } catch {
      return { exists: false, error: 'unreadable' as const }
    }
  },
  translate: tr,
  getLanguage: currentLanguage
})

export {
  agentRunner,
  conversationExists,
  listAuditLog,
  listConversationMessages,
  recoverInterruptedRuns
}

/** Memory-only attachment registry wired to authoritative main-process sources. */
export const contextAttachmentStore = new ContextAttachmentStore({
  getSessionInfo: (sessionId) => {
    try {
      const session = getSession(sessionId)
      if (!session) return null
      return { name: session.name, host: session.host }
    } catch {
      return null
    }
  },
  listTerminalIds: (sessionId) => terminalManager.listTerminalIds(sessionId),
  readTerminalBuffer: (terminalId, maxChars) =>
    terminalManager.readCleanBuffer(terminalId, maxChars),
  getConnectionId: (sessionId) => sshPool.connectionId(sessionId),
  readRemoteTextFile: async (sessionId, absolutePath) => {
    if (sshPool.connectionId(sessionId) === null) {
      throw new Error('SSH 连接未就绪，请先连接会话后再获取文件片段（不会自动连接）')
    }
    return sftpConnection.withChannel(sessionId, async (sftp) => {
      const linkStat = await lstatRemoteOptional(sftp, absolutePath)
      if (linkStat?.isSymlink) {
        throw new Error('不支持直接读取符号链接，请使用目标真实路径')
      }
      const stat = await statRemoteOptional(sftp, absolutePath)
      if (!stat) throw new Error('文件不存在')
      if (!stat.isFile) throw new Error('只能读取普通文件')
      if (stat.size > MAX_REMOTE_TEXT_FILE_BYTES) {
        throw new Error(`文件超过 ${MAX_REMOTE_TEXT_FILE_BYTES / 1024} KB，无法作为附件片段读取`)
      }
      const buf = await readRemoteFile(sftp, absolutePath, MAX_REMOTE_TEXT_FILE_BYTES)
      const decoded = decodeTextBuffer(buf)
      return { content: decoded.content, encoding: decoded.encoding, size: stat.size }
    })
  },
  getCachedMonitorSnapshot: (sessionId) =>
    monitorCachedSnapshotProvider ? monitorCachedSnapshotProvider(sessionId) : null,
  readMonitorSnapshot: async (sessionId, refresh) =>
    monitorSnapshotProvider ? monitorSnapshotProvider(sessionId, refresh) : null,
  getToolCall: (runId, toolCallId) => {
    const run = agentRunner.getRun(runId)
    if (!run) return null
    const call = run.calls.find((c) => c.toolCallId === toolCallId)
    if (!call) return null
    return {
      sessionId: run.sessionId,
      toolName: call.name,
      output: call.output,
      status: call.status,
      truncated: call.truncated === true || (call.output ? call.output.length >= 20_000 : false),
      pagination: call.pagination,
      startedAt: call.startedAt,
      endedAt: call.endedAt
    }
  }
})

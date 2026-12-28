import { sshPool } from '../ssh/pool'
import { getDb } from '../store/db'
import { getSettings } from '../store/settings'
import { getProviderWithKey } from './providers'
import { chatCompletion } from './llm'
import { createAiFetch } from './http'
import { executeTool } from './tools'
import { sftpConnection } from '../sftp/connection'
import { lstatRemoteOptional, readRemoteFile, statRemoteOptional } from '../sftp/remote'
import { MAX_WRITE_PREVIEW_BYTES } from './writePreview.ts'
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
  getMonitorSnapshot: async (sessionId, refresh) =>
    monitorSnapshotProvider ? monitorSnapshotProvider(sessionId, refresh) : null,
  getSessionNetworkContext: (sessionId) =>
    networkContextProvider ? networkContextProvider(sessionId) : null,
  readWriteTarget: async (sessionId, path, options) => {
    try {
      const sftp = await sftpConnection.getChannel(sessionId)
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

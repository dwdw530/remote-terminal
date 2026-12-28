import { sshPool } from '../ssh/pool'
import { getDb } from '../store/db'
import { getSettings } from '../store/settings'
import { getProviderWithKey } from './providers'
import { chatCompletion } from './llm'
import { createAiFetch } from './http'
import { executeTool } from './tools'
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

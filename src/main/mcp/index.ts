import { EventEmitter } from 'events'
import type {
  AppSettings,
  AppSettingsPatch,
  McpConfigInput,
  McpGrantInput,
  McpServerStatus,
  McpSessionGrant,
  McpTokenInfo
} from '@shared/types'
import { listMcpGrants, revokeAllMcpGrants, setMcpGrant, type McpDb } from './grants.ts'
import {
  ensureMcpToken,
  hasMcpToken,
  regenerateMcpToken,
  type McpTokenCrypto
} from './token.ts'
import { McpToolExecutor, type McpToolDeps } from './tools.ts'
import { McpHttpServer, type McpServerInfo } from './server.ts'

export interface McpTokenManager {
  ensure: () => Promise<string>
  regenerate: () => Promise<string>
  hasToken: () => boolean
}

export interface McpGrantsManager {
  list: () => McpSessionGrant[]
  set: (input: McpGrantInput) => McpSessionGrant | null
  revokeAll: () => void
}

export interface McpControllerOptions {
  getSettings: () => AppSettings
  updateSettings: (patch: AppSettingsPatch) => unknown
  tokenManager: McpTokenManager
  grants: McpGrantsManager
  toolExecutor: McpToolExecutor
  serverInfo?: McpServerInfo
}

/**
 * Owns the local MCP HTTP server lifecycle and exposes status/config/token/
 * grant operations for IPC. Emits 'status' whenever anything visible changes.
 */
export class McpController extends EventEmitter {
  private readonly options: McpControllerOptions
  private readonly server: McpHttpServer
  private lastError: string | null = null

  constructor(options: McpControllerOptions) {
    super()
    this.options = options
    this.server = new McpHttpServer({
      token: '',
      executor: options.toolExecutor,
      serverInfo: options.serverInfo
    })
    this.server.on('status', (status: { lastError: string | null }) => {
      this.lastError = status.lastError
      this.emitStatus()
    })
    this.options.toolExecutor.on('stats', () => {
      this.emitStatus()
    })
  }

  private emitStatus(): void {
    try {
      this.emit('status', this.getStatus())
    } catch {
      // Status refresh during shutdown/database close must never crash the process.
    }
  }

  /** Public alias so IPC session deletion (FK cascade) can refresh grants. */
  notifyChanged(): void {
    this.emitStatus()
  }

  getStatus(): McpServerStatus {
    const settings = this.options.getSettings()
    const serverStatus = this.server.getStatus()
    const port = serverStatus.running ? serverStatus.port : settings.mcpPort
    const stats = this.options.toolExecutor.getStats()
    let hasToken = false
    try {
      hasToken = this.options.tokenManager.hasToken()
    } catch {
      hasToken = false
    }
    let grants: McpSessionGrant[] = []
    try {
      grants = this.options.grants.list()
    } catch {
      grants = []
    }
    return {
      enabled: settings.mcpEnabled,
      running: serverStatus.running,
      host: '127.0.0.1',
      port,
      endpoint: `http://127.0.0.1:${port}/mcp`,
      hasToken,
      activeCalls: stats.activeCalls,
      totalCalls: stats.totalCalls,
      lastError: serverStatus.lastError ?? this.lastError ?? null,
      grants
    }
  }

  async setConfig(input: McpConfigInput): Promise<McpServerStatus> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('无效的 MCP 配置参数')
    }
    const patch: AppSettingsPatch = {}
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new Error('无效的 MCP 服务开关设置')
      patch.mcpEnabled = input.enabled
    }
    if (input.port !== undefined) {
      if (
        typeof input.port !== 'number' ||
        !Number.isInteger(input.port) ||
        input.port < 1024 ||
        input.port > 65535
      ) {
        throw new Error('MCP 监听端口必须在 1024-65535 之间')
      }
      patch.mcpPort = input.port
    }
    if (Object.keys(patch).length > 0) this.options.updateSettings(patch)
    return this.applySettings()
  }

  /** Starts, stops or restarts the HTTP server according to persisted settings. */
  async applySettings(): Promise<McpServerStatus> {
    const settings = this.options.getSettings()
    const current = this.server.getStatus()
    if (!settings.mcpEnabled) {
      this.lastError = null
      await this.server.stop()
      return this.getStatus()
    }
    try {
      if (current.running && current.port === settings.mcpPort) {
        this.emitStatus()
        return this.getStatus()
      }
      if (current.running) await this.server.stop()
      let token: string
      try {
        token = await this.options.tokenManager.ensure()
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
        this.emitStatus()
        return this.getStatus()
      }
      await this.server.start(settings.mcpPort, token)
      this.lastError = null
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitStatus()
    }
    return this.getStatus()
  }

  private endpoint(): string {
    const settings = this.options.getSettings()
    const serverStatus = this.server.getStatus()
    const port = serverStatus.running ? serverStatus.port : settings.mcpPort
    return `http://127.0.0.1:${port}/mcp`
  }

  async getToken(): Promise<McpTokenInfo> {
    const token = await this.options.tokenManager.ensure()
    this.emitStatus()
    return { token, endpoint: this.endpoint() }
  }

  async regenerateToken(): Promise<McpTokenInfo> {
    const token = await this.options.tokenManager.regenerate()
    this.server.updateToken(token)
    this.emitStatus()
    return { token, endpoint: this.endpoint() }
  }

  setGrant(input: McpGrantInput): McpServerStatus {
    this.options.grants.set(input)
    this.emitStatus()
    return this.getStatus()
  }

  revokeAllGrants(): McpServerStatus {
    this.options.grants.revokeAll()
    this.emitStatus()
    return this.getStatus()
  }

  async stop(): Promise<void> {
    await this.server.stop()
  }
}

export interface CreateMcpControllerOptions {
  getSettings: () => AppSettings
  updateSettings: (patch: AppSettingsPatch) => unknown
  toolDeps: McpToolDeps
  serverInfo?: McpServerInfo
  tokenDb?: McpDb
  grantsDb?: McpDb
  tokenCrypto?: McpTokenCrypto
  now?: () => number
}

/** Production/test assembly wiring token, grants, executor and HTTP server. */
export function createMcpController(options: CreateMcpControllerOptions): McpController {
  const toolExecutor = new McpToolExecutor(options.toolDeps)
  return new McpController({
    getSettings: options.getSettings,
    updateSettings: options.updateSettings,
    tokenManager: {
      ensure: () => ensureMcpToken(options.tokenDb, options.tokenCrypto),
      regenerate: () => regenerateMcpToken(options.tokenDb, options.tokenCrypto),
      hasToken: () => hasMcpToken(options.tokenDb)
    },
    grants: {
      list: () => listMcpGrants(options.grantsDb),
      set: (input) =>
        setMcpGrant(input, options.grantsDb, options.now ? options.now() : Date.now()),
      revokeAll: () => revokeAllMcpGrants(options.grantsDb)
    },
    toolExecutor,
    serverInfo: options.serverInfo
  })
}

import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import type { Socket } from 'net'
import { Client, type ClientChannel, type ConnectConfig, type NegotiatedAlgorithms } from 'ssh2'
import type {
  ConnectionState,
  ExecInput,
  ExecResult,
  HostkeyRequest,
  NegotiatedInfo,
  SessionRecord
} from '@shared/types'
import { resolveJumpChain, type JumpChainNode } from './jump.ts'
import { openProxySocket, type ProxyConnectOptions } from './proxy.ts'
import { describeHostKey } from './fingerprint.ts'
import { execOnChannel } from './exec.ts'

interface PendingHostKey {
  requestId: string
  info: HostkeyRequest
  resolve: (accepted: boolean) => void
}

interface PoolEntry {
  client: Client
  connectionId: number
  state: ConnectionState
  refs: number
  manualHold: boolean
  connectPromise?: Promise<Client>
  negotiated?: NegotiatedInfo
  pending?: PendingHostKey
  jumpParentSessionId: string | null
  parentRefHeld: boolean
  parentRelease?: (() => void) | null
  proxySocket: Socket | null
  tunnelStream: ClientChannel | null
  settled: boolean
  fail?: (err: Error, stateMessage?: string) => void
}

interface ActiveExec {
  sessionId: string
  controller: AbortController
}

export interface SshPoolSessionSecret {
  record: SessionRecord
  password: string | null
  proxyPassword?: string | null
}

export interface SshPoolDependencies {
  getSessionWithSecret(id: string): Promise<SshPoolSessionSecret>
  listSessions(): SessionRecord[]
  getKnownHost(host: string, port: number): { fingerprint: string } | null
  saveKnownHost(host: string, port: number, keyType: string, fingerprint: string): void
  openProxySocket?: (options: ProxyConnectOptions) => Promise<Socket>
}

let configuredDependencies: SshPoolDependencies | null = null

/** Wires production dependencies (sessions store, known_hosts DB, proxy tunnel). */
export function configureSshPoolDependencies(deps: SshPoolDependencies): void {
  configuredDependencies = deps
}

function requireDependencies(): SshPoolDependencies {
  if (!configuredDependencies) throw new Error('SSH 连接依赖尚未初始化')
  return configuredDependencies
}

const lazyDependencies: SshPoolDependencies = {
  getSessionWithSecret: (id) => requireDependencies().getSessionWithSecret(id),
  listSessions: () => requireDependencies().listSessions(),
  getKnownHost: (host, port) => requireDependencies().getKnownHost(host, port),
  saveKnownHost: (host, port, keyType, fingerprint) =>
    requireDependencies().saveKnownHost(host, port, keyType, fingerprint),
  openProxySocket: (options) =>
    (requireDependencies().openProxySocket ?? openProxySocket)(options)
}

export interface SshPoolEvents {
  state: (
    sessionId: string,
    state: ConnectionState,
    message?: string,
    negotiated?: NegotiatedInfo
  ) => void
  hostkey: (request: HostkeyRequest) => void
}

function toNegotiatedInfo(raw: NegotiatedAlgorithms): NegotiatedInfo {
  const anyRaw = raw as NegotiatedAlgorithms & { srvHostKey?: string }
  return {
    kex: raw.kex || '',
    hostKey: anyRaw.serverHostKey || anyRaw.srvHostKey || '',
    cipherCs: raw.cs?.cipher || '',
    cipherSc: raw.sc?.cipher || '',
    macCs: raw.cs?.mac || '',
    macSc: raw.sc?.mac || '',
    compressCs: raw.cs?.compress || '',
    compressSc: raw.sc?.compress || ''
  }
}

export class SshPool extends EventEmitter {
  private entries = new Map<string, PoolEntry>()
  private pendingByRequest = new Map<string, PendingHostKey>()
  private activeExecs = new Map<string, ActiveExec>()
  private nextConnectionId = 0
  private readonly deps: SshPoolDependencies

  constructor(deps: SshPoolDependencies) {
    super()
    this.deps = deps
  }

  /**
   * Acquires a reference-counted connected client for a channel consumer (shell, exec, etc.).
   * Concurrent callers for the same session share the in-flight connection attempt.
   */
  async acquire(sessionId: string): Promise<Client> {
    return (await this.acquireEntry(sessionId)).client
  }

  /**
   * Acquires a connection and binds the returned release function to that exact
   * connection generation. A late release from an old channel can never drop a
   * replacement connection's reference.
   */
  async acquireLease(sessionId: string): Promise<{ client: Client; release: () => void }> {
    const entry = await this.acquireEntry(sessionId)
    let released = false
    return {
      client: entry.client,
      release: () => {
        if (released) return
        released = true
        this.releaseEntry(sessionId, entry)
      }
    }
  }

  private async acquireEntry(sessionId: string): Promise<PoolEntry> {
    const entry = await this.openConnection(sessionId)
    entry.refs += 1
    return entry
  }

  /** Holds an existing connection for a task without ever opening or reconnecting it. */
  retainConnected(sessionId: string): (() => void) | null {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state !== 'connected') return null
    entry.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseEntry(sessionId, entry)
    }
  }

  /**
   * Explicitly connects a session and holds it open until disconnect() is called,
   * even when transient exec channels release their references.
   */
  async connect(sessionId: string): Promise<Client> {
    const entry = await this.openConnection(sessionId)
    entry.manualHold = true
    return entry.client
  }

  private async openConnection(sessionId: string): Promise<PoolEntry> {
    const existing = this.entries.get(sessionId)
    if (existing) {
      if (existing.state === 'connected') return existing
      if (existing.connectPromise) {
        await existing.connectPromise
        const ready = this.entries.get(sessionId)
        if (ready && ready.state === 'connected') return ready
        throw new Error('连接已关闭')
      }
    }

    const { record, password, proxyPassword } = await this.deps.getSessionWithSecret(sessionId)
    if (record.type !== 'ssh') throw new Error('只有 SSH 会话可以建立 SSH 连接')
    if (!record.username) throw new Error('SSH 会话缺少用户名')

    let privateKey: Buffer | undefined
    if (record.authType === 'key') {
      if (!record.keyPath) throw new Error('SSH 会话缺少私钥路径')
      privateKey = readFileSync(record.keyPath)
    } else if (!password) {
      throw new Error('SSH 会话缺少密码')
    }

    // Validate the jump chain before creating any entry (guards against cycles/hops).
    const allSessions = this.deps.listSessions()
    const lookup = new Map<string, JumpChainNode>()
    for (const session of allSessions) {
      lookup.set(session.id, {
        id: session.id,
        name: session.name,
        type: session.type,
        jumpSessionId: session.jumpSessionId ?? null
      })
    }
    lookup.set(record.id, {
      id: record.id,
      name: record.name,
      type: record.type,
      jumpSessionId: record.jumpSessionId ?? null
    })
    resolveJumpChain(sessionId, (id) => lookup.get(id))
    const jumpParentId =
      record.jumpSessionId && record.jumpSessionId.trim() ? record.jumpSessionId.trim() : null
    const viaJumpName = jumpParentId ? lookup.get(jumpParentId)?.name ?? jumpParentId : undefined

    // Re-check after async secret decryption in case another caller raced ahead.
    const raced = this.entries.get(sessionId)
    if (raced) {
      if (raced.state === 'connected') return raced
      if (raced.connectPromise) {
        await raced.connectPromise
        const ready = this.entries.get(sessionId)
        if (ready && ready.state === 'connected') return ready
        throw new Error('连接已关闭')
      }
    }

    const client = new Client()
    const { promise, resolve, reject } = Promise.withResolvers<Client>()
    const entry: PoolEntry = {
      client,
      connectionId: ++this.nextConnectionId,
      state: 'connecting',
      refs: 0,
      manualHold: false,
      connectPromise: promise,
      jumpParentSessionId: jumpParentId,
      parentRefHeld: false,
      proxySocket: null,
      tunnelStream: null,
      settled: false
    }
    this.entries.set(sessionId, entry)
    this.setState(sessionId, 'connecting')

    let settled = false

    const fail = (err: Error, stateMessage?: string): void => {
      if (settled) return
      settled = true
      entry.settled = true
      entry.connectPromise = undefined
      if (entry.pending) {
        this.pendingByRequest.delete(entry.pending.requestId)
        entry.pending = undefined
      }
      if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId)
      this.cleanupEntryResources(entry)
      entry.state = 'disconnected'
      this.setState(
        sessionId,
        'disconnected',
        stateMessage !== undefined ? stateMessage : err.message
      )
      reject(err)
    }
    entry.fail = fail

    client.on('handshake', (negotiated) => {
      entry.negotiated = toNegotiatedInfo(negotiated)
    })

    client.on('ready', () => {
      if (settled) return
      settled = true
      entry.settled = true
      entry.connectPromise = undefined
      entry.state = 'connected'
      this.setState(sessionId, 'connected', undefined, entry.negotiated)
      resolve(client)
    })

    client.on('error', (err) => fail(err))
    client.on('close', () => {
      const wasCurrent = this.entries.get(sessionId) === entry
      if (wasCurrent) this.entries.delete(sessionId)
      this.abortSessionExecs(sessionId)
      if (!settled) {
        fail(new Error('连接已关闭'), '连接已关闭')
        return
      }
      this.cleanupEntryResources(entry)
      if (entry.state !== 'disconnected') {
        entry.state = 'disconnected'
        this.setState(sessionId, 'disconnected', '连接已断开')
        if (wasCurrent) this.cascadeDisconnect(sessionId, '上游跳板连接已断开')
      }
    })

    const host = record.host
    const port = record.port
    const known = this.deps.getKnownHost(host, port)

    const hostVerifier = (key: Buffer, verify: (valid: boolean) => void): void => {
      const info = describeHostKey(key)
      if (known && known.fingerprint === info.fingerprint) {
        verify(true)
        return
      }
      // A changed fingerprint is a hard block: never offer to trust it inline.
      if (known) {
        fail(
          new Error(
            `主机指纹已变化，已阻断连接（原 ${known.fingerprint}，当前 ${info.fingerprint}）`
          )
        )
        verify(false)
        return
      }
      const requestId = `${sessionId}:${Date.now()}:${Math.random().toString(36).slice(2)}`
      const request: HostkeyRequest = {
        requestId,
        sessionId,
        host,
        port,
        keyType: info.keyType,
        fingerprint: info.fingerprint,
        ...(viaJumpName ? { viaJump: viaJumpName } : {})
      }
      const pending: PendingHostKey = {
        requestId,
        info: request,
        resolve: (accepted) => {
          this.pendingByRequest.delete(requestId)
          if (accepted) this.deps.saveKnownHost(host, port, info.keyType, info.fingerprint)
          verify(accepted)
        }
      }
      entry.pending = pending
      this.pendingByRequest.set(requestId, pending)
      entry.state = 'awaiting-hostkey'
      this.setState(sessionId, 'awaiting-hostkey')
      this.emit('hostkey', request)
    }

    const baseOptions = {
      username: record.username,
      password: record.authType === 'password' ? password ?? undefined : undefined,
      privateKey,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier
    }

    try {
      let connectConfig: ConnectConfig | null = null
      if (jumpParentId) {
        const parentLease = await this.acquireLease(jumpParentId)
        const parentClient = parentLease.client
        entry.parentRefHeld = true
        entry.parentRelease = parentLease.release
        if (settled || this.entries.get(sessionId) !== entry) {
          this.cleanupEntryResources(entry)
        } else {
          const stream = await this.forwardOutOnClient(parentClient, record.host, record.port)
          if (settled || this.entries.get(sessionId) !== entry) {
            try {
              stream.destroy()
            } catch {
              // Ignore channel teardown errors.
            }
            this.cleanupEntryResources(entry)
          } else {
            entry.tunnelStream = stream
            stream.on('error', (err: Error) => {
              if (!settled) fail(err)
            })
            stream.on('close', () => {
              if (!settled) fail(new Error('跳板隧道已关闭'))
            })
            connectConfig = { ...baseOptions, sock: stream }
          }
        }
      } else if (record.proxyType !== 'none') {
        if (!record.proxyHost || !record.proxyPort) throw new Error('代理配置不完整')
        const opener = this.deps.openProxySocket ?? openProxySocket
        const sock = await opener({
          type: record.proxyType === 'socks5' ? 'socks5' : 'http',
          proxyHost: record.proxyHost,
          proxyPort: record.proxyPort,
          proxyUsername: record.proxyUsername || undefined,
          proxyPassword: proxyPassword ?? null,
          targetHost: record.host,
          targetPort: record.port
        })
        entry.proxySocket = sock
        if (settled || this.entries.get(sessionId) !== entry) {
          this.cleanupEntryResources(entry)
        } else {
          sock.on('error', (err: Error) => {
            if (!settled) fail(err)
          })
          connectConfig = { ...baseOptions, sock }
        }
      } else {
        connectConfig = { ...baseOptions, host, port }
      }

      if (connectConfig && !settled && this.entries.get(sessionId) === entry) {
        client.connect(connectConfig)
      }
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }

    await promise
    return entry
  }

  private forwardOutOnClient(
    client: Client,
    host: string,
    port: number
  ): Promise<ClientChannel> {
    const { promise, resolve, reject } = Promise.withResolvers<ClientChannel>()
    client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
      if (err) reject(err)
      else resolve(stream)
    })
    return promise
  }

  private cleanupEntryResources(entry: PoolEntry): void {
    if (entry.parentRefHeld && entry.jumpParentSessionId) {
      entry.parentRefHeld = false
      const release = entry.parentRelease
      entry.parentRelease = null
      release?.()
    }
    const stream = entry.tunnelStream
    entry.tunnelStream = null
    if (stream) {
      try {
        stream.destroy()
      } catch {
        // Channel may already be closed.
      }
    }
    const proxy = entry.proxySocket
    entry.proxySocket = null
    if (proxy) {
      try {
        proxy.destroy()
      } catch {
        // Socket may already be destroyed.
      }
    }
  }

  private cascadeDisconnect(parentId: string, message: string): void {
    const childIds: string[] = []
    for (const [id, entry] of this.entries) {
      if (entry.jumpParentSessionId === parentId) childIds.push(id)
    }
    for (const childId of childIds) {
      this.disconnectInternal(childId, message)
    }
  }

  /** Resolves a pending TOFU host key prompt. */
  confirmHostKey(requestId: unknown, accept: unknown): void {
    if (typeof requestId !== 'string') throw new Error('无效的指纹请求 ID')
    if (typeof accept !== 'boolean') throw new Error('无效的确认结果')
    const pending = this.pendingByRequest.get(requestId)
    if (!pending) throw new Error('指纹请求不存在或已处理')
    const entry = this.entries.get(pending.info.sessionId)
    if (entry) {
      entry.pending = undefined
      if (accept) {
        entry.state = 'connecting'
        this.setState(pending.info.sessionId, 'connecting')
      }
    }
    pending.resolve(accept)
  }

  disconnect(sessionId: string): void {
    this.disconnectInternal(sessionId)
  }

  private disconnectInternal(sessionId: string, message?: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    this.entries.delete(sessionId)
    entry.manualHold = false
    this.abortSessionExecs(sessionId)
    if (entry.pending) {
      const pending = entry.pending
      entry.pending = undefined
      this.pendingByRequest.delete(pending.requestId)
      pending.resolve(false)
    }
    if (!entry.settled) {
      entry.fail?.(new Error(message ?? '连接已关闭'), message ?? '')
    } else {
      this.cleanupEntryResources(entry)
      if (entry.state !== 'disconnected') {
        entry.state = 'disconnected'
        this.setState(sessionId, 'disconnected', message)
      }
    }
    try {
      entry.client.end()
    } catch {
      // Connection may already be closed.
    }
    this.cascadeDisconnect(sessionId, '上游跳板连接已断开')
  }

  disconnectAll(): void {
    for (const sessionId of [...this.entries.keys()]) {
      this.disconnect(sessionId)
    }
  }

  release(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    this.releaseEntry(sessionId, entry)
  }

  /** Decrements only the given connection generation; a stale owner is ignored. */
  private releaseEntry(sessionId: string, entry: PoolEntry | null): void {
    if (!entry) return
    const current = this.entries.get(sessionId)
    if (current !== entry) return
    entry.refs = Math.max(0, entry.refs - 1)
    if (entry.refs === 0 && !entry.manualHold) {
      this.disconnectInternalFor(sessionId, entry)
    }
  }

  private disconnectInternalFor(sessionId: string, entry: PoolEntry): void {
    if (this.entries.get(sessionId) !== entry) return
    this.disconnectInternal(sessionId)
  }

  status(sessionId: string): ConnectionState {
    return this.entries.get(sessionId)?.state ?? 'disconnected'
  }

  /** Generation number of the current physical connection, or null unless connected. */
  connectionId(sessionId: string): number | null {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state !== 'connected') return null
    return entry.connectionId
  }

  /** Connected ssh2 client for a session, or null when not connected. */
  getConnectedClient(sessionId: string): Client | null {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state !== 'connected') return null
    return entry.client
  }

  negotiated(sessionId: string): NegotiatedInfo | null {
    return this.entries.get(sessionId)?.negotiated ?? null
  }

  /** Returns the jump chain display names (including the target session). */
  getJumpChainSummary(sessionId: string): string[] {
    try {
      const sessions = this.deps.listSessions()
      const lookup = new Map<string, JumpChainNode>()
      for (const session of sessions) {
        lookup.set(session.id, {
          id: session.id,
          name: session.name,
          type: session.type,
          jumpSessionId: session.jumpSessionId ?? null
        })
      }
      const chain = resolveJumpChain(sessionId, (id) => lookup.get(id))
      return chain.map((id) => lookup.get(id)?.name ?? id)
    } catch {
      return []
    }
  }

  /** Number of sessions that are connected or connecting. */
  activeCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.state === 'connected' || entry.state === 'connecting') count += 1
    }
    return count
  }

  /** Number of in-flight standalone exec tasks, optionally limited to some sessions. */
  activeExecCount(sessionIds?: readonly string[]): number {
    let count = 0
    for (const active of this.activeExecs.values()) {
      if (sessionIds && !sessionIds.includes(active.sessionId)) continue
      count += 1
    }
    return count
  }

  async exec(input: ExecInput): Promise<ExecResult> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    if (typeof input.command !== 'string' || !input.command.trim()) throw new Error('命令不能为空')
    const execId = input.execId?.trim() || randomUUID()
    if (this.activeExecs.has(execId)) throw new Error('执行任务 ID 已存在')

    const controller = new AbortController()
    this.activeExecs.set(execId, { sessionId: input.sessionId, controller })

    let release: (() => void) | null = null
    try {
      const lease = await this.acquireLease(input.sessionId)
      const client = lease.client
      release = lease.release

      if (controller.signal.aborted) {
        return {
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
          cancelled: true
        }
      }

      const { promise: execPromise, resolve: resolveExec, reject: rejectExec } =
        Promise.withResolvers<ClientChannel>()
      client.exec(input.command, (err, ch) => {
        if (err) rejectExec(err)
        else resolveExec(ch)
      })
      const stream = await execPromise

      return await execOnChannel(stream, {
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        signal: controller.signal
      })
    } finally {
      this.activeExecs.delete(execId)
      release?.()
    }
  }

  /**
   * Runs a read-only probe only when the session is already connected.
   * Never opens a connection, never touches reference counts/manualHold, and
   * never disconnects the session when the command settles or is cancelled.
   */
  async execIfConnected(
    input: ExecInput
  ): Promise<{ connectionId: number; result: ExecResult } | null> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    if (typeof input.command !== 'string' || !input.command.trim()) throw new Error('命令不能为空')
    const entry = this.entries.get(input.sessionId)
    if (!entry || entry.state !== 'connected') return null

    const connectionId = entry.connectionId
    const client = entry.client
    const execId = input.execId?.trim() || randomUUID()
    if (this.activeExecs.has(execId)) throw new Error('执行任务 ID 已存在')

    const controller = new AbortController()
    this.activeExecs.set(execId, { sessionId: input.sessionId, controller })
    try {
      if (controller.signal.aborted) {
        return {
          connectionId,
          result: {
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: true
          }
        }
      }

      const { promise: execPromise, resolve: resolveExec, reject: rejectExec } =
        Promise.withResolvers<ClientChannel>()
      client.exec(input.command, (err, ch) => {
        if (err) rejectExec(err)
        else resolveExec(ch)
      })
      const stream = await execPromise
      const result = await execOnChannel(stream, {
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        signal: controller.signal
      })
      return { connectionId, result }
    } finally {
      this.activeExecs.delete(execId)
    }
  }

  cancelExec(execId: unknown): boolean {
    if (typeof execId !== 'string' || !execId.trim()) throw new Error('无效的执行任务 ID')
    const active = this.activeExecs.get(execId.trim())
    if (!active) return false
    active.controller.abort()
    return true
  }

  private abortSessionExecs(sessionId: string): void {
    for (const active of this.activeExecs.values()) {
      if (active.sessionId === sessionId) {
        active.controller.abort()
      }
    }
  }

  private setState(
    sessionId: string,
    state: ConnectionState,
    message?: string,
    negotiated?: NegotiatedInfo
  ): void {
    this.emit('state', sessionId, state, message, negotiated)
  }
}

export const sshPool = new SshPool(lazyDependencies)

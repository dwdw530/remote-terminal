import { EventEmitter } from 'events'
import net from 'net'
import type {
  AcceptConnection,
  Client,
  ClientChannel,
  RejectConnection,
  TcpConnectionDetails
} from 'ssh2'
import type {
  ConnectionState,
  PortForwardInput,
  PortForwardListResult,
  PortForwardRecord,
  PortForwardRuntimeState
} from '@shared/types'
import {
  acceptSocks5Handshake,
  buildSocks5Reply,
  mapSocks5ErrorCode
} from './socks5Server.ts'
import {
  deletePortForward,
  getPortForward,
  listPortForwards,
  savePortForward,
  type PortForwardDb
} from '../store/portForwards.ts'

export type PortForwardPoolStateListener = (
  sessionId: string,
  state: ConnectionState,
  message?: string
) => void

/** Narrow view of SshPool used by PortForwardManager (keeps it unit-testable). */
export interface PortForwardPool {
  on(event: 'state', listener: PortForwardPoolStateListener): unknown
  off?(event: 'state', listener: PortForwardPoolStateListener): unknown
  removeListener?(event: 'state', listener: PortForwardPoolStateListener): unknown
  status(sessionId: string): ConnectionState
  connectionId(sessionId: string): number | null
  getConnectedClient(sessionId: string): Client | null
}

export interface PortForwardManagerOptions {
  pool: PortForwardPool
  db?: PortForwardDb
  throttleMs?: number
  maxConnectionsPerRule?: number
  now?: () => number
  handshakeTimeoutMs?: number
}

interface RemoteRoute {
  rule: PortForwardRecord
  runtime: RuleRuntime
  generation: number | null
  client: Client
}

interface RemoteSessionRouting {
  client: Client
  handler: (
    details: TcpConnectionDetails,
    accept: AcceptConnection<ClientChannel>,
    reject: RejectConnection
  ) => void
  routes: Map<string, RemoteRoute>
}

interface RuleRuntime {
  rule: PortForwardRecord
  state: PortForwardRuntimeState
  generation: number | null
  server: net.Server | null
  sockets: Set<net.Socket>
  streams: Set<ClientChannel>
  remoteRoute: RemoteRoute | null
  emitTimer: ReturnType<typeof setTimeout> | null
  lastEmitAt: number
}

const DEFAULT_THROTTLE_MS = 500
const DEFAULT_MAX_CONNECTIONS_PER_RULE = 128
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

function cloneState(state: PortForwardRuntimeState): PortForwardRuntimeState {
  return { ...state }
}

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '*' || host === ''
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

/**
 * Manages runtime lifecycle for local (-L), remote (-R) and dynamic SOCKS5 (-D)
 * port forwarding rules, including traffic accounting and automatic cleanup
 * when the owning SSH connection disconnects.
 */
export class PortForwardManager extends EventEmitter {
  private readonly pool: PortForwardPool
  private readonly db?: PortForwardDb
  private readonly throttleMs: number
  private readonly maxConnectionsPerRule: number
  private readonly now: () => number
  private readonly handshakeTimeoutMs: number
  private readonly runtimes = new Map<string, RuleRuntime>()
  private readonly remoteSessions = new Map<string, RemoteSessionRouting>()

  private readonly handlePoolState = (
    sessionId: string,
    state: ConnectionState
  ): void => {
    if (state === 'connected') {
      let rules: PortForwardRecord[]
      try {
        rules = listPortForwards(sessionId, this.db)
      } catch {
        return
      }
      for (const rule of rules) {
        if (!rule.autoStart) continue
        const runtime = this.runtimes.get(rule.id)
        if (runtime && (runtime.state.status === 'active' || runtime.state.status === 'starting')) {
          continue
        }
        void this.start(rule.id).catch(() => {
          // Single-rule startup failures are recorded in the rule's error state.
        })
      }
    } else if (state === 'disconnected') {
      void this.stopSession(sessionId)
    }
  }

  constructor(options: PortForwardManagerOptions) {
    super()
    this.pool = options.pool
    this.db = options.db
    this.throttleMs =
      options.throttleMs !== undefined && Number.isFinite(options.throttleMs) && options.throttleMs >= 0
        ? options.throttleMs
        : DEFAULT_THROTTLE_MS
    this.maxConnectionsPerRule =
      options.maxConnectionsPerRule ?? DEFAULT_MAX_CONNECTIONS_PER_RULE
    this.now = options.now ?? (() => Date.now())
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.pool.on('state', this.handlePoolState)
  }

  dispose(): void {
    this.stopAll()
    const off = this.pool.off ?? this.pool.removeListener
    if (off) off.call(this.pool, 'state', this.handlePoolState)
  }

  /** Number of running/starting port-forward rules, optionally limited to some sessions. */
  activeCount(sessionIds?: readonly string[]): number {
    let count = 0
    for (const runtime of this.runtimes.values()) {
      const status = runtime.state.status
      if (status !== 'active' && status !== 'starting') continue
      if (sessionIds && !sessionIds.includes(runtime.state.sessionId)) continue
      count += 1
    }
    return count
  }

  list(sessionId?: string): PortForwardListResult {
    const rules = listPortForwards(sessionId, this.db)
    const states = rules.map((rule) => {
      const runtime = this.runtimes.get(rule.id)
      return runtime ? cloneState(runtime.state) : this.defaultState(rule.id, rule.sessionId)
    })
    return { rules, states }
  }

  getState(ruleId: string): PortForwardRuntimeState {
    const runtime = this.runtimes.get(ruleId)
    if (runtime) return cloneState(runtime.state)
    const rule = getPortForward(ruleId, this.db)
    if (!rule) throw new Error('端口转发规则不存在')
    return this.defaultState(rule.id, rule.sessionId)
  }

  async save(input: PortForwardInput): Promise<PortForwardRecord> {
    if (input && typeof input === 'object' && typeof input.id === 'string' && input.id.trim()) {
      const id = input.id.trim()
      const runtime = this.runtimes.get(id)
      if (runtime && (runtime.state.status === 'active' || runtime.state.status === 'starting')) {
        this.stopRuleInternal(id)
      }
    }
    return savePortForward(input, this.db)
  }

  async delete(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !id.trim()) throw new Error('无效的端口转发规则 ID')
    const ruleId = id.trim()
    this.stopRuleInternal(ruleId)
    const deleted = deletePortForward(ruleId, this.db)
    this.runtimes.delete(ruleId)
    return deleted
  }

  async start(ruleId: string): Promise<PortForwardRuntimeState> {
    if (typeof ruleId !== 'string' || !ruleId.trim()) throw new Error('无效的端口转发规则 ID')
    const rule = getPortForward(ruleId.trim(), this.db)
    if (!rule) throw new Error('端口转发规则不存在')

    const existing = this.runtimes.get(rule.id)
    if (existing && (existing.state.status === 'active' || existing.state.status === 'starting')) {
      return cloneState(existing.state)
    }

    if (this.pool.status(rule.sessionId) !== 'connected') {
      throw new Error('请先连接该 SSH 会话后再启动端口转发')
    }
    const client = this.pool.getConnectedClient(rule.sessionId)
    if (!client) throw new Error('请先连接该 SSH 会话后再启动端口转发')
    const generation = this.pool.connectionId(rule.sessionId)

    const runtime = this.ensureRuntime(rule)
    if (runtime.emitTimer) {
      clearTimeout(runtime.emitTimer)
      runtime.emitTimer = null
    }
    runtime.rule = rule
    runtime.state = {
      ruleId: rule.id,
      sessionId: rule.sessionId,
      status: 'starting',
      activeConnections: 0,
      bytesIn: 0,
      bytesOut: 0,
      error: null,
      startedAt: null
    }
    runtime.generation = generation
    this.emitNow(runtime)

    try {
      if (rule.type === 'local') {
        await this.startLocal(runtime, rule, client, generation)
      } else if (rule.type === 'dynamic') {
        await this.startDynamic(runtime, rule, client, generation)
      } else {
        await this.startRemote(runtime, rule, client, generation)
      }
      // Guard against stop() or SSH disconnect racing while listen/forwardIn was in flight.
      if (
        runtime.state.status !== 'starting' ||
        runtime.generation !== generation ||
        this.pool.connectionId(rule.sessionId) !== generation
      ) {
        this.cleanupRuntimeResources(runtime)
        if (rule.type === 'remote') {
          try {
            client.unforwardIn(rule.bindHost, rule.bindPort, () => {
              // Best-effort rollback of a remote bind that completed after stop/disconnect.
            })
          } catch {
            // Client may already be closed.
          }
        }
        if (runtime.state.status === 'starting') {
          runtime.state.status = 'stopped'
          runtime.state.error = null
          runtime.state.startedAt = null
          runtime.generation = null
          this.emitNow(runtime)
        }
        return cloneState(runtime.state)
      }
      runtime.state.status = 'active'
      runtime.state.startedAt = this.now()
      this.emitNow(runtime)
      return cloneState(runtime.state)
    } catch (err) {
      if (runtime.state.status === 'stopped') {
        this.cleanupRuntimeResources(runtime)
        return cloneState(runtime.state)
      }
      const message = err instanceof Error ? err.message : String(err)
      runtime.state.status = 'error'
      runtime.state.error = message
      runtime.state.startedAt = null
      this.cleanupRuntimeResources(runtime)
      runtime.state.activeConnections = 0
      runtime.generation = null
      this.emitNow(runtime)
      throw new Error(message)
    }
  }

  async stop(ruleId: string): Promise<PortForwardRuntimeState> {
    if (typeof ruleId !== 'string' || !ruleId.trim()) throw new Error('无效的端口转发规则 ID')
    const id = ruleId.trim()
    const rule = getPortForward(id, this.db)
    if (!rule) throw new Error('端口转发规则不存在')
    return this.stopRuleInternal(id)
  }

  async stopSession(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return
    const sid = sessionId.trim()
    for (const [ruleId, runtime] of [...this.runtimes]) {
      if (runtime.state.sessionId !== sid) continue
      if (runtime.state.status === 'active' || runtime.state.status === 'starting') {
        this.stopRuleInternal(ruleId)
      }
    }
  }

  stopAll(): void {
    for (const ruleId of [...this.runtimes.keys()]) {
      this.stopRuleInternal(ruleId)
    }
    for (const routing of this.remoteSessions.values()) {
      try {
        routing.client.removeListener('tcp connection', routing.handler)
      } catch {
        // Client may already be closed.
      }
    }
    this.remoteSessions.clear()
  }

  private defaultState(ruleId: string, sessionId: string): PortForwardRuntimeState {
    return {
      ruleId,
      sessionId,
      status: 'stopped',
      activeConnections: 0,
      bytesIn: 0,
      bytesOut: 0,
      error: null,
      startedAt: null
    }
  }

  private ensureRuntime(rule: PortForwardRecord): RuleRuntime {
    let runtime = this.runtimes.get(rule.id)
    if (!runtime) {
      runtime = {
        rule,
        state: this.defaultState(rule.id, rule.sessionId),
        generation: null,
        server: null,
        sockets: new Set(),
        streams: new Set(),
        remoteRoute: null,
        emitTimer: null,
        lastEmitAt: 0
      }
      this.runtimes.set(rule.id, runtime)
    }
    return runtime
  }

  private emitNow(runtime: RuleRuntime): void {
    if (runtime.emitTimer) {
      clearTimeout(runtime.emitTimer)
      runtime.emitTimer = null
    }
    runtime.lastEmitAt = this.now()
    this.emit('state', cloneState(runtime.state))
  }

  private scheduleEmit(runtime: RuleRuntime): void {
    if (runtime.state.status !== 'active') return
    const now = this.now()
    if (now - runtime.lastEmitAt >= this.throttleMs) {
      this.emitNow(runtime)
      return
    }
    if (runtime.emitTimer) return
    const delay = Math.max(0, this.throttleMs - (now - runtime.lastEmitAt))
    runtime.emitTimer = setTimeout(() => {
      runtime.emitTimer = null
      if (runtime.state.status === 'active') this.emitNow(runtime)
    }, delay)
    const anyTimer = runtime.emitTimer as unknown as { unref?: () => void }
    if (typeof anyTimer.unref === 'function') anyTimer.unref()
  }

  private stopRuleInternal(ruleId: string): PortForwardRuntimeState {
    const runtime = this.runtimes.get(ruleId)
    if (!runtime) {
      const rule = getPortForward(ruleId, this.db)
      if (!rule) return this.defaultState(ruleId, '')
      return this.defaultState(rule.id, rule.sessionId)
    }
    runtime.state.status = 'stopped'
    runtime.state.error = null
    runtime.state.startedAt = null
    this.cleanupRuntimeResources(runtime)
    runtime.generation = null
    this.emitNow(runtime)
    return cloneState(runtime.state)
  }

  private cleanupRuntimeResources(runtime: RuleRuntime): void {
    if (runtime.emitTimer) {
      clearTimeout(runtime.emitTimer)
      runtime.emitTimer = null
    }
    const server = runtime.server
    runtime.server = null
    if (server) {
      try {
        server.close()
      } catch {
        // Server may already be closed.
      }
    }
    for (const socket of runtime.sockets) {
      try {
        socket.destroy()
      } catch {
        // Socket may already be destroyed.
      }
    }
    runtime.sockets.clear()
    for (const stream of runtime.streams) {
      try {
        stream.destroy()
      } catch {
        // Stream may already be closed.
      }
    }
    runtime.streams.clear()
    runtime.state.activeConnections = 0

    const route = runtime.remoteRoute
    runtime.remoteRoute = null
    if (route) {
      const routing = this.remoteSessions.get(route.rule.sessionId)
      if (routing) {
        routing.routes.delete(route.rule.id)
        if (routing.routes.size === 0) {
          try {
            routing.client.removeListener('tcp connection', routing.handler)
          } catch {
            // Client may already be closed.
          }
          this.remoteSessions.delete(route.rule.sessionId)
        }
      }
      try {
        route.client.unforwardIn(route.rule.bindHost, route.rule.bindPort, () => {
          // Best-effort unbind; errors mean the connection is already gone.
        })
      } catch {
        // Client may already be closed.
      }
    }
  }

  private handleRuntimeError(runtime: RuleRuntime, err: Error): void {
    const message = err instanceof Error ? err.message : String(err)
    runtime.state.status = 'error'
    runtime.state.error = message
    runtime.state.startedAt = null
    this.cleanupRuntimeResources(runtime)
    runtime.generation = null
    this.emitNow(runtime)
  }

  private listenServer(server: net.Server, host: string, port: number): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const cleanup = (): void => {
      server.removeListener('error', onError)
      server.removeListener('listening', onListening)
      server.removeListener('close', onClose)
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onListening = (): void => {
      cleanup()
      resolve()
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('端口转发监听已取消'))
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.once('close', onClose)
    try {
      server.listen({ host, port })
    } catch (err) {
      cleanup()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    return promise
  }

  private async startLocal(
    runtime: RuleRuntime,
    rule: PortForwardRecord,
    client: Client,
    generation: number | null
  ): Promise<void> {
    const server = net.createServer((socket) => {
      this.handleLocalSocket(runtime, rule, client, generation, socket)
    })
    runtime.server = server
    await this.listenServer(server, rule.bindHost, rule.bindPort)
    server.on('error', (err: Error) => {
      if (
        runtime.server === server &&
        (runtime.state.status === 'active' || runtime.state.status === 'starting')
      ) {
        this.handleRuntimeError(runtime, err)
      }
    })
  }

  private handleLocalSocket(
    runtime: RuleRuntime,
    rule: PortForwardRecord,
    client: Client,
    generation: number | null,
    socket: net.Socket
  ): void {
    if (
      (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
      this.pool.status(rule.sessionId) !== 'connected' ||
      this.pool.connectionId(rule.sessionId) !== generation ||
      runtime.sockets.size >= this.maxConnectionsPerRule
    ) {
      socket.destroy()
      return
    }
    const currentClient = this.pool.getConnectedClient(rule.sessionId) ?? client
    runtime.sockets.add(socket)
    let stream: ClientChannel | null = null
    let closed = false
    let counted = false

    const finish = (destroySocket = true): void => {
      if (closed) return
      closed = true
      if (destroySocket) {
        try {
          socket.destroy()
        } catch {
          // Socket may already be destroyed.
        }
      }
      if (stream) {
        try {
          stream.destroy()
        } catch {
          // Stream may already be closed.
        }
        runtime.streams.delete(stream)
      }
      runtime.sockets.delete(socket)
      if (counted) {
        counted = false
        runtime.state.activeConnections = Math.max(0, runtime.state.activeConnections - 1)
      }
      this.scheduleEmit(runtime)
    }

    socket.on('error', finish)
    socket.on('close', finish)

    currentClient.forwardOut(
      socket.remoteAddress || '127.0.0.1',
      socket.remotePort || 0,
      rule.targetHost,
      rule.targetPort,
      (err, channel) => {
        if (err) {
          finish()
          return
        }
        if (
          closed ||
          (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
          this.pool.connectionId(rule.sessionId) !== generation
        ) {
          try {
            channel.destroy()
          } catch {
            // Ignore teardown errors.
          }
          finish()
          return
        }
        stream = channel
        runtime.streams.add(channel)
        runtime.state.activeConnections += 1
        counted = true
        channel.on('error', finish)
        channel.on('close', finish)
        socket.on('data', (chunk: Buffer) => {
          runtime.state.bytesOut += chunk.length
          this.scheduleEmit(runtime)
        })
        channel.on('data', (chunk: Buffer) => {
          runtime.state.bytesIn += chunk.length
          this.scheduleEmit(runtime)
        })
        socket.pipe(channel)
        channel.pipe(socket)
        this.scheduleEmit(runtime)
      }
    )
  }

  private async startDynamic(
    runtime: RuleRuntime,
    rule: PortForwardRecord,
    client: Client,
    generation: number | null
  ): Promise<void> {
    const server = net.createServer((socket) => {
      this.handleDynamicSocket(runtime, rule, client, generation, socket)
    })
    runtime.server = server
    await this.listenServer(server, rule.bindHost, rule.bindPort)
    server.on('error', (err: Error) => {
      if (
        runtime.server === server &&
        (runtime.state.status === 'active' || runtime.state.status === 'starting')
      ) {
        this.handleRuntimeError(runtime, err)
      }
    })
  }

  private handleDynamicSocket(
    runtime: RuleRuntime,
    rule: PortForwardRecord,
    client: Client,
    generation: number | null,
    socket: net.Socket
  ): void {
    if (
      (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
      this.pool.status(rule.sessionId) !== 'connected' ||
      this.pool.connectionId(rule.sessionId) !== generation ||
      runtime.sockets.size >= this.maxConnectionsPerRule
    ) {
      socket.destroy()
      return
    }
    runtime.sockets.add(socket)
    let stream: ClientChannel | null = null
    let closed = false
    let counted = false

    const finish = (destroySocket = true): void => {
      if (closed) return
      closed = true
      if (destroySocket) {
        try {
          socket.destroy()
        } catch {
          // Socket may already be destroyed.
        }
      }
      if (stream) {
        try {
          stream.destroy()
        } catch {
          // Stream may already be closed.
        }
        runtime.streams.delete(stream)
      }
      runtime.sockets.delete(socket)
      if (counted) {
        counted = false
        runtime.state.activeConnections = Math.max(0, runtime.state.activeConnections - 1)
      }
      this.scheduleEmit(runtime)
    }

    socket.on('error', finish)
    socket.on('close', finish)

    acceptSocks5Handshake(socket, { timeoutMs: this.handshakeTimeoutMs })
      .then((target) => {
        if (
          closed ||
          (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
          this.pool.status(rule.sessionId) !== 'connected' ||
          this.pool.connectionId(rule.sessionId) !== generation
        ) {
          finish()
          return
        }
        const currentClient = this.pool.getConnectedClient(rule.sessionId) ?? client
        currentClient.forwardOut(
          socket.remoteAddress || '127.0.0.1',
          socket.remotePort || 0,
          target.host,
          target.port,
          (err, channel) => {
            if (err) {
              if (!closed) {
                try {
                  socket.end(buildSocks5Reply(mapSocks5ErrorCode(err)))
                } catch {
                  // Client may already be gone.
                }
              }
              finish(false)
              return
            }
            if (
              closed ||
              (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
              this.pool.connectionId(rule.sessionId) !== generation
            ) {
              try {
                channel.destroy()
              } catch {
                // Ignore teardown errors.
              }
              finish()
              return
            }
            stream = channel
            runtime.streams.add(channel)
            runtime.state.activeConnections += 1
            counted = true
            channel.on('error', finish)
            channel.on('close', finish)
            socket.on('data', (chunk: Buffer) => {
              runtime.state.bytesOut += chunk.length
              this.scheduleEmit(runtime)
            })
            channel.on('data', (chunk: Buffer) => {
              runtime.state.bytesIn += chunk.length
              this.scheduleEmit(runtime)
            })
            try {
              socket.write(buildSocks5Reply(0))
            } catch {
              // Client may already be gone.
            }
            socket.pipe(channel)
            channel.pipe(socket)
            this.scheduleEmit(runtime)
          }
        )
      })
      .catch((err: unknown) => {
        const graceful = Boolean(
          err && typeof err === 'object' && (err as { gracefulReply?: boolean }).gracefulReply
        )
        finish(!graceful)
      })
  }

  private async startRemote(
    runtime: RuleRuntime,
    rule: PortForwardRecord,
    client: Client,
    generation: number | null
  ): Promise<void> {
    let routing = this.remoteSessions.get(rule.sessionId)
    if (!routing || routing.client !== client) {
      if (routing) {
        try {
          routing.client.removeListener('tcp connection', routing.handler)
        } catch {
          // Client may already be closed.
        }
      }
      const handler = (
        details: TcpConnectionDetails,
        accept: AcceptConnection<ClientChannel>,
        reject: RejectConnection
      ): void => {
        this.handleRemoteConnection(rule.sessionId, details, accept, reject)
      }
      routing = { client, handler, routes: new Map() }
      this.remoteSessions.set(rule.sessionId, routing)
      client.on('tcp connection', handler)
    }
    const route: RemoteRoute = { rule, runtime, generation, client }
    routing.routes.set(rule.id, route)
    runtime.remoteRoute = route

    await new Promise<void>((resolve, reject) => {
      client.forwardIn(rule.bindHost, rule.bindPort, (err?: Error | null) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  private findRemoteRoute(
    routing: RemoteSessionRouting,
    details: TcpConnectionDetails
  ): RemoteRoute | null {
    const candidates = [...routing.routes.values()].filter(
      (route) =>
        route.rule.bindPort === details.destPort &&
        (route.runtime.state.status === 'active' || route.runtime.state.status === 'starting')
    )
    if (candidates.length === 0) return null
    const destIP = details.destIP ?? ''
    const exact = candidates.find((route) => route.rule.bindHost === destIP)
    if (exact) return exact
    const wildcard = candidates.find((route) => isWildcardHost(route.rule.bindHost))
    if (wildcard) return wildcard
    const loopback = candidates.find(
      (route) =>
        isLoopbackHost(route.rule.bindHost) &&
        (isLoopbackHost(destIP) || destIP === 'localhost')
    )
    if (loopback) return loopback
    return candidates.length === 1 ? candidates[0] : null
  }

  private handleRemoteConnection(
    sessionId: string,
    details: TcpConnectionDetails,
    accept: AcceptConnection<ClientChannel>,
    reject: RejectConnection
  ): void {
    const routing = this.remoteSessions.get(sessionId)
    if (!routing) {
      reject()
      return
    }
    const route = this.findRemoteRoute(routing, details)
    if (!route) {
      reject()
      return
    }
    const { runtime, rule, generation } = route
    if (
      (runtime.state.status !== 'active' && runtime.state.status !== 'starting') ||
      this.pool.status(sessionId) !== 'connected' ||
      this.pool.connectionId(sessionId) !== generation ||
      runtime.state.activeConnections >= this.maxConnectionsPerRule
    ) {
      reject()
      return
    }
    let stream: ClientChannel
    try {
      stream = accept()
    } catch {
      reject()
      return
    }
    if (!stream) {
      reject()
      return
    }
    // Pause remote stream until the local target socket connects so early bytes are not lost.
    stream.pause()
    runtime.streams.add(stream)
    runtime.state.activeConnections += 1
    let socket: net.Socket | null = null
    let closed = false
    let counted = true

    const finish = (): void => {
      if (closed) return
      closed = true
      try {
        stream.destroy()
      } catch {
        // Stream may already be closed.
      }
      runtime.streams.delete(stream)
      if (socket) {
        try {
          socket.destroy()
        } catch {
          // Socket may already be destroyed.
        }
        runtime.sockets.delete(socket)
      }
      if (counted) {
        counted = false
        runtime.state.activeConnections = Math.max(0, runtime.state.activeConnections - 1)
      }
      this.scheduleEmit(runtime)
    }

    stream.on('error', finish)
    stream.on('close', finish)

    socket = net.createConnection({ host: rule.targetHost, port: rule.targetPort })
    runtime.sockets.add(socket)
    socket.on('error', finish)
    socket.on('close', finish)
    socket.on('connect', () => {
      if (closed) return
      stream.on('data', (chunk: Buffer) => {
        runtime.state.bytesIn += chunk.length
        this.scheduleEmit(runtime)
      })
      socket?.on('data', (chunk: Buffer) => {
        runtime.state.bytesOut += chunk.length
        this.scheduleEmit(runtime)
      })
      stream.pipe(socket as net.Socket)
      socket?.pipe(stream)
      stream.resume()
      this.scheduleEmit(runtime)
    })
    this.scheduleEmit(runtime)
  }
}

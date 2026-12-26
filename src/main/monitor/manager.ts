import { EventEmitter } from 'events'
import type {
  ExecInput,
  ExecResult,
  MonitorHistoryPoint,
  MonitorSnapshot
} from '../../shared/types'
import {
  MAX_HISTORY_POINTS,
  MONITOR_INTERVAL_MS,
  MONITOR_PROBE_COMMAND,
  MONITOR_PROBE_MAX_OUTPUT_BYTES,
  MONITOR_PROBE_TIMEOUT_MS,
  MONITOR_RETRY_INTERVAL_MS
} from './probe.ts'
import {
  buildMonitorSample,
  createRateBaseline,
  parseProbeOutput,
  type MonitorRateBaseline
} from './parser.ts'

export type MonitorPoolStateListener = (sessionId: string, state: string) => void

/**
 * Narrow view of SshPool used by the monitor. Kept as an interface so the
 * manager can be unit tested without Electron, ssh2 or a real database.
 */
export interface MonitorPool {
  connectionId(sessionId: string): number | null
  execIfConnected(
    input: ExecInput
  ): Promise<{ connectionId: number; result: ExecResult } | null>
  cancelExec(execId: unknown): boolean
  on(event: 'state', listener: MonitorPoolStateListener): unknown
  off?(event: 'state', listener: MonitorPoolStateListener): unknown
  removeListener?(event: 'state', listener: MonitorPoolStateListener): unknown
}

export interface MonitorScheduler {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface MonitorManagerOptions {
  pool: MonitorPool
  intervalMs?: number
  retryIntervalMs?: number
  maxHistory?: number
  probeCommand?: string
  probeTimeoutMs?: number
  probeMaxOutputBytes?: number
  now?: () => number
  scheduler?: MonitorScheduler
}

interface MonitorEntry {
  sessionId: string
  subscribers: Set<string>
  snapshot: MonitorSnapshot
  timer: unknown
  inFlightToken: number | null
  activeExecId: string | null
  baseline: MonitorRateBaseline | null
  connectionId: number | null
  probeSeq: number
}

const defaultScheduler: MonitorScheduler = {
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, ms)
    const anyHandle = handle as unknown as { unref?: () => void }
    if (typeof anyHandle.unref === 'function') anyHandle.unref()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  }
}

function isGapPoint(point: MonitorHistoryPoint): boolean {
  return (
    point.cpuPercent === null &&
    point.memPercent === null &&
    point.netRxBps === null &&
    point.netTxBps === null &&
    point.diskReadBps === null &&
    point.diskWriteBps === null
  )
}

export class MonitorManager extends EventEmitter {
  private readonly pool: MonitorPool
  private readonly intervalMs: number
  private readonly retryIntervalMs: number
  private readonly maxHistory: number
  private readonly probeCommand: string
  private readonly probeTimeoutMs: number
  private readonly probeMaxOutputBytes: number
  private readonly now: () => number
  private readonly scheduler: MonitorScheduler
  private readonly entries = new Map<string, MonitorEntry>()
  private disposed = false

  constructor(options: MonitorManagerOptions) {
    super()
    this.pool = options.pool
    this.intervalMs = options.intervalMs ?? MONITOR_INTERVAL_MS
    this.retryIntervalMs = options.retryIntervalMs ?? MONITOR_RETRY_INTERVAL_MS
    this.maxHistory = options.maxHistory ?? MAX_HISTORY_POINTS
    this.probeCommand = options.probeCommand ?? MONITOR_PROBE_COMMAND
    this.probeTimeoutMs = options.probeTimeoutMs ?? MONITOR_PROBE_TIMEOUT_MS
    this.probeMaxOutputBytes = options.probeMaxOutputBytes ?? MONITOR_PROBE_MAX_OUTPUT_BYTES
    this.now = options.now ?? (() => Date.now())
    this.scheduler = options.scheduler ?? defaultScheduler
    this.pool.on('state', this.handlePoolState)
  }

  /**
   * Registers a subscriber. Multiple subscribers on the same session share a
   * single timer, single in-flight probe and bounded in-memory history.
   */
  start(sessionId: string, subscriberId: string): MonitorSnapshot {
    const sid = sessionId.trim()
    const sub = subscriberId.trim()
    if (!sid) throw new Error('缺少会话 ID')
    if (!sub) throw new Error('无效的订阅 ID')
    const entry = this.ensureEntry(sid)
    const wasEmpty = entry.subscribers.size === 0
    entry.subscribers.add(sub)
    if (
      wasEmpty &&
      entry.snapshot.status !== 'unsupported' &&
      entry.inFlightToken === null &&
      entry.timer === null
    ) {
      void this.runProbe(entry, false)
    }
    return entry.snapshot
  }

  /**
   * Removes a subscriber. Stops polling and cancels any in-flight monitor probe
   * only when the last subscriber leaves. Never disconnects the SSH session.
   */
  stop(sessionId: string, subscriberId: string): boolean {
    const sid = sessionId.trim()
    const sub = subscriberId.trim()
    if (!sid || !sub) return false
    const entry = this.entries.get(sid)
    if (!entry) return false
    const removed = entry.subscribers.delete(sub)
    if (!removed) return false
    if (entry.subscribers.size === 0) {
      this.clearTimer(entry)
      this.cancelInFlight(entry)
      // Drop the delta baseline and leave a visible gap so resuming later never
      // averages across the paused interval or draws a fake continuous line.
      entry.baseline = null
      this.appendGapPoint(entry, this.now())
      if (entry.snapshot.deltaReady) {
        entry.snapshot = { ...entry.snapshot, deltaReady: false }
      }
    }
    return true
  }

  /** Manual single-shot refresh (also revives a stopped/unsupported session). */
  async refresh(sessionId: string): Promise<MonitorSnapshot> {
    const sid = sessionId.trim()
    if (!sid) throw new Error('缺少会话 ID')
    const entry = this.ensureEntry(sid)
    if (entry.inFlightToken !== null) return entry.snapshot
    this.clearTimer(entry)
    await this.runProbe(entry, true)
    return entry.snapshot
  }

  getSnapshot(sessionId: string): MonitorSnapshot {
    const sid = sessionId.trim()
    if (!sid) throw new Error('缺少会话 ID')
    const entry = this.entries.get(sid)
    if (entry) return entry.snapshot
    const snapshot = this.createInitialSnapshot(sid)
    snapshot.status = this.pool.connectionId(sid) === null ? 'disconnected' : 'idle'
    return snapshot
  }

  /** Stops every timer, cancels all in-flight probes and detaches pool listeners. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) {
      this.clearTimer(entry)
      this.cancelInFlight(entry)
      entry.subscribers.clear()
    }
    this.entries.clear()
    if (typeof this.pool.off === 'function') {
      this.pool.off('state', this.handlePoolState)
    } else if (typeof this.pool.removeListener === 'function') {
      this.pool.removeListener('state', this.handlePoolState)
    }
    this.removeAllListeners()
  }

  private readonly handlePoolState = (sessionId: string, state: string): void => {
    if (this.disposed) return
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (state === 'disconnected') {
      this.cancelInFlight(entry)
      this.clearTimer(entry)
      entry.baseline = null
      entry.connectionId = null
      entry.snapshot = { ...this.createInitialSnapshot(entry.sessionId), status: 'disconnected' }
      if (entry.subscribers.size > 0) this.emitUpdate(entry)
      return
    }
    if (state === 'connected') {
      this.cancelInFlight(entry)
      this.clearTimer(entry)
      entry.baseline = null
      entry.connectionId = null
      entry.snapshot = {
        ...this.createInitialSnapshot(entry.sessionId),
        status: entry.subscribers.size > 0 ? 'sampling' : 'idle'
      }
      if (entry.subscribers.size > 0) {
        this.emitUpdate(entry)
        void this.runProbe(entry, false)
      }
    }
  }

  private ensureEntry(sessionId: string): MonitorEntry {
    const existing = this.entries.get(sessionId)
    if (existing) return existing
    const entry: MonitorEntry = {
      sessionId,
      subscribers: new Set(),
      snapshot: this.createInitialSnapshot(sessionId),
      timer: null,
      inFlightToken: null,
      activeExecId: null,
      baseline: null,
      connectionId: null,
      probeSeq: 0
    }
    this.entries.set(sessionId, entry)
    return entry
  }

  private createInitialSnapshot(sessionId: string): MonitorSnapshot {
    return {
      sessionId,
      status: 'idle',
      intervalMs: this.intervalMs,
      osName: null,
      deltaReady: false,
      latest: null,
      history: [],
      lastSampledAt: null,
      staleSince: null,
      error: null
    }
  }

  private async runProbe(entry: MonitorEntry, manual: boolean): Promise<void> {
    if (this.disposed) return
    if (entry.inFlightToken !== null) return
    if (!manual && entry.subscribers.size === 0) return
    if (this.entries.get(entry.sessionId) !== entry) return

    const connId = this.pool.connectionId(entry.sessionId)
    if (connId === null) {
      this.clearTimer(entry)
      entry.baseline = null
      entry.connectionId = null
      entry.snapshot = { ...this.createInitialSnapshot(entry.sessionId), status: 'disconnected' }
      if (entry.subscribers.size > 0) this.emitUpdate(entry)
      return
    }

    if (entry.connectionId !== connId) {
      // A new physical connection must never inherit the previous baseline/history.
      entry.baseline = null
      entry.connectionId = connId
      entry.snapshot = {
        ...entry.snapshot,
        status: 'sampling',
        deltaReady: false,
        latest: null,
        history: [],
        lastSampledAt: null,
        staleSince: null,
        error: null
      }
    }

    const token = ++entry.probeSeq
    entry.inFlightToken = token
    const execId = `monitor:${entry.sessionId}:${connId}:${token}`
    entry.activeExecId = execId

    if (entry.snapshot.latest === null && (entry.snapshot.status !== 'unsupported' || manual)) {
      entry.snapshot = { ...entry.snapshot, status: 'sampling', error: null }
      this.emitUpdate(entry)
    }

    let res: { connectionId: number; result: ExecResult } | null = null
    let failure: unknown = null
    try {
      res = await this.pool.execIfConnected({
        sessionId: entry.sessionId,
        command: this.probeCommand,
        execId,
        timeoutMs: this.probeTimeoutMs,
        maxOutputBytes: this.probeMaxOutputBytes
      })
    } catch (err) {
      failure = err
    }

    if (entry.inFlightToken === token) {
      entry.inFlightToken = null
      entry.activeExecId = null
    }
    // Stale result: session stopped, disposed, disconnected or reconnected.
    if (token !== entry.probeSeq) return
    if (this.entries.get(entry.sessionId) !== entry) return
    if (!manual && entry.subscribers.size === 0) return

    const currentConn = this.pool.connectionId(entry.sessionId)
    if (currentConn === null) {
      this.markDisconnected(entry)
      return
    }
    if (currentConn !== connId) {
      // Connection replaced while the probe was in flight: drop the old result.
      entry.baseline = null
      entry.connectionId = currentConn
      entry.snapshot = {
        ...entry.snapshot,
        status: 'sampling',
        deltaReady: false,
        latest: null,
        history: [],
        lastSampledAt: null,
        staleSince: null,
        error: null
      }
      if (entry.subscribers.size > 0) {
        this.emitUpdate(entry)
        this.scheduleNext(entry, 0)
      }
      return
    }

    if (failure) {
      this.handleFailure(entry, failure instanceof Error ? failure.message : String(failure))
      return
    }
    if (res === null) {
      this.markDisconnected(entry)
      return
    }
    const { result } = res
    if (result.timedOut) {
      this.handleFailure(entry, '采集超时')
      return
    }
    if (result.cancelled) {
      this.handleFailure(entry, '采集已取消')
      return
    }
    if (result.exitCode !== null && result.exitCode !== 0) {
      this.handleFailure(entry, `采集失败（退出码 ${result.exitCode}）`)
      return
    }
    if (!result.stdout.includes('===RM_UNAME===')) {
      this.handleFailure(entry, '探测输出格式无效')
      return
    }

    const parsed = parseProbeOutput(result.stdout)
    if (parsed.osName !== 'Linux') {
      this.clearTimer(entry)
      entry.baseline = null
      entry.connectionId = connId
      entry.snapshot = {
        ...this.createInitialSnapshot(entry.sessionId),
        status: 'unsupported',
        osName: parsed.osName || 'unknown'
      }
      this.emitUpdate(entry)
      return
    }

    const sampledAt = this.now()
    let previous = entry.baseline
    if (previous && sampledAt - previous.sampledAt > this.intervalMs * 3) {
      // Timer was throttled/paused for a long time; never average across the gap.
      this.appendGapPoint(entry, sampledAt - 1)
      previous = null
    }
    const sample = buildMonitorSample(parsed, previous, sampledAt)
    const deltaReady = previous !== null
    entry.baseline = createRateBaseline(parsed, sampledAt)
    entry.connectionId = connId

    const point: MonitorHistoryPoint = {
      sampledAt,
      cpuPercent: sample.cpuPercent,
      memPercent: sample.memPercent,
      netRxBps: sample.netRxBps,
      netTxBps: sample.netTxBps,
      diskReadBps: sample.diskReadBps,
      diskWriteBps: sample.diskWriteBps
    }
    const history = [...entry.snapshot.history, point]
    while (history.length > this.maxHistory) history.shift()

    entry.snapshot = {
      sessionId: entry.sessionId,
      status: 'ready',
      intervalMs: this.intervalMs,
      osName: parsed.osName,
      deltaReady,
      latest: sample,
      history,
      lastSampledAt: sampledAt,
      staleSince: null,
      error: null
    }
    this.emitUpdate(entry)
    if (entry.subscribers.size > 0) this.scheduleNext(entry, this.intervalMs)
  }

  private handleFailure(entry: MonitorEntry, message: string): void {
    if (entry.snapshot.latest !== null) {
      entry.snapshot = {
        ...entry.snapshot,
        status: 'stale',
        error: message,
        staleSince: entry.snapshot.staleSince ?? this.now()
      }
    } else {
      entry.snapshot = {
        ...entry.snapshot,
        status: 'error',
        latest: null,
        error: message,
        staleSince: null
      }
    }
    this.emitUpdate(entry)
    if (entry.subscribers.size > 0) this.scheduleNext(entry, this.retryIntervalMs)
  }

  private markDisconnected(entry: MonitorEntry): void {
    this.clearTimer(entry)
    entry.baseline = null
    entry.connectionId = null
    entry.snapshot = { ...this.createInitialSnapshot(entry.sessionId), status: 'disconnected' }
    if (entry.subscribers.size > 0) this.emitUpdate(entry)
  }

  private appendGapPoint(entry: MonitorEntry, sampledAt: number): void {
    const history = entry.snapshot.history
    if (history.length === 0) return
    const last = history[history.length - 1]
    if (last && isGapPoint(last)) return
    const next: MonitorHistoryPoint[] = [
      ...history,
      {
        sampledAt,
        cpuPercent: null,
        memPercent: null,
        netRxBps: null,
        netTxBps: null,
        diskReadBps: null,
        diskWriteBps: null
      }
    ]
    while (next.length > this.maxHistory) next.shift()
    entry.snapshot = { ...entry.snapshot, history: next }
  }

  private scheduleNext(entry: MonitorEntry, delayMs: number): void {
    this.clearTimer(entry)
    if (entry.subscribers.size === 0) return
    const handle = this.scheduler.setTimeout(() => {
      entry.timer = null
      void this.runProbe(entry, false)
    }, delayMs)
    entry.timer = handle
  }

  private clearTimer(entry: MonitorEntry): void {
    if (entry.timer !== null) {
      this.scheduler.clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private cancelInFlight(entry: MonitorEntry): void {
    if (entry.activeExecId) {
      try {
        this.pool.cancelExec(entry.activeExecId)
      } catch {
        // Cancelling an already finished probe is harmless.
      }
      entry.activeExecId = null
    }
    if (entry.inFlightToken !== null) {
      entry.inFlightToken = null
      entry.probeSeq += 1
    }
  }

  private emitUpdate(entry: MonitorEntry): void {
    if (entry.subscribers.size === 0) return
    this.emit('update', entry.snapshot)
  }
}

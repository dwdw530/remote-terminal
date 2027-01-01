import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { join } from 'path'
import { app } from 'electron'
import { StringDecoder } from 'string_decoder'
import type { ClientChannel } from 'ssh2'
import type {
  TerminalCwdEvent,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalOpenInput,
  TerminalOpenResult
} from '@shared/types'
import { sshPool } from './pool'
import { stripTerminalSequences } from './ansi'
import { TerminalLogManager } from './logger'
import { TerminalInputLineTracker, recordCommandHistory } from '../efficiency/history'
import { getSettings } from '../store/settings'
import { listSessions, touchSessionLastUsed } from '../store/sessions'

export { stripTerminalSequences }

export const terminalLogManager = new TerminalLogManager({
  baseDir: () => {
    try {
      const configured = getSettings().terminalLogDir
      if (configured) return configured
    } catch {
      // Fall back to the default userData/logs directory.
    }
    return join(app.getPath('userData'), 'logs')
  }
})

const FLUSH_INTERVAL_MS = 12
const FLUSH_CHUNK_BYTES = 64 * 1024
/** Watermark thresholds from the xterm.js flow-control guide. */
const HIGH_WATERMARK_BYTES = 512 * 1024
const LOW_WATERMARK_BYTES = 100 * 1024
/** Per-terminal rolling output buffer kept in main for diagnostics and future AI tools. */
const MAX_RECENT_CHARS = 128 * 1024

interface ManagedTerminal {
  terminalId: string
  sessionId: string
  releaseConnection: () => void
  stream: ClientChannel
  decoder: StringDecoder
  pendingParts: string[]
  pendingBytes: number
  flushTimer?: NodeJS.Timeout
  inFlightBytes: number
  paused: boolean
  recentOutput: string
  oscCarry: string
  cwd: string | null
  inputTracker: TerminalInputLineTracker
  closed: boolean
  exitCode: number | null
  exitSignal: string | null
}

function clampDimension(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

export class TerminalManager extends EventEmitter {
  private terminals = new Map<string, ManagedTerminal>()

  constructor() {
    super()
    // Ensure lingering shell records settle cleanly when an underlying SSH connection drops.
    sshPool.on('state', (sessionId: string, state: string, message?: string) => {
      if (state !== 'disconnected') return
      for (const term of [...this.terminals.values()]) {
        if (term.sessionId === sessionId) {
          this.finalize(term, message || 'SSH 连接已断开')
        }
      }
    })
  }

  async open(input: TerminalOpenInput): Promise<TerminalOpenResult> {
    if (!input.sessionId || typeof input.sessionId !== 'string') {
      throw new Error('缺少会话 ID')
    }
    const cols = clampDimension(input.cols, 2, 500, 80)
    const rows = clampDimension(input.rows, 1, 200, 24)
    const termType =
      typeof input.term === 'string' && /^[a-zA-Z0-9._-]{1,40}$/.test(input.term)
        ? input.term
        : 'xterm-256color'

    const lease = await sshPool.acquireLease(input.sessionId)
    const client = lease.client
    let stream: ClientChannel
    try {
      const { promise: shellPromise, resolve: resolveShell, reject: rejectShell } =
        Promise.withResolvers<ClientChannel>()
      client.shell({ cols, rows, term: termType }, (err, ch) => {
        if (err) rejectShell(err)
        else resolveShell(ch)
      })
      stream = await shellPromise
    } catch (err) {
      lease.release()
      throw err instanceof Error ? err : new Error(String(err))
    }

    const terminalId = randomUUID()
    const managed: ManagedTerminal = {
      terminalId,
      sessionId: input.sessionId,
      releaseConnection: lease.release,
      stream,
      decoder: new StringDecoder('utf8'),
      pendingParts: [],
      pendingBytes: 0,
      inFlightBytes: 0,
      paused: false,
      recentOutput: '',
      oscCarry: '',
      cwd: null,
      inputTracker: new TerminalInputLineTracker(),
      closed: false,
      exitCode: null,
      exitSignal: null
    }
    this.terminals.set(terminalId, managed)

    const onChunk = (chunk: Buffer): void => {
      if (managed.closed || chunk.length === 0) return
      const text = managed.decoder.write(chunk)
      if (!text) return
      this.enqueueOutput(managed, text, chunk.length)
    }

    stream.on('data', onChunk)
    stream.stderr.on('data', onChunk)
    stream.on('exit', (code: number | null, signal?: string) => {
      managed.exitCode = code
      managed.exitSignal = signal ?? null
    })
    stream.on('close', (code?: number | null, signal?: string) => {
      if (typeof code === 'number') managed.exitCode = code
      if (code === null && typeof signal === 'string') {
        managed.exitCode = null
        managed.exitSignal = signal
      }
      this.finalize(managed)
    })
    stream.on('error', (err: Error) => {
      this.finalize(managed, err.message)
    })

    try {
      const settings = getSettings()
      if (settings.terminalLogEnabled) {
        const sessionName =
          listSessions().find((s) => s.id === input.sessionId)?.name ?? input.sessionId
        terminalLogManager.start({
          terminalId,
          sessionId: input.sessionId,
          sessionName,
          stripAnsi: settings.terminalLogStripAnsi
        })
      }
    } catch {
      // Logging failures must never prevent a terminal from opening.
    }

    // A user-opened interactive terminal (including new panes on an existing
    // connection) counts as a successful use. Persistence failures are non-fatal.
    try {
      touchSessionLastUsed(input.sessionId)
    } catch {
      // Recording last-used time must never fail an opened terminal.
    }

    return {
      terminalId,
      sessionId: input.sessionId,
      negotiated: sshPool.negotiated(input.sessionId) ?? undefined
    }
  }

  write(terminalId: string, data: string): void {
    const term = this.terminals.get(terminalId)
    if (!term || term.closed || !data) return
    try {
      const submitted = term.inputTracker.processInput(data, term.recentOutput)
      for (const command of submitted) {
        try {
          recordCommandHistory(term.sessionId, command)
        } catch {
          // History persistence is best-effort; never block terminal input.
        }
      }
    } catch {
      // Input tracking must never break terminal writes.
    }
    try {
      term.stream.write(data)
    } catch {
      // Ignore writes racing with channel teardown; close handler notifies renderer.
    }
  }

  /** Returns the SSH session bound to an active terminal, if still open. */
  getTerminalSessionId(terminalId: string): string | null {
    const term = this.terminals.get(terminalId)
    if (!term || term.closed) return null
    return term.sessionId
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const term = this.terminals.get(terminalId)
    if (!term || term.closed) return
    const safeCols = clampDimension(cols, 2, 500, 80)
    const safeRows = clampDimension(rows, 1, 200, 24)
    try {
      // ssh2 ClientChannel.setWindow signature is (rows, cols, height, width).
      term.stream.setWindow(safeRows, safeCols, 0, 0)
    } catch {
      // Channel may already be closing.
    }
  }

  ack(terminalId: string, bytes: number): void {
    const term = this.terminals.get(terminalId)
    if (!term || term.closed || !Number.isFinite(bytes) || bytes <= 0) return
    term.inFlightBytes = Math.max(0, term.inFlightBytes - Math.floor(bytes))
    if (term.paused && term.inFlightBytes <= LOW_WATERMARK_BYTES) {
      term.paused = false
      try {
        term.stream.resume()
      } catch {
        // Ignore if stream closed.
      }
    }
  }

  close(terminalId: string): void {
    const term = this.terminals.get(terminalId)
    if (!term) return
    try {
      term.stream.end()
      term.stream.close()
    } catch {
      // Ignore teardown errors.
    }
    this.finalize(term, '终端已关闭')
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) {
      this.close(id)
    }
  }

  listTerminalIds(sessionId: string): string[] {
    const ids: string[] = []
    for (const term of this.terminals.values()) {
      if (term.sessionId === sessionId && !term.closed) ids.push(term.terminalId)
    }
    return ids
  }

  readBuffer(terminalId: string, maxChars = 16_384): string {
    const term = this.terminals.get(terminalId)
    if (!term) return ''
    const limit = clampDimension(maxChars, 256, MAX_RECENT_CHARS, 16_384)
    return term.recentOutput.length > limit
      ? term.recentOutput.slice(-limit)
      : term.recentOutput
  }

  /**
   * Returns the recent output with terminal escape sequences (CSI/OSC/DCS/APC,
   * charset switches, control chars) stripped, suitable for feeding an AI model.
   */
  readCleanBuffer(terminalId: string, maxChars = 16_384): string {
    return stripTerminalSequences(this.readBuffer(terminalId, maxChars))
  }

  /** Parses OSC 7 (file://host/path) sequences out of terminal output and emits the current directory. */
  private scanOsc7(term: ManagedTerminal, text: string): void {
    let buf = term.oscCarry + text
    const maxCarry = 4096
    while (true) {
      const start = buf.indexOf('\x1b]7;')
      if (start === -1) {
        term.oscCarry = buf.slice(-8)
        break
      }
      const terminator = buf.indexOf('\x07', start + 4)
      const st = buf.indexOf('\x1b\\', start + 4)
      let end = -1
      let next = -1
      if (terminator !== -1 && (st === -1 || terminator < st)) {
        end = terminator
        next = terminator + 1
      } else if (st !== -1) {
        end = st
        next = st + 2
      }
      if (end === -1) {
        term.oscCarry = buf.length - start > maxCarry ? '' : buf.slice(start)
        break
      }
      const payload = buf.slice(start + 4, end)
      const match = /^file:\/\/[^/]*(\/.*)$/.exec(payload)
      if (match) {
        const decoded = this.decodeOscPath(match[1])
        if (decoded && decoded !== term.cwd) {
          term.cwd = decoded
          const event: TerminalCwdEvent = {
            terminalId: term.terminalId,
            sessionId: term.sessionId,
            path: decoded
          }
          this.emit('cwd', event)
        }
      }
      buf = buf.slice(next)
    }
  }

  private decodeOscPath(raw: string): string | null {
    try {
      const decoded = decodeURIComponent(raw)
      if (!decoded.startsWith('/') || decoded.includes('\0')) return null
      return decoded
    } catch {
      return null
    }
  }

  private enqueueOutput(term: ManagedTerminal, text: string, bytes: number): void {
    this.scanOsc7(term, text)
    term.pendingParts.push(text)
    term.pendingBytes += bytes
    this.appendRecent(term, text)
    try {
      terminalLogManager.append(term.terminalId, text)
    } catch {
      // Logging must never interrupt terminal output.
    }

    if (term.pendingBytes >= FLUSH_CHUNK_BYTES) {
      this.flush(term)
    } else if (!term.flushTimer) {
      term.flushTimer = setTimeout(() => {
        term.flushTimer = undefined
        this.flush(term)
      }, FLUSH_INTERVAL_MS)
    }
  }

  private appendRecent(term: ManagedTerminal, text: string): void {
    term.recentOutput += text
    if (term.recentOutput.length > MAX_RECENT_CHARS) {
      term.recentOutput = term.recentOutput.slice(-MAX_RECENT_CHARS)
    }
  }

  private flush(term: ManagedTerminal): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer)
      term.flushTimer = undefined
    }
    if (term.pendingParts.length === 0) return

    const data = term.pendingParts.length === 1 ? term.pendingParts[0] : term.pendingParts.join('')
    const bytes = term.pendingBytes
    term.pendingParts = []
    term.pendingBytes = 0

    term.inFlightBytes += bytes
    if (!term.paused && term.inFlightBytes >= HIGH_WATERMARK_BYTES) {
      term.paused = true
      try {
        term.stream.pause()
      } catch {
        // Ignore if stream is already ending.
      }
    }

    const event: TerminalDataEvent = {
      terminalId: term.terminalId,
      data,
      bytes
    }
    this.emit('data', event)
  }

  private finalize(term: ManagedTerminal, reason?: string): void {
    if (term.closed) return
    term.closed = true

    const tail = term.decoder.end()
    if (tail) {
      this.scanOsc7(term, tail)
      term.pendingParts.push(tail)
      term.pendingBytes += Buffer.byteLength(tail, 'utf8')
      this.appendRecent(term, tail)
      try {
        terminalLogManager.append(term.terminalId, tail)
      } catch {
        // Logging must never interrupt terminal teardown.
      }
    }
    this.flush(term)

    try {
      terminalLogManager.stop(term.terminalId)
    } catch {
      // Logging failures must never prevent terminal cleanup.
    }

    this.terminals.delete(term.terminalId)
    term.releaseConnection()

    const event: TerminalExitEvent = {
      terminalId: term.terminalId,
      sessionId: term.sessionId,
      code: term.exitCode,
      signal: term.exitSignal,
      reason
    }
    this.emit('exit', event)
  }
}

/**
 * Removes ANSI/VT escape sequences and control characters from terminal output,
 * keeping plain text and line breaks. Re-exported from ./ansi for callers.
 */
export const terminalManager = new TerminalManager()

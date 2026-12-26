import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import type { TerminalLogState } from '@shared/types'
import { sanitizeLocalSegment } from '../sftp/paths.ts'
import { stripTerminalSequences } from './ansi.ts'

export interface TerminalLogManagerOptions {
  baseDir?: string | (() => string)
  now?: () => Date
}

export interface TerminalLogStartOptions {
  terminalId: string
  sessionId: string
  sessionName: string
  dir?: string
  stripAnsi?: boolean
}

interface LogEntry {
  state: TerminalLogState
  stream: fs.WriteStream | null
  lastChar: string
  done: Promise<void>
  resolveDone: () => void
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Builds a Windows-safe log filename: <session>_<YYYYMMDD-HHmmss>_<terminalId6>.log */
export function buildLogFileName(
  sessionName: string,
  now: Date = new Date(),
  terminalId = ''
): string {
  const safeSession = sanitizeLocalSegment(sessionName || 'session')
  const stamp =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-` +
    `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  const idPart = sanitizeLocalSegment(String(terminalId).slice(0, 6) || 'term')
  return `${safeSession}_${stamp}_${idPart}.log`
}

export class TerminalLogManager extends EventEmitter {
  private readonly baseDir: string | (() => string)
  private readonly now: () => Date
  private entries = new Map<string, LogEntry>()
  private knownLogFiles = new Set<string>()

  constructor(options: TerminalLogManagerOptions = {}) {
    super()
    this.baseDir = options.baseDir ?? ''
    this.now = options.now ?? (() => new Date())
  }

  private resolveBaseDir(): string {
    if (typeof this.baseDir === 'function') return this.baseDir()
    if (this.baseDir) return this.baseDir
    return process.cwd()
  }

  private emitState(state: TerminalLogState): void {
    this.emit('state', { ...state })
  }

  private makeEntry(initial: TerminalLogState): LogEntry {
    let resolveDone: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    return { state: initial, stream: null, lastChar: '\n', done, resolveDone }
  }

  start(options: TerminalLogStartOptions): TerminalLogState {
    const existing = this.entries.get(options.terminalId)
    if (existing && existing.state.recording) return { ...existing.state }

    const startedAt = this.now().getTime()
    const state: TerminalLogState = {
      terminalId: options.terminalId,
      sessionId: options.sessionId,
      recording: false,
      filePath: null,
      bytesWritten: 0,
      stripAnsi: options.stripAnsi !== false,
      startedAt,
      error: null
    }
    const entry = this.makeEntry(state)
    this.entries.set(options.terminalId, entry)

    try {
      const dir = path.resolve(options.dir || this.resolveBaseDir())
      fs.mkdirSync(dir, { recursive: true })
      const filePath = path.resolve(
        dir,
        buildLogFileName(options.sessionName, this.now(), options.terminalId)
      )
      state.filePath = filePath
      this.knownLogFiles.add(filePath)

      const stream = fs.createWriteStream(filePath, { flags: 'a', encoding: 'utf8' })
      entry.stream = stream
      stream.on('error', (err: Error) => {
        this.handleStreamFailure(entry, err)
      })
      stream.on('close', () => entry.resolveDone())
      stream.on('finish', () => entry.resolveDone())

      state.recording = true
      stream.write(
        `=== Remote Terminal Log Started: ${this.now().toISOString()} | Session: ${options.sessionName} ===\n`
      )
      entry.lastChar = '\n'
      this.emitState(state)
      return { ...state }
    } catch (err) {
      state.recording = false
      state.error = err instanceof Error ? err.message : String(err)
      entry.resolveDone()
      this.emitState(state)
      return { ...state }
    }
  }

  append(terminalId: string, rawText: string): void {
    const entry = this.entries.get(terminalId)
    if (!entry || !entry.state.recording || !entry.stream || !rawText) return
    try {
      let text = entry.state.stripAnsi ? stripTerminalSequences(rawText) : rawText
      // Normalize line endings and drop lone CR overwrite noise.
      text = text.replace(/\r\n/g, '\n').replace(/\r/g, '')
      if (!text) return
      const bytes = Buffer.byteLength(text, 'utf8')
      entry.state.bytesWritten += bytes
      entry.lastChar = text.slice(-1)
      entry.stream.write(text)
    } catch (err) {
      this.handleStreamFailure(entry, err instanceof Error ? err : new Error(String(err)))
    }
  }

  stop(terminalId: string): TerminalLogState | null {
    const entry = this.entries.get(terminalId)
    if (!entry) return null
    if (!entry.state.recording) return { ...entry.state }
    const stream = entry.stream
    entry.state.recording = false
    if (stream && !stream.destroyed && !stream.writableEnded) {
      try {
        const prefix = entry.lastChar === '\n' ? '' : '\n'
        stream.end(`${prefix}=== Remote Terminal Log Ended: ${this.now().toISOString()} ===\n`)
      } catch (err) {
        entry.state.error = err instanceof Error ? err.message : String(err)
        entry.resolveDone()
      }
    } else {
      entry.resolveDone()
    }
    entry.stream = null
    this.emitState(entry.state)
    return { ...entry.state }
  }

  async closeAll(): Promise<void> {
    const pending: Promise<void>[] = []
    for (const entry of [...this.entries.values()]) {
      if (entry.state.recording) this.stop(entry.state.terminalId)
      pending.push(entry.done)
    }
    await Promise.allSettled(pending)
  }

  getState(terminalId: string): TerminalLogState | null {
    const entry = this.entries.get(terminalId)
    return entry ? { ...entry.state } : null
  }

  /** True when the path was created/registered by this process for a terminal log. */
  isKnownLogFile(filePath: string): boolean {
    if (typeof filePath !== 'string' || !filePath) return false
    return this.knownLogFiles.has(path.resolve(filePath))
  }

  /**
   * Opens the containing folder for a registered log file only. Arbitrary renderer
   * supplied paths are rejected.
   */
  openLogDir(filePath: string, opener: (targetPath: string) => void): boolean {
    if (!this.isKnownLogFile(filePath)) return false
    const resolved = path.resolve(filePath)
    if (!fs.existsSync(resolved)) return false
    opener(resolved)
    return true
  }

  private handleStreamFailure(entry: LogEntry, err: Error): void {
    if (entry.state.error && !entry.state.recording) {
      entry.resolveDone()
      return
    }
    entry.state.error = err.message || String(err)
    entry.state.recording = false
    const stream = entry.stream
    entry.stream = null
    if (stream) {
      try {
        stream.destroy()
      } catch {
        // Ignore teardown failures; the log failure must never crash the app.
      }
    }
    entry.resolveDone()
    this.emitState(entry.state)
  }
}

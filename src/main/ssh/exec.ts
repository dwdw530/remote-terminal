import type { ClientChannel } from 'ssh2'
import type { ExecResult } from '@shared/types'

export interface ExecOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}

export const DEFAULT_EXEC_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Runs a non-interactive command on an existing ssh2 connection.
 * Always resolves with a structured result (exit code, streams, truncation/timeout flags)
 * instead of throwing, except for caller/programming errors.
 */
export function execOnChannel(
  stream: ClientChannel,
  options: ExecOptions = {}
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  const { promise, resolve } = Promise.withResolvers<ExecResult>()
  ;(() => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timedOut = false
    let cancelled = false
    let settled = false
    let exitCode: number | null = null
    let exitSignal: string | null = null

    let timer: NodeJS.Timeout | undefined
    const cleanup = (): void => {
      clearTimeout(timer)
      if (options.signal) options.signal.removeEventListener('abort', onAbort)
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode,
        signal: exitSignal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        timedOut,
        cancelled
      })
    }

    const append = (target: Buffer[], kind: 'stdout' | 'stderr', chunk: Buffer): void => {
      const used = kind === 'stdout' ? stdoutBytes : stderrBytes
      const remaining = maxOutputBytes - used
      if (remaining <= 0) {
        truncated = true
        return
      }
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining))
        truncated = true
        if (kind === 'stdout') stdoutBytes += remaining
        else stderrBytes += remaining
        return
      }
      target.push(chunk)
      if (kind === 'stdout') stdoutBytes += chunk.length
      else stderrBytes += chunk.length
    }

    const stop = (reason: 'timeout' | 'cancel'): void => {
      if (settled) return
      if (reason === 'timeout') timedOut = true
      else cancelled = true
      try {
        stream.signal('TERM')
      } catch {
        // Not every SSH server supports channel signals.
      }
      try {
        stream.close()
      } catch {
        // The channel may already be closed; the close handler will finish.
      }
      // Give ssh2 a short chance to emit close with the exit code, then settle anyway.
      setTimeout(finish, 200)
    }

    const onAbort = (): void => stop('cancel')

    stream.on('data', (chunk: Buffer) => append(stdoutChunks, 'stdout', chunk))
    stream.stderr.on('data', (chunk: Buffer) => append(stderrChunks, 'stderr', chunk))
    stream.on('exit', (code: number | null, signal?: string) => {
      exitCode = code
      exitSignal = signal ?? null
    })
    stream.on('close', (code?: number | null, signal?: string) => {
      if (typeof code === 'number') exitCode = code
      if (code === null && typeof signal === 'string') {
        exitCode = null
        exitSignal = signal
      }
      finish()
    })
    stream.on('error', (err: Error) => {
      if (err.message) append(stderrChunks, 'stderr', Buffer.from(err.message))
      finish()
    })

    if (timeoutMs > 0) {
      timer = setTimeout(() => stop('timeout'), timeoutMs)
    }
    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })()
  return promise
}

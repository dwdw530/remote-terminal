import type { RawCompareEntry } from './compareClassify.ts'

export type CompareAbortReason = 'cancelled' | 'target-invalid'

export class CompareAbortedError extends Error {
  readonly reason: CompareAbortReason
  constructor(reason: CompareAbortReason) {
    super(reason === 'cancelled' ? '比较已取消' : '目标已失效，请重新连接并核对两侧目录')
    this.name = 'CompareAbortedError'
    this.reason = reason
  }
}

export class CompareTimeoutError extends Error {
  constructor() {
    super('读取超时')
    this.name = 'CompareTimeoutError'
  }
}

export function abortErrorFor(signal: AbortSignal): CompareAbortedError {
  return new CompareAbortedError(signal.reason === 'cancelled' ? 'cancelled' : 'target-invalid')
}

export function throwIfCompareAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortErrorFor(signal)
}

/**
 * Races an SFTP/filesystem callback promise against cancellation and the
 * per-request/overall deadline. The loser stays handled so late callbacks never
 * surface as unhandled rejections.
 */
export function withCompareLimit<T>(
  promise: Promise<T>,
  options: { signal: AbortSignal; requestTimeoutMs: number; deadline: number }
): Promise<T> {
  const { signal, requestTimeoutMs, deadline } = options
  throwIfCompareAborted(signal)
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    promise.catch(() => undefined)
    return Promise.reject(new CompareTimeoutError())
  }
  const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, remaining))
  const { promise: result, resolve, reject } = Promise.withResolvers<T>()
  let settled = false
  const finish = (fn: () => void): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    fn()
  }
  const timer = setTimeout(() => {
    finish(() => reject(new CompareTimeoutError()))
  }, timeoutMs)
  const onAbort = (): void => {
    finish(() => reject(abortErrorFor(signal)))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  promise.then(
    (value) => finish(() => resolve(value)),
    (error) => finish(() => reject(error))
  )
  return result
}

/** Runs async per-entry work with a bounded number of simultaneous requests. */
export async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      throwIfCompareAborted(signal)
      const index = next
      if (index >= items.length) return
      next += 1
      await worker(items[index], index)
    }
  })
  await Promise.all(workers)
}

export type DirReadFailureReason = 'limit-entries' | 'timeout' | 'unreadable' | 'changed'

export interface CompareEntryBudget {
  rawEntries: number
  maxRawEntries: number
}

export interface CompareReadOptions {
  signal: AbortSignal
  deadline: number
  requestTimeoutMs: number
  budget: CompareEntryBudget
}

export interface DirReadOutcome {
  complete: boolean
  entries: RawCompareEntry[]
  reason?: DirReadFailureReason
}

/**
 * Serializes terminal font-size updates coming from Ctrl+wheel and from the
 * explicit appearance controls. Wheel input changes a cumulative target and
 * coalesces bursts into at most one in-flight write plus one pending latest
 * value; explicit selections clear queued wheel work and stay last.
 */
export type TerminalFontWriteResult = { ok: true } | { ok: false; error: string }

export interface TerminalFontCoordinatorTimers {
  setTimer(callback: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export interface TerminalFontSizeCoordinatorOptions {
  initialUnits: number
  minUnits: number
  maxUnits: number
  intervalMs?: number
  write: (units: number) => Promise<TerminalFontWriteResult>
  onError: (error: string) => void
  timers?: TerminalFontCoordinatorTimers
}

export const TERMINAL_FONT_SYNC_INTERVAL_MS = 90

interface PendingWrite {
  units: number
  explicit: boolean
  waiters: Array<(result: TerminalFontWriteResult) => void>
}

const DEFAULT_TIMERS: TerminalFontCoordinatorTimers = {
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as number)
}

export class TerminalFontSizeCoordinator {
  private readonly minUnits: number
  private readonly maxUnits: number
  private readonly intervalMs: number
  private readonly write: (units: number) => Promise<TerminalFontWriteResult>
  private readonly onError: (error: string) => void
  private readonly timers: TerminalFontCoordinatorTimers

  private confirmedUnits: number
  private desiredUnits: number
  private inFlight: { units: number } | null = null
  private pending: PendingWrite | null = null
  private timer: unknown = null
  private pendingDue = false
  private disposed = false

  constructor(options: TerminalFontSizeCoordinatorOptions) {
    this.minUnits = options.minUnits
    this.maxUnits = options.maxUnits
    this.intervalMs = options.intervalMs ?? TERMINAL_FONT_SYNC_INTERVAL_MS
    this.write = options.write
    this.onError = options.onError
    this.timers = options.timers ?? DEFAULT_TIMERS
    const initial = this.clamp(options.initialUnits)
    this.confirmedUnits = initial
    this.desiredUnits = initial
  }

  /** Applies one or more wheel notches; returns whether the target changed. */
  adjustSteps(steps: number): boolean {
    if (this.disposed) return false
    const delta = Math.trunc(steps)
    if (!Number.isFinite(delta) || delta === 0) return false
    const next = this.clamp(this.desiredUnits + delta)
    if (next === this.desiredUnits) return false
    this.desiredUnits = next

    // A later wheel action supersedes a still-queued explicit target.
    if (this.pending?.explicit) {
      const superseded = this.pending
      this.pending = null
      for (const waiter of superseded.waiters) waiter({ ok: true })
    }

    if (this.inFlight || this.timer !== null) {
      if (this.pending) this.pending.units = next
      else this.pending = { units: next, explicit: false, waiters: [] }
      if (this.timer === null && !this.pendingDue) {
        this.timer = this.timers.setTimer(() => {
          this.timer = null
          if (this.inFlight) this.pendingDue = true
          else this.flushNext()
        }, this.intervalMs)
      }
      return true
    }

    if (this.pending) {
      this.pending.units = next
      this.flushNext()
      return true
    }
    this.submit(next, [])
    return true
  }

  /**
   * Explicit appearance control / reset. Clears queued wheel work, waits for
   * an in-flight wheel write, then saves this value as the latest user action.
   */
  setExplicitUnits(units: number): Promise<TerminalFontWriteResult> {
    if (this.disposed) {
      return Promise.resolve({ ok: false, error: '外观同步已关闭' })
    }
    const target = this.clamp(units)
    this.clearTimer()
    this.pendingDue = false
    this.desiredUnits = target

    const waiters: PendingWrite['waiters'] = []
    if (this.pending) {
      if (this.pending.explicit) waiters.push(...this.pending.waiters)
      else for (const waiter of this.pending.waiters) waiter({ ok: true })
      this.pending = null
    }

    const { promise, resolve } = Promise.withResolvers<TerminalFontWriteResult>()
    waiters.push(resolve)
    if (this.inFlight) {
      this.pending = { units: target, explicit: true, waiters }
      return promise
    }
    if (this.confirmedUnits === target) {
      for (const waiter of waiters) waiter({ ok: true })
      return promise
    }
    this.submit(target, waiters)
    return promise
  }

  /** Records the authoritative appearance snapshot received from the main process. */
  syncConfirmed(units: number): void {
    if (this.disposed) return
    const normalized = this.clamp(units)
    this.confirmedUnits = normalized
    if (!this.inFlight && this.timer === null && !this.pending) {
      this.desiredUnits = normalized
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    this.pendingDue = false
    const pending = this.pending
    this.pending = null
    if (pending) {
      for (const waiter of pending.waiters) {
        waiter({ ok: false, error: '外观同步已关闭' })
      }
    }
  }

  private clamp(units: number): number {
    const normalized = Math.round(units)
    if (!Number.isFinite(normalized)) return this.minUnits
    return Math.min(this.maxUnits, Math.max(this.minUnits, normalized))
  }

  private submit(units: number, waiters: PendingWrite['waiters']): void {
    this.inFlight = { units }
    let promise: Promise<TerminalFontWriteResult>
    try {
      promise = this.write(units)
    } catch (error) {
      promise = Promise.resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    promise.then(
      (result) => this.handleResult(units, waiters, result),
      (error) =>
        this.handleResult(units, waiters, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        })
    )
  }

  private handleResult(
    units: number,
    waiters: PendingWrite['waiters'],
    result: TerminalFontWriteResult
  ): void {
    if (!this.inFlight || this.inFlight.units !== units) return
    this.inFlight = null
    if (this.disposed) {
      for (const waiter of waiters) waiter(result)
      return
    }

    if (result.ok) {
      this.confirmedUnits = units
      for (const waiter of waiters) waiter(result)
      if (this.desiredUnits !== units && !this.pending) {
        this.pending = { units: this.desiredUnits, explicit: false, waiters: [] }
      }
      this.flushNext()
      return
    }

    this.onError(result.error)
    for (const waiter of waiters) waiter(result)
    this.clearTimer()
    this.pendingDue = false
    this.desiredUnits = this.confirmedUnits
    if (this.pending) {
      if (this.pending.explicit) {
        // Keep the newer explicit action; it is not an automatic retry.
        this.desiredUnits = this.pending.units
      } else {
        const dropped = this.pending
        this.pending = null
        for (const waiter of dropped.waiters) waiter(result)
      }
    }
    this.flushNext()
  }

  private flushNext(): void {
    if (this.disposed || this.inFlight) return
    if (!this.pending) return
    if (!this.pendingDue && this.timer !== null) return
    this.clearTimer()
    this.pendingDue = false
    const job = this.pending
    this.pending = null
    if (job.units === this.confirmedUnits) {
      for (const waiter of job.waiters) waiter({ ok: true })
      return
    }
    this.submit(job.units, job.waiters)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.timers.clearTimer(this.timer)
      this.timer = null
    }
  }
}

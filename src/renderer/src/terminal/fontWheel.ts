/**
 * Pure normalization for Ctrl+wheel gestures over an SSH terminal.
 *
 * Values mirror APPEARANCE_LIMITS.terminalFontSize and
 * DEFAULT_APPEARANCE_SETTINGS.terminalFontSize in src/shared/appearance.ts;
 * the unit tests assert the two stay in sync.
 */
export const TERMINAL_FONT_WHEEL_MIN = 10
export const TERMINAL_FONT_WHEEL_MAX = 24
export const TERMINAL_FONT_WHEEL_STEP = 0.5
export const TERMINAL_FONT_WHEEL_DEFAULT = 13.5
export const TERMINAL_FONT_WHEEL_PIXEL_THRESHOLD = 40
export const TERMINAL_FONT_WHEEL_IDLE_MS = 600

export interface TerminalWheelLike {
  deltaX?: number
  deltaY: number
  deltaMode?: number
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey: boolean
}

export interface TerminalWheelResult {
  /** True when the gesture belongs to font zooming and must be consumed. */
  handled: boolean
  /** Positive zooms in, negative zooms out, zero means still accumulating. */
  steps: number
}

export function terminalFontUnits(size: number): number {
  return Math.round(size / TERMINAL_FONT_WHEEL_STEP)
}

export function terminalFontSizeFromUnits(units: number): number {
  return Number((units * TERMINAL_FONT_WHEEL_STEP).toFixed(2))
}

export function clampTerminalFontUnits(units: number): number {
  const min = terminalFontUnits(TERMINAL_FONT_WHEEL_MIN)
  const max = terminalFontUnits(TERMINAL_FONT_WHEEL_MAX)
  const normalized = Math.round(units)
  if (!Number.isFinite(normalized)) return min
  return Math.min(max, Math.max(min, normalized))
}

const DOM_DELTA_LINE = 1
const DOM_DELTA_PAGE = 2

/**
 * Accumulates wheel deltas per terminal so trackpads with tiny pixel deltas
 * still produce discrete half-pixel steps. Large classic wheel events produce
 * exactly one step regardless of magnitude; line/page events produce one step
 * per valid vertical event. Direction changes, Ctrl release and long pauses
 * discard any leftover partial delta.
 */
export class TerminalWheelAccumulator {
  private readonly pixelThreshold: number
  private readonly idleMs: number
  private remainder = 0
  private lastDirection = 0
  private lastAt = Number.NEGATIVE_INFINITY

  constructor(
    pixelThreshold = TERMINAL_FONT_WHEEL_PIXEL_THRESHOLD,
    idleMs = TERMINAL_FONT_WHEEL_IDLE_MS
  ) {
    this.pixelThreshold = pixelThreshold
    this.idleMs = idleMs
  }

  reset(): void {
    this.remainder = 0
    this.lastDirection = 0
    this.lastAt = Number.NEGATIVE_INFINITY
  }

  feed(event: TerminalWheelLike, now = Date.now()): TerminalWheelResult {
    const modifiersValid =
      event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
    if (!modifiersValid) {
      this.reset()
      return { handled: false, steps: 0 }
    }
    const deltaY = event.deltaY
    const deltaX = event.deltaX ?? 0
    if (
      !Number.isFinite(deltaY) ||
      deltaY === 0 ||
      !Number.isFinite(deltaX) ||
      Math.abs(deltaX) > Math.abs(deltaY)
    ) {
      this.reset()
      return { handled: false, steps: 0 }
    }
    if (now - this.lastAt > this.idleMs) {
      this.remainder = 0
      this.lastDirection = 0
    }
    this.lastAt = now

    const direction = deltaY < 0 ? 1 : -1
    const mode = event.deltaMode ?? 0
    if (mode === DOM_DELTA_LINE || mode === DOM_DELTA_PAGE) {
      this.remainder = 0
      this.lastDirection = direction
      return { handled: true, steps: direction }
    }

    if (this.lastDirection !== 0 && direction !== this.lastDirection) {
      this.remainder = 0
    }
    this.lastDirection = direction

    if (Math.abs(deltaY) >= this.pixelThreshold) {
      this.remainder = 0
      return { handled: true, steps: direction }
    }
    this.remainder += deltaY
    if (Math.abs(this.remainder) >= this.pixelThreshold) {
      const steps = this.remainder < 0 ? 1 : -1
      this.remainder -= Math.sign(this.remainder) * this.pixelThreshold
      if (Math.abs(this.remainder) < 1e-9) this.remainder = 0
      return { handled: true, steps }
    }
    return { handled: true, steps: 0 }
  }
}

export const SFTP_SPLIT_STORAGE_KEY = 'rt:sftp-split-ratio'
export const SFTP_SPLIT_DEFAULT = 0.5
export const SFTP_SPLIT_STEP = 8
export const SFTP_SPLIT_DIVIDER = 8
export const SFTP_SPLIT_MIN_WIDTH = 160
export const SFTP_SPLIT_MAX_MIN_WIDTH = 240

type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface SftpSplitMetrics {
  /** False before the container has been measured with a usable width. */
  measured: boolean
  containerWidth: number
  /** Width left for both panes after removing the 8px divider. */
  available: number
  min: number
  max: number
  resizable: boolean
}

export interface SftpSplitWidths {
  metrics: SftpSplitMetrics
  left: number
  right: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Only finite ratios strictly between 0 and 1 are accepted; anything else is the default. */
export function clampSftpSplitRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SFTP_SPLIT_DEFAULT
  if (value <= 0 || value >= 1) return SFTP_SPLIT_DEFAULT
  return value
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** Reads the persisted local/remote split ratio; corrupt or blocked storage falls back to 0.5. */
export function readSftpSplitRatio(storage: StorageLike | null = defaultStorage()): number {
  if (!storage) return SFTP_SPLIT_DEFAULT
  try {
    const raw = storage.getItem(SFTP_SPLIT_STORAGE_KEY)
    if (!raw) return SFTP_SPLIT_DEFAULT
    return clampSftpSplitRatio(JSON.parse(raw))
  } catch {
    return SFTP_SPLIT_DEFAULT
  }
}

/** Best-effort persistence; an unavailable storage never blocks dragging. */
export function writeSftpSplitRatio(
  ratio: number,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(SFTP_SPLIT_STORAGE_KEY, JSON.stringify(clampSftpSplitRatio(ratio)))
  } catch {
    // Storage may be unavailable or full; ratio persistence is best-effort.
  }
}

/** Dynamic minimum/maximum local width for a measured split container. */
export function sftpSplitMetrics(containerWidth: number): SftpSplitMetrics {
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { measured: false, containerWidth: 0, available: 0, min: 0, max: 0, resizable: false }
  }
  const width = Math.floor(containerWidth)
  const available = Math.max(0, width - SFTP_SPLIT_DIVIDER)
  const half = Math.floor(available / 2)
  const min = Math.min(
    half,
    clamp(Math.floor(0.4 * available), SFTP_SPLIT_MIN_WIDTH, SFTP_SPLIT_MAX_MIN_WIDTH)
  )
  const max = available - min
  const range = available - 2 * min
  // Below 1px of travel there is nothing to drag; keep both panes equal and disable the handle.
  const resizable = available > 0 && range >= 1 && min > 0 && max < available
  return { measured: true, containerWidth: width, available, min, max, resizable }
}

/**
 * Resolves the displayed widths from a measured container and a desired ratio.
 * The right pane absorbs the remainder so the two panes never overflow the available width.
 */
export function resolveSftpSplit(containerWidth: number, preferredRatio: number): SftpSplitWidths {
  const metrics = sftpSplitMetrics(containerWidth)
  if (!metrics.measured) return { metrics, left: 0, right: 0 }
  const { available, min, max } = metrics
  if (!metrics.resizable) {
    const left = Math.floor(available / 2)
    return { metrics, left, right: available - left }
  }
  const ratio = clampSftpSplitRatio(preferredRatio)
  const left = clamp(Math.round(available * ratio), min, max)
  return { metrics, left, right: available - left }
}

/** Clamps a preview/pixel local width into the measured bounds; right absorbs the remainder. */
export function sftpSplitWidthsForLeft(
  metrics: SftpSplitMetrics,
  left: number
): { left: number; right: number } {
  if (!metrics.measured) return { left: 0, right: 0 }
  if (!metrics.resizable) {
    const equal = Math.floor(metrics.available / 2)
    return { left: equal, right: metrics.available - equal }
  }
  const clamped = Math.round(
    clamp(Number.isFinite(left) ? left : metrics.min, metrics.min, metrics.max)
  )
  return { left: clamped, right: metrics.available - clamped }
}

/**
 * Arrow keys move the boundary 8px in screen direction. Returns the clamped local width;
 * callers compare it with the current width and skip persistence when it did not move.
 */
export function nextSftpSplitLeftForKey(
  currentLeft: number,
  key: string,
  metrics: SftpSplitMetrics
): number | null {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null
  if (!metrics.measured || !metrics.resizable) return null
  const base = Number.isFinite(currentLeft) ? currentLeft : metrics.min
  const next = base + (key === 'ArrowRight' ? SFTP_SPLIT_STEP : -SFTP_SPLIT_STEP)
  return Math.round(clamp(next, metrics.min, metrics.max))
}

/** Converts a committed local width back into a valid ratio, or null when it cannot be stored. */
export function sftpSplitRatioForLeft(metrics: SftpSplitMetrics, left: number): number | null {
  if (!metrics.measured || !metrics.resizable || !Number.isFinite(left)) return null
  if (metrics.available <= 0) return null
  const ratio = left / metrics.available
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null
  return ratio
}

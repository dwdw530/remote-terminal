export const SFTP_HEIGHT_STORAGE_KEY = 'rt:sftp-height'
export const SFTP_HEIGHT_DEFAULT = 420
export const SFTP_HEIGHT_STEP = 8
export const SFTP_RESIZER_HEIGHT = 8
export const SFTP_TERMINAL_MIN_HEIGHT = 160
export const SFTP_HEIGHT_LIMITS = { min: 140, max: 900 }

export interface SftpLayoutInput {
  /** Height of the central workspace column (header + stage + drawers + status bar). */
  columnHeight: number
  /** Combined height of the header, status bar and any other open drawers. */
  otherHeight: number
  /** Minimum terminal stage height to preserve; defaults to the original 160px. */
  minTerminalHeight?: number
}

type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Clamps a persisted desired height into the drawer's absolute bounds; invalid values fall back to the default. */
export function clampSftpHeightPref(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SFTP_HEIGHT_DEFAULT
  return Math.round(clamp(value, SFTP_HEIGHT_LIMITS.min, SFTP_HEIGHT_LIMITS.max))
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** Reads the persisted desired height; storage failures or corrupt JSON return the default. */
export function readSftpHeight(storage: StorageLike | null = defaultStorage()): number {
  if (!storage) return SFTP_HEIGHT_DEFAULT
  try {
    const raw = storage.getItem(SFTP_HEIGHT_STORAGE_KEY)
    if (!raw) return SFTP_HEIGHT_DEFAULT
    return clampSftpHeightPref(JSON.parse(raw))
  } catch {
    return SFTP_HEIGHT_DEFAULT
  }
}

/** Best-effort persistence; an unavailable storage never blocks dragging. */
export function writeSftpHeight(height: number, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(SFTP_HEIGHT_STORAGE_KEY, JSON.stringify(clampSftpHeightPref(height)))
  } catch {
    // Storage may be unavailable or full; height persistence is best-effort.
  }
}

/**
 * Dynamic drag/keyboard range for the SFTP drawer. The central column minus the
 * header, status bar, divider and other open drawers is shared between the
 * terminal stage and this drawer; the terminal keeps its minimum whenever the
 * remaining space allows it, and the drawer keeps its own minimum otherwise.
 */
export function sftpDrawerLimits(input: SftpLayoutInput): { min: number; max: number } {
  const columnHeight =
    Number.isFinite(input.columnHeight) && input.columnHeight > 0 ? input.columnHeight : 0
  if (columnHeight === 0) {
    return { min: SFTP_HEIGHT_LIMITS.min, max: SFTP_HEIGHT_LIMITS.max }
  }
  const otherHeight = Number.isFinite(input.otherHeight) ? Math.max(0, input.otherHeight) : 0
  const available = Math.max(0, columnHeight - otherHeight - SFTP_RESIZER_HEIGHT)
  // Keep the drawer's own minimum first; the terminal keeps its minimum only
  // while the remaining space allows it, and gives way otherwise.
  const min = Math.min(SFTP_HEIGHT_LIMITS.min, available)
  const requestedTerminalMin =
    typeof input.minTerminalHeight === 'number' && Number.isFinite(input.minTerminalHeight)
      ? Math.max(0, input.minTerminalHeight)
      : SFTP_TERMINAL_MIN_HEIGHT
  const reserve = Math.min(requestedTerminalMin, Math.max(0, available - min))
  const max = Math.max(min, Math.min(SFTP_HEIGHT_LIMITS.max, available - reserve))
  return { min, max }
}

/** Resolves the height actually shown, shrinking temporarily on small windows without losing the preference. */
export function resolveSftpDrawerHeight(
  input: SftpLayoutInput & { preferred: number }
): number {
  const { min, max } = sftpDrawerLimits(input)
  return Math.round(clamp(clampSftpHeightPref(input.preferred), min, max))
}

export function nextSftpHeight(
  startedHeight: number,
  upwardDelta: number,
  input: SftpLayoutInput
): number {
  const { min, max } = sftpDrawerLimits(input)
  const base = Number.isFinite(startedHeight) ? startedHeight : SFTP_HEIGHT_DEFAULT
  return Math.round(clamp(base + upwardDelta, min, max))
}

/** Up arrow grows the drawer (boundary moves up); down arrow shrinks it. */
export function nextSftpHeightForKey(
  currentHeight: number,
  key: string,
  input: SftpLayoutInput
): number | null {
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null
  const { min, max } = sftpDrawerLimits(input)
  const next = currentHeight + (key === 'ArrowUp' ? SFTP_HEIGHT_STEP : -SFTP_HEIGHT_STEP)
  return Math.round(clamp(next, min, max))
}

import type { AppearanceStateSnapshot } from '@shared/types'
import {
  isNewerAppearanceSnapshot,
  normalizeAppearanceSnapshot
} from '@shared/appearance'

/**
 * Renderer-side holder for the latest appearance snapshot. The main process
 * is the only theme authority; this keeps the startup value (passed through
 * preload) and ignores out-of-order IPC responses by revision.
 */
let current: AppearanceStateSnapshot = normalizeAppearanceSnapshot(null)

function readInitial(): AppearanceStateSnapshot {
  try {
    return normalizeAppearanceSnapshot(window.remoteApi.appearance.initial)
  } catch {
    return normalizeAppearanceSnapshot(null)
  }
}

export function getAppearanceSnapshot(): AppearanceStateSnapshot {
  return current
}

/** Applies a snapshot only when its revision is not older than the current one. */
export function acceptAppearanceSnapshot(snapshot: AppearanceStateSnapshot): boolean {
  if (!isNewerAppearanceSnapshot(current, snapshot)) return false
  current = snapshot
  return true
}

/**
 * Applies the resolved theme, density and UI font size to the document root.
 * Called before React mounts so the first paint already uses the saved values.
 */
export function applyAppearanceToDocument(snapshot: AppearanceStateSnapshot): void {
  const root = document.documentElement
  root.dataset.theme = snapshot.resolvedTheme
  root.dataset.density = snapshot.preferences.uiDensity
  root.style.setProperty('--ui-font-size', `${snapshot.preferences.uiFontSize}px`)
}

export function initAppearanceBeforeMount(): AppearanceStateSnapshot {
  current = readInitial()
  applyAppearanceToDocument(current)
  return current
}

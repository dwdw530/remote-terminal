export type PanelSide = 'sidebar' | 'agent'

export interface PanelWidthPrefs {
  sidebar: number
  agent: number
}

export interface PanelWidths {
  sidebar: number
  agent: number
}

export interface PanelLayoutInput {
  viewportWidth: number
  sidebarOpen: boolean
  agentOpen: boolean
  prefs: PanelWidthPrefs
}

export interface PanelSideContext {
  viewportWidth: number
  sidebarOpen: boolean
  agentOpen: boolean
  otherWidth: number
}

export const PANEL_WIDTHS_STORAGE_KEY = 'rt:panel-widths'
export const PANEL_DIVIDER_WIDTH = 8
export const PANEL_CENTER_MIN_WIDTH = 360
export const PANEL_WIDTH_STEP = 8
export const PANEL_WIDTH_DEFAULTS: PanelWidthPrefs = { sidebar: 272, agent: 400 }
export const PANEL_WIDTH_LIMITS: Record<PanelSide, { min: number; max: number }> = {
  sidebar: { min: 220, max: 520 },
  agent: { min: 300, max: 800 }
}

type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Clamps a persisted desired width into the side's own bounds; invalid values fall back to defaults. */
export function clampPanelPref(side: PanelSide, value: unknown): number {
  const limits = PANEL_WIDTH_LIMITS[side]
  if (typeof value !== 'number' || !Number.isFinite(value)) return PANEL_WIDTH_DEFAULTS[side]
  return Math.round(clamp(value, limits.min, limits.max))
}

/** Accepts an already parsed value; each corrupt side falls back independently. */
export function parsePanelWidths(raw: unknown): PanelWidthPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...PANEL_WIDTH_DEFAULTS }
  }
  const record = raw as Record<string, unknown>
  return {
    sidebar: clampPanelPref('sidebar', record.sidebar),
    agent: clampPanelPref('agent', record.agent)
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** Reads persisted desired widths; storage failures or corrupt JSON return defaults. */
export function readPanelWidths(storage: StorageLike | null = defaultStorage()): PanelWidthPrefs {
  if (!storage) return { ...PANEL_WIDTH_DEFAULTS }
  try {
    const raw = storage.getItem(PANEL_WIDTHS_STORAGE_KEY)
    if (!raw) return { ...PANEL_WIDTH_DEFAULTS }
    return parsePanelWidths(JSON.parse(raw))
  } catch {
    return { ...PANEL_WIDTH_DEFAULTS }
  }
}

/** Best-effort persistence; an unavailable storage never blocks dragging. */
export function writePanelWidths(
  prefs: PanelWidthPrefs,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(
      PANEL_WIDTHS_STORAGE_KEY,
      JSON.stringify({
        sidebar: clampPanelPref('sidebar', prefs.sidebar),
        agent: clampPanelPref('agent', prefs.agent)
      })
    )
  } catch {
    // Storage may be unavailable or full; width persistence is best-effort.
  }
}

/**
 * Computes the widths actually shown in the workbench for the current viewport
 * and desired preferences. The central workspace keeps its minimum first; when
 * space is short both side panels shrink proportionally from their desired
 * widths toward their minimums (and only below the minimums on tiny viewports).
 */
export function resolvePanelWidths(input: PanelLayoutInput): PanelWidths {
  const viewportWidth =
    Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 0
  const dividers =
    (input.sidebarOpen ? PANEL_DIVIDER_WIDTH : 0) + (input.agentOpen ? PANEL_DIVIDER_WIDTH : 0)
  const available = Math.max(0, viewportWidth - dividers)
  if (!input.sidebarOpen && !input.agentOpen) return { sidebar: 0, agent: 0 }

  const budget = Math.max(0, available - PANEL_CENTER_MIN_WIDTH)
  const desiredSidebar = clampPanelPref('sidebar', input.prefs.sidebar)
  const desiredAgent = clampPanelPref('agent', input.prefs.agent)
  const sidebarLimits = PANEL_WIDTH_LIMITS.sidebar
  const agentLimits = PANEL_WIDTH_LIMITS.agent

  if (input.sidebarOpen && !input.agentOpen) {
    const max = Math.min(sidebarLimits.max, budget)
    const min = Math.min(sidebarLimits.min, max)
    return { sidebar: Math.round(clamp(desiredSidebar, min, max)), agent: 0 }
  }
  if (!input.sidebarOpen && input.agentOpen) {
    const max = Math.min(agentLimits.max, budget)
    const min = Math.min(agentLimits.min, max)
    return { sidebar: 0, agent: Math.round(clamp(desiredAgent, min, max)) }
  }

  if (budget <= 0) return { sidebar: 0, agent: 0 }
  if (desiredSidebar + desiredAgent <= budget) {
    return { sidebar: desiredSidebar, agent: desiredAgent }
  }

  const minSidebar = sidebarLimits.min
  const minAgent = agentLimits.min
  const excessSidebar = desiredSidebar - minSidebar
  const excessAgent = desiredAgent - minAgent
  const totalExcess = excessSidebar + excessAgent
  const need = desiredSidebar + desiredAgent - budget
  let sidebar: number
  let agent: number
  if (need <= totalExcess && totalExcess > 0) {
    const shrinkSidebar = (need * excessSidebar) / totalExcess
    sidebar = desiredSidebar - shrinkSidebar
    agent = desiredAgent - (need - shrinkSidebar)
  } else {
    const minTotal = minSidebar + minAgent
    const factor = minTotal > 0 ? budget / minTotal : 0
    sidebar = minSidebar * factor
    agent = minAgent * factor
  }
  let roundedSidebar = Math.max(0, Math.round(sidebar))
  let roundedAgent = Math.max(0, Math.round(agent))
  if (roundedSidebar + roundedAgent > budget) {
    if (roundedSidebar >= roundedAgent) roundedSidebar -= roundedSidebar + roundedAgent - budget
    else roundedAgent -= roundedSidebar + roundedAgent - budget
  }
  return { sidebar: roundedSidebar, agent: roundedAgent }
}

/**
 * Dynamic drag/keyboard range for one side while the other side keeps its
 * current displayed width and the central workspace keeps its minimum.
 */
export function panelSideLimits(side: PanelSide, ctx: PanelSideContext): { min: number; max: number } {
  const viewportWidth =
    Number.isFinite(ctx.viewportWidth) && ctx.viewportWidth > 0 ? ctx.viewportWidth : 0
  const dividers =
    (ctx.sidebarOpen ? PANEL_DIVIDER_WIDTH : 0) + (ctx.agentOpen ? PANEL_DIVIDER_WIDTH : 0)
  const otherWidth = Number.isFinite(ctx.otherWidth) ? Math.max(0, ctx.otherWidth) : 0
  const available = Math.max(0, viewportWidth - dividers)
  const maxByCenter = Math.max(0, available - otherWidth - PANEL_CENTER_MIN_WIDTH)
  const limits = PANEL_WIDTH_LIMITS[side]
  const max = Math.min(limits.max, maxByCenter)
  const min = Math.min(limits.min, max)
  return { min, max }
}

export function nextPanelWidth(
  side: PanelSide,
  startedWidth: number,
  pointerDelta: number,
  ctx: PanelSideContext
): number {
  const { min, max } = panelSideLimits(side, ctx)
  const base = Number.isFinite(startedWidth) ? startedWidth : PANEL_WIDTH_DEFAULTS[side]
  return Math.round(clamp(base + pointerDelta, min, max))
}

/** Screen-direction arrow keys: right arrow moves the boundary right. */
export function nextPanelWidthForKey(
  side: PanelSide,
  currentWidth: number,
  key: string,
  ctx: PanelSideContext
): number | null {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null
  const widen = side === 'sidebar' ? key === 'ArrowRight' : key === 'ArrowLeft'
  const { min, max } = panelSideLimits(side, ctx)
  const next = currentWidth + (widen ? PANEL_WIDTH_STEP : -PANEL_WIDTH_STEP)
  return Math.round(clamp(next, min, max))
}

export function defaultWidthWithinLimits(side: PanelSide, ctx: PanelSideContext): number {
  const { min, max } = panelSideLimits(side, ctx)
  return Math.round(clamp(PANEL_WIDTH_DEFAULTS[side], min, max))
}

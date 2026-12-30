export type DockToolId = 'sftp' | 'monitor' | 'exec' | 'efficiency' | 'portforward'

export const DOCK_TOOL_IDS: readonly DockToolId[] = [
  'sftp',
  'monitor',
  'exec',
  'efficiency',
  'portforward'
]

export interface DockOpenState {
  sftp: boolean
  monitor: boolean
  exec: boolean
  efficiency: boolean
  portforward: boolean
}

export const EMPTY_DOCK_OPEN: DockOpenState = {
  sftp: false,
  monitor: false,
  exec: false,
  efficiency: false,
  portforward: false
}

/**
 * Toggle one bottom tool while preserving the existing visibility rules:
 * SFTP, monitor and the Exec drawer may be visible in parallel; efficiency tools
 * and port forwarding stay exclusive with the others (as before the redesign).
 */
export function toggleDockTool(state: DockOpenState, tool: DockToolId): DockOpenState {
  switch (tool) {
    case 'efficiency':
      return {
        sftp: false,
        monitor: false,
        exec: false,
        efficiency: !state.efficiency,
        portforward: false
      }
    case 'portforward':
      return {
        sftp: false,
        monitor: false,
        exec: false,
        efficiency: false,
        portforward: !state.portforward
      }
    case 'sftp':
      return { ...state, sftp: !state.sftp, efficiency: false, portforward: false }
    case 'monitor':
      return { ...state, monitor: !state.monitor, efficiency: false, portforward: false }
    case 'exec':
      return { ...state, exec: !state.exec, efficiency: false, portforward: false }
    default:
      return state
  }
}

export function anyDockOpen(state: DockOpenState): boolean {
  return state.sftp || state.monitor || state.exec || state.efficiency || state.portforward
}

export function openDockCount(state: DockOpenState): number {
  return DOCK_TOOL_IDS.filter((id) => state[id]).length
}

export interface TransferSummary {
  active: number
  failed: number
}

/** Counts transfer queue items for the always-visible bottom tool entry. */
export function summarizeTransfers(
  items: ReadonlyArray<{ state: string }>
): TransferSummary {
  let active = 0
  let failed = 0
  for (const item of items) {
    if (item.state === 'queued' || item.state === 'running') active += 1
    else if (item.state === 'failed') failed += 1
  }
  return { active, failed }
}

export function hasTransferAttention(summary: TransferSummary): boolean {
  return summary.active > 0 || summary.failed > 0
}

/** Viewport height at or below which the bottom tool area must protect a taller terminal. */
export const DOCK_SHORT_VIEWPORT_MAX_HEIGHT = 700
export const DOCK_TERMINAL_MIN_HEIGHT = 160
export const DOCK_SHORT_TERMINAL_MIN_HEIGHT = 220
export const DOCK_UTILITY_BAR_HEIGHT = 38

/** Minimum terminal stage height: short windows keep more room for the terminal. */
export function terminalMinHeightForViewport(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return DOCK_TERMINAL_MIN_HEIGHT
  return viewportHeight <= DOCK_SHORT_VIEWPORT_MAX_HEIGHT
    ? DOCK_SHORT_TERMINAL_MIN_HEIGHT
    : DOCK_TERMINAL_MIN_HEIGHT
}

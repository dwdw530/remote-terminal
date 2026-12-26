export type SyncInputMode = 'tab' | 'custom'

export interface SyncInputState {
  enabled: boolean
  mode: SyncInputMode
  customPaneIds: string[]
}

function uniqueExisting(source: readonly string[] | undefined, connected: Set<string>): string[] {
  const out: string[] = []
  for (const id of source ?? []) {
    if (typeof id !== 'string' || !connected.has(id)) continue
    if (!out.includes(id)) out.push(id)
  }
  return out
}

/** Resolves which panes should receive broadcast input for the given sync state. */
export function resolveSyncTargets(
  state: SyncInputState,
  activeTabPaneIds: readonly string[],
  connectedPaneIds: readonly string[]
): string[] {
  if (!state || !state.enabled) return []
  const connected = new Set(connectedPaneIds.filter((id) => typeof id === 'string'))
  const source = state.mode === 'custom' ? state.customPaneIds : activeTabPaneIds
  return uniqueExisting(source, connected)
}

/**
 * Resolves dispatch targets for one source pane. When sync is off or the source
 * is not part of the sync target set, only the source pane receives the input.
 */
export function resolveDispatchTargets(
  sourcePaneId: string,
  state: SyncInputState,
  activeTabPaneIds: readonly string[],
  connectedPaneIds: readonly string[]
): string[] {
  const targets = resolveSyncTargets(state, activeTabPaneIds, connectedPaneIds)
  if (!state?.enabled || !targets.includes(sourcePaneId)) return [sourcePaneId]
  return targets
}

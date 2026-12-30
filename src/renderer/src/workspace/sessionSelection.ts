export interface SelectionTab {
  tabId: string
  activePaneId: string
}

export interface SelectionPane {
  sessionId: string
}

export interface WorkspaceSelection {
  activeTabId: string | null
  activePaneId: string | null
  activeSessionId: string | null
}

/**
 * Single source of truth for the active terminal tab and the session highlighted
 * in the connection list: the sidebar highlights the session of the active tab's
 * active pane, so both surfaces can never contradict each other.
 */
export function resolveWorkspaceSelection(input: {
  tabs: readonly SelectionTab[]
  activeTabId: string | null
  panes: Readonly<Record<string, SelectionPane>>
}): WorkspaceSelection {
  const tab = input.tabs.find((item) => item.tabId === input.activeTabId) ?? null
  if (!tab) return { activeTabId: null, activePaneId: null, activeSessionId: null }
  const pane = input.panes[tab.activePaneId]
  return {
    activeTabId: tab.tabId,
    activePaneId: tab.activePaneId,
    activeSessionId: pane ? pane.sessionId : null
  }
}

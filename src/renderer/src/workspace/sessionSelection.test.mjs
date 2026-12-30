import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveWorkspaceSelection } from './sessionSelection.ts'

test('Sidebar selection follows the active tab active pane session', () => {
  const tabs = [
    { tabId: 'tab-1', activePaneId: 'pane-a' },
    { tabId: 'tab-2', activePaneId: 'pane-b2' }
  ]
  const panes = {
    'pane-a': { sessionId: 'host-a' },
    'pane-b1': { sessionId: 'host-b' },
    'pane-b2': { sessionId: 'host-b' }
  }
  const first = resolveWorkspaceSelection({ tabs, activeTabId: 'tab-1', panes })
  assert.deepEqual(first, {
    activeTabId: 'tab-1',
    activePaneId: 'pane-a',
    activeSessionId: 'host-a'
  })
  // Switching the active tab updates both the tab and the highlighted session.
  const second = resolveWorkspaceSelection({ tabs, activeTabId: 'tab-2', panes })
  assert.deepEqual(second, {
    activeTabId: 'tab-2',
    activePaneId: 'pane-b2',
    activeSessionId: 'host-b'
  })
})

test('Split pane focus change updates the highlighted session for the same tab', () => {
  const tabs = [{ tabId: 'tab-1', activePaneId: 'pane-b1' }]
  const panes = {
    'pane-a': { sessionId: 'host-a' },
    'pane-b1': { sessionId: 'host-b' }
  }
  const result = resolveWorkspaceSelection({ tabs, activeTabId: 'tab-1', panes })
  assert.equal(result.activeTabId, 'tab-1')
  assert.equal(result.activePaneId, 'pane-b1')
  assert.equal(result.activeSessionId, 'host-b')
})

test('Missing tab or pane yields no contradictory selection', () => {
  const tabs = [{ tabId: 'tab-1', activePaneId: 'pane-missing' }]
  assert.deepEqual(
    resolveWorkspaceSelection({ tabs, activeTabId: null, panes: {} }),
    { activeTabId: null, activePaneId: null, activeSessionId: null }
  )
  assert.deepEqual(
    resolveWorkspaceSelection({ tabs, activeTabId: 'tab-1', panes: {} }),
    { activeTabId: 'tab-1', activePaneId: 'pane-missing', activeSessionId: null }
  )
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WORKSPACE_MAX_BYTES,
  WORKSPACE_SNAPSHOT_VERSION,
  WORKSPACE_STORAGE_KEY,
  clearWorkspace,
  hasWorkspaceSnapshot,
  parseWorkspaceSnapshot,
  readWorkspaceSnapshot,
  restoreWorkspace,
  serializeWorkspace,
  writeWorkspace
} from './workspaceRestore.ts'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k)
  }
}

const sessions = [
  { id: 's1', type: 'ssh', name: 'Host A' },
  { id: 's2', type: 'ssh', name: 'Host B' },
  { id: 'rdp1', type: 'rdp', name: 'Desktop' }
]

function makeTabs() {
  const panes = {
    p1: { paneId: 'p1', sessionId: 's1', title: 'Host A' },
    p2: { paneId: 'p2', sessionId: 's2', title: 'Host B' },
    p3: { paneId: 'p3', sessionId: 's1', title: 'Host A' }
  }
  const tabs = [
    {
      tabId: 't1',
      title: 'Tab 1',
      activePaneId: 'p2',
      root: {
        kind: 'split',
        id: 'split1',
        direction: 'horizontal',
        ratio: 0.33,
        first: { kind: 'leaf', paneId: 'p1' },
        second: {
          kind: 'split',
          id: 'split2',
          direction: 'vertical',
          ratio: 0.7,
          first: { kind: 'leaf', paneId: 'p2' },
          second: { kind: 'leaf', paneId: 'p3' }
        }
      }
    },
    { tabId: 't2', title: 'Tab 2', activePaneId: 'p4', root: { kind: 'leaf', paneId: 'p4' } }
  ]
  panes.p4 = { paneId: 'p4', sessionId: 's2', title: 'Host B' }
  return { tabs, panes }
}

test('serialize keeps only whitelisted layout fields and strips runtime names/addresses', () => {
  const { tabs, panes } = makeTabs()
  // Extra runtime fields that must never be persisted.
  panes.p1.host = '10.0.0.1'
  panes.p1.username = 'root'
  panes.p1.secret = 'password'
  const snap = serializeWorkspace(tabs, 't2', panes)
  assert.equal(snap.version, WORKSPACE_SNAPSHOT_VERSION)
  assert.equal(snap.activeTab, 1)
  assert.equal(snap.tabs.length, 2)
  assert.deepEqual(Object.values(snap.panes).map((p) => p.sessionId).sort(), ['s1', 's1', 's2', 's2'])
  const raw = JSON.stringify(snap)
  assert.equal(raw.includes('10.0.0.1'), false)
  assert.equal(raw.includes('username'), false)
  assert.equal(raw.includes('password'), false)
  assert.equal(raw.includes('"title"'), false)
  assert.equal(raw.includes('"host"'), false)
  assert.equal(raw.includes('Host A'), false)
  assert.equal(raw.includes('Tab 1'), false)
  assert.equal(snap.tabs[0].root.kind, 'split')
  assert.equal(snap.tabs[0].root.ratio, 0.33)
  assert.equal(snap.tabs[0].root.second.kind, 'split')
  assert.equal(snap.tabs[0].root.second.ratio, 0.7)
  assert.equal(serializeWorkspace([], null, {}), null)
})

test('restore allocates fresh runtime IDs, keeps nesting, order, ratios and active positions', () => {
  const { tabs, panes } = makeTabs()
  const snap = serializeWorkspace(tabs, 't2', panes)
  let seq = 0
  const restored = restoreWorkspace(snap, sessions, {
    makeId: (prefix) => `${prefix}-${++seq}`
  })
  assert.equal(restored.skippedPanes, 0)
  assert.equal(restored.skippedTabs, 0)
  assert.equal(restored.tabs.length, 2)
  assert.equal(restored.activeTabId, restored.tabs[1].tabId)
  const first = restored.tabs[0]
  assert.equal(first.root.kind, 'split')
  assert.equal(first.root.direction, 'horizontal')
  assert.equal(first.root.ratio, 0.33)
  assert.equal(first.root.second.kind, 'split')
  assert.equal(first.root.second.direction, 'vertical')
  assert.equal(first.root.second.ratio, 0.7)
  const paneIds = Object.keys(restored.panes)
  assert.equal(paneIds.length, 4)
  for (const id of paneIds) {
    assert.ok(id.startsWith('pane-'))
    assert.notEqual(id, 'p1')
    assert.ok(restored.panes[id].title === 'Host A' || restored.panes[id].title === 'Host B')
  }
  // Active pane maps to the runtime ID of the saved active leaf.
  const activeId = first.activePaneId
  assert.ok(paneIds.includes(activeId))
  assert.equal(restored.panes[activeId].sessionId, 's2')
})

test('restore drops invalid/non-SSH leaves, lifts single children, drops empty tabs and falls back active items', () => {
  const snapshot = {
    version: 1,
    activeTab: 1,
    panes: {
      a: { key: 'a', sessionId: 's1' },
      b: { key: 'b', sessionId: 'rdp1' },
      c: { key: 'c', sessionId: 'gone' }
    },
    tabs: [
      {
        root: {
          kind: 'split',
          id: 'x',
          direction: 'horizontal',
          ratio: 0.5,
          first: { kind: 'leaf', pane: 'b' },
          second: { kind: 'leaf', pane: 'a' }
        },
        activePane: 'b'
      },
      { root: { kind: 'leaf', pane: 'c' }, activePane: 'c' }
    ]
  }
  const restored = restoreWorkspace(snapshot, sessions)
  assert.equal(restored.tabs.length, 1)
  assert.equal(restored.skippedTabs, 1)
  assert.equal(restored.skippedPanes, 2)
  // Single surviving child was lifted to a leaf, not left as a split.
  assert.equal(restored.tabs[0].root.kind, 'leaf')
  assert.equal(restored.activeTabId, restored.tabs[0].tabId)
  const paneId = restored.tabs[0].activePaneId
  assert.equal(restored.panes[paneId].sessionId, 's1')
  assert.equal(restored.panes[paneId].title, 'Host A')

  const none = restoreWorkspace(snapshot, [{ id: 's9', type: 'ssh', name: 'Other' }])
  assert.deepEqual(none.tabs, [])
  assert.equal(none.activeTabId, null)
  assert.equal(none.skippedPanes, 3)
  assert.equal(none.skippedTabs, 2)
})

test('parse rejects bad versions, shapes, oversized data and clamps ratios', () => {
  const { tabs, panes } = makeTabs()
  const snap = serializeWorkspace(tabs, 't1', panes)
  assert.equal(parseWorkspaceSnapshot('not json'), null)
  assert.equal(parseWorkspaceSnapshot(JSON.stringify({ ...snap, version: 2 })), null)
  assert.equal(parseWorkspaceSnapshot(JSON.stringify({ ...snap, tabs: [] })), null)
  assert.equal(parseWorkspaceSnapshot(JSON.stringify({ ...snap, panes: {} })), null)
  assert.equal(parseWorkspaceSnapshot(JSON.stringify({ ...snap, tabs: 'x' })), null)
  assert.equal(parseWorkspaceSnapshot('x'.repeat(WORKSPACE_MAX_BYTES + 1)), null)
  assert.equal(parseWorkspaceSnapshot(null), null)

  // Out-of-range ratio is clamped into [0.15, 0.85]; unknown fields are ignored.
  const mutated = JSON.parse(JSON.stringify(snap))
  mutated.tabs[0].root.ratio = 9
  mutated.tabs[0].root.second.ratio = -4
  mutated.tabs[0].root.direction = 'diagonal'
  const parsed = parseWorkspaceSnapshot(JSON.stringify(mutated))
  // Invalid direction drops that split and lifts its surviving child.
  assert.ok(parsed)
  assert.equal(parsed.tabs[0].root.kind, 'leaf')
  mutated.tabs[0].root.direction = 'horizontal'
  const parsed2 = parseWorkspaceSnapshot(JSON.stringify(mutated))
  assert.ok(parsed2)
  assert.equal(parsed2.tabs[0].root.ratio, 0.85)
  assert.equal(parsed2.tabs[0].root.second.ratio, 0.15)
})

test('storage helpers are best-effort and clear snapshot on empty or failed writes', () => {
  const storage = memoryStorage()
  const { tabs, panes } = makeTabs()
  assert.equal(writeWorkspace(tabs, 't1', panes, storage), true)
  assert.equal(hasWorkspaceSnapshot(storage), true)
  const snap = readWorkspaceSnapshot(storage)
  assert.ok(snap)
  assert.equal(snap.version, 1)

  assert.equal(writeWorkspace([], null, {}, storage), true)
  assert.equal(hasWorkspaceSnapshot(storage), false)

  // Corrupt data reads as null; clearing is idempotent.
  storage.setItem(WORKSPACE_STORAGE_KEY, '{bad')
  assert.equal(readWorkspaceSnapshot(storage), null)
  assert.equal(hasWorkspaceSnapshot(storage), true)
  clearWorkspace(storage)
  assert.equal(hasWorkspaceSnapshot(storage), false)

  // Storage that throws never crashes callers.
  const broken = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('full')
    },
    removeItem: () => {
      throw new Error('denied')
    }
  }
  assert.equal(writeWorkspace(tabs, 't1', panes, broken), false)
  assert.equal(readWorkspaceSnapshot(broken), null)
  assert.equal(hasWorkspaceSnapshot(broken), false)
  clearWorkspace(broken)
})

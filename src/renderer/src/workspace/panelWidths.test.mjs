import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PANEL_CENTER_MIN_WIDTH,
  PANEL_WIDTH_DEFAULTS,
  PANEL_DIVIDER_WIDTH,
  PANEL_WIDTH_LIMITS,
  PANEL_WIDTHS_STORAGE_KEY,
  defaultWidthWithinLimits,
  nextPanelWidth,
  nextPanelWidthForKey,
  panelSideLimits,
  parsePanelWidths,
  readPanelWidths,
  resolvePanelWidths,
  writePanelWidths
} from './panelWidths.ts'

const wide = { viewportWidth: 1440, sidebarOpen: true, agentOpen: true }
const narrow = { viewportWidth: 892, sidebarOpen: true, agentOpen: true }

test('parsePanelWidths sanitizes corrupt input per side and clamps ranges', () => {
  assert.deepEqual(parsePanelWidths(null), { sidebar: 272, agent: 400 })
  assert.deepEqual(parsePanelWidths('{}'), { sidebar: 272, agent: 400 })
  assert.deepEqual(parsePanelWidths([]), { sidebar: 272, agent: 400 })
  assert.deepEqual(parsePanelWidths({ sidebar: 'wide', agent: 450 }), { sidebar: 272, agent: 450 })
  assert.deepEqual(parsePanelWidths({ sidebar: 9999, agent: -10 }), { sidebar: 520, agent: 300 })
  assert.deepEqual(parsePanelWidths({ sidebar: 250.6, agent: NaN }), { sidebar: 251, agent: 400 })
  assert.deepEqual(parsePanelWidths({ sidebar: 100, agent: 900 }), { sidebar: 220, agent: 800 })
})

test('panel width storage is best-effort and survives unavailable or full storage', () => {
  const memory = new Map()
  const storage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value)
  }
  assert.deepEqual(readPanelWidths(storage), { sidebar: 272, agent: 400 })
  writePanelWidths({ sidebar: 330, agent: 520 }, storage)
  assert.equal(memory.has(PANEL_WIDTHS_STORAGE_KEY), true)
  assert.deepEqual(readPanelWidths(storage), { sidebar: 330, agent: 520 })

  memory.set(PANEL_WIDTHS_STORAGE_KEY, '{not json')
  assert.deepEqual(readPanelWidths(storage), { sidebar: 272, agent: 400 })
  memory.set(PANEL_WIDTHS_STORAGE_KEY, JSON.stringify({ sidebar: 300, agent: 'bad' }))
  assert.deepEqual(readPanelWidths(storage), { sidebar: 300, agent: 400 })

  const throwing = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('quota')
    }
  }
  assert.deepEqual(readPanelWidths(throwing), { sidebar: 272, agent: 400 })
  assert.doesNotThrow(() => writePanelWidths({ sidebar: 300, agent: 500 }, throwing))
  assert.deepEqual(readPanelWidths(null), { sidebar: 272, agent: 400 })
})

test('resolvePanelWidths keeps the central workspace minimum when the window narrows', () => {
  assert.deepEqual(resolvePanelWidths({ ...wide, prefs: { sidebar: 272, agent: 400 } }), {
    sidebar: 272,
    agent: 400
  })
  assert.deepEqual(
    resolvePanelWidths({ viewportWidth: 1440, sidebarOpen: false, agentOpen: false, prefs: { sidebar: 300, agent: 500 } }),
    { sidebar: 0, agent: 0 }
  )
  const squeezed = resolvePanelWidths({ ...narrow, prefs: { sidebar: 420, agent: 600 } })
  const center = narrow.viewportWidth - PANEL_DIVIDER_WIDTH * 2 - squeezed.sidebar - squeezed.agent
  assert.ok(center >= PANEL_CENTER_MIN_WIDTH, `center ${center} fell below minimum`)
  assert.ok(squeezed.sidebar <= 420 && squeezed.agent <= 600)
  assert.ok(squeezed.sidebar <= PANEL_WIDTH_LIMITS.sidebar.max)
  assert.ok(squeezed.agent <= PANEL_WIDTH_LIMITS.agent.max)

  // Widening the window restores the user's preferred widths.
  const restored = resolvePanelWidths({ ...wide, prefs: { sidebar: 420, agent: 600 } })
  assert.deepEqual(restored, { sidebar: 420, agent: 600 })

  // Extreme narrow viewports still keep the center minimum by shrinking sides below their minimums.
  const tiny = resolvePanelWidths({ viewportWidth: 500, sidebarOpen: true, agentOpen: true, prefs: { sidebar: 272, agent: 400 } })
  assert.equal(500 - PANEL_DIVIDER_WIDTH * 2 - tiny.sidebar - tiny.agent, PANEL_CENTER_MIN_WIDTH)
})

test('resolvePanelWidths applies dynamic caps with a single panel open', () => {
  const sidebarOnly = resolvePanelWidths({ viewportWidth: 892, sidebarOpen: true, agentOpen: false, prefs: { sidebar: 520, agent: 400 } })
  assert.deepEqual(sidebarOnly, { sidebar: 520, agent: 0 })
  const agentOnly = resolvePanelWidths({ viewportWidth: 892, sidebarOpen: false, agentOpen: true, prefs: { sidebar: 272, agent: 800 } })
  assert.equal(agentOnly.sidebar, 0)
  assert.equal(agentOnly.agent, 892 - PANEL_DIVIDER_WIDTH - PANEL_CENTER_MIN_WIDTH)

  const narrowSidebar = resolvePanelWidths({ viewportWidth: 500, sidebarOpen: true, agentOpen: false, prefs: { sidebar: 520, agent: 400 } })
  assert.equal(narrowSidebar.sidebar, 500 - PANEL_DIVIDER_WIDTH - PANEL_CENTER_MIN_WIDTH)
})

test('panelSideLimits reserves the center and the other visible panel', () => {
  // 892 wide: center 360, both dividers 16 -> 516px total for the two side panels.
  const sidebar = panelSideLimits('sidebar', {
    viewportWidth: 892,
    sidebarOpen: true,
    agentOpen: true,
    otherWidth: 310
  })
  assert.equal(892 - PANEL_DIVIDER_WIDTH * 2 - 310 - sidebar.max, PANEL_CENTER_MIN_WIDTH)
  assert.ok(sidebar.min <= sidebar.max)

  const agent = panelSideLimits('agent', {
    viewportWidth: 892,
    sidebarOpen: true,
    agentOpen: true,
    otherWidth: 206
  })
  assert.equal(892 - PANEL_DIVIDER_WIDTH * 2 - 206 - agent.max, PANEL_CENTER_MIN_WIDTH)
  assert.ok(agent.min <= agent.max)

  assert.deepEqual(
    panelSideLimits('sidebar', { viewportWidth: 892, sidebarOpen: true, agentOpen: false, otherWidth: 0 }),
    { min: 220, max: 520 }
  )
  assert.deepEqual(
    panelSideLimits('agent', { viewportWidth: 892, sidebarOpen: false, agentOpen: true, otherWidth: 0 }),
    { min: 300, max: 892 - PANEL_DIVIDER_WIDTH - PANEL_CENTER_MIN_WIDTH }
  )
  assert.deepEqual(
    panelSideLimits('sidebar', { viewportWidth: 300, sidebarOpen: true, agentOpen: false, otherWidth: 0 }),
    { min: 0, max: 0 }
  )
})

test('nextPanelWidth starts from the displayed width and clamps to dynamic limits', () => {
  const sidebar = { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 400 }
  assert.equal(nextPanelWidth('sidebar', 272, 40, sidebar), 312)
  assert.equal(nextPanelWidth('sidebar', 272, 9999, sidebar), 520)
  assert.equal(nextPanelWidth('sidebar', 272, -9999, sidebar), 220)

  const agent = { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 272 }
  assert.equal(nextPanelWidth('agent', 400, 50, agent), 450)
  // 1440 - 16 dividers - 272 sidebar - 360 center = 792 is the dynamic max here, below the 800 cap.
  assert.equal(nextPanelWidth('agent', 400, 9999, agent), 1440 - PANEL_DIVIDER_WIDTH * 2 - 272 - PANEL_CENTER_MIN_WIDTH)
  assert.equal(nextPanelWidth('agent', 400, -9999, agent), 300)

  // At 892 with the other side fixed, the dragged side cannot push the center below its minimum.
  const capped = { viewportWidth: 892, sidebarOpen: true, agentOpen: true, otherWidth: 310 }
  const { min, max } = panelSideLimits('sidebar', capped)
  assert.equal(nextPanelWidth('sidebar', min, 120, capped), max)
  assert.equal(nextPanelWidth('sidebar', min, -120, capped), min)
})

test('arrow keys move 8px in screen direction and clamp at limits', () => {
  const ctx = { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 400 }
  assert.equal(nextPanelWidthForKey('sidebar', 272, 'ArrowRight', ctx), 280)
  assert.equal(nextPanelWidthForKey('sidebar', 272, 'ArrowLeft', ctx), 264)
  assert.equal(nextPanelWidthForKey('sidebar', 520, 'ArrowRight', ctx), 520)
  assert.equal(nextPanelWidthForKey('sidebar', 220, 'ArrowLeft', ctx), 220)
  assert.equal(nextPanelWidthForKey('sidebar', 272, 'Enter', ctx), null)

  const agentCtx = { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 272 }
  assert.equal(nextPanelWidthForKey('agent', 400, 'ArrowLeft', agentCtx), 408)
  assert.equal(nextPanelWidthForKey('agent', 400, 'ArrowRight', agentCtx), 392)
  const agentMax = panelSideLimits('agent', agentCtx).max
  assert.equal(agentMax, 1440 - PANEL_DIVIDER_WIDTH * 2 - 272 - PANEL_CENTER_MIN_WIDTH)
  assert.equal(nextPanelWidthForKey('agent', agentMax, 'ArrowLeft', agentCtx), agentMax)
  assert.equal(nextPanelWidthForKey('agent', 300, 'ArrowRight', agentCtx), 300)

  // Dynamic cap applies to keyboard steps too.
  const capped = { viewportWidth: 892, sidebarOpen: true, agentOpen: true, otherWidth: 310 }
  const { min, max } = panelSideLimits('sidebar', capped)
  assert.equal(nextPanelWidthForKey('sidebar', max, 'ArrowRight', capped), max)
  assert.equal(nextPanelWidthForKey('sidebar', min, 'ArrowLeft', capped), min)
})

test('double-click reset restores the default within the current dynamic limit', () => {
  assert.equal(
    defaultWidthWithinLimits('sidebar', { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 400 }),
    PANEL_WIDTH_DEFAULTS.sidebar
  )
  assert.equal(
    defaultWidthWithinLimits('agent', { viewportWidth: 1440, sidebarOpen: true, agentOpen: true, otherWidth: 272 }),
    PANEL_WIDTH_DEFAULTS.agent
  )
  // At 892 the dynamic limit wins when the default would squeeze the center below its minimum.
  assert.equal(
    defaultWidthWithinLimits('agent', { viewportWidth: 892, sidebarOpen: true, agentOpen: true, otherWidth: 272 }),
    892 - PANEL_DIVIDER_WIDTH * 2 - 272 - PANEL_CENTER_MIN_WIDTH
  )
  assert.equal(
    defaultWidthWithinLimits('sidebar', { viewportWidth: 892, sidebarOpen: true, agentOpen: true, otherWidth: 310 }),
    892 - PANEL_DIVIDER_WIDTH * 2 - 310 - PANEL_CENTER_MIN_WIDTH
  )
})

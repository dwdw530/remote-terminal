import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMPTY_DOCK_OPEN,
  anyDockOpen,
  hasTransferAttention,
  openDockCount,
  summarizeTransfers,
  terminalMinHeightForViewport,
  toggleDockTool
} from './dockLayout.ts'
import {
  resolveSftpDrawerHeight,
  sftpDrawerLimits
} from './sftpHeight.ts'

test('SFTP, monitor and Exec can stay visible in parallel while toggling', () => {
  let state = EMPTY_DOCK_OPEN
  state = toggleDockTool(state, 'sftp')
  assert.deepEqual(state, { ...EMPTY_DOCK_OPEN, sftp: true })
  state = toggleDockTool(state, 'monitor')
  assert.equal(state.sftp, true)
  assert.equal(state.monitor, true)
  state = toggleDockTool(state, 'exec')
  assert.equal(state.sftp, true)
  assert.equal(state.monitor, true)
  assert.equal(state.exec, true)
  // Toggling one off keeps the others.
  state = toggleDockTool(state, 'monitor')
  assert.equal(state.sftp, true)
  assert.equal(state.monitor, false)
  assert.equal(state.exec, true)
  assert.equal(openDockCount(state), 2)
  assert.equal(anyDockOpen(state), true)
})

test('Efficiency tools and port forwarding keep their exclusive visibility rules', () => {
  let state = { ...EMPTY_DOCK_OPEN, sftp: true, monitor: true, exec: true }
  state = toggleDockTool(state, 'efficiency')
  assert.deepEqual(state, {
    sftp: false,
    monitor: false,
    exec: false,
    efficiency: true,
    portforward: false
  })
  state = toggleDockTool(state, 'portforward')
  assert.deepEqual(state, {
    sftp: false,
    monitor: false,
    exec: false,
    efficiency: false,
    portforward: true
  })
  state = { ...EMPTY_DOCK_OPEN, monitor: true }
  state = toggleDockTool(state, 'sftp')
  assert.equal(state.monitor, true)
  assert.equal(state.sftp, true)
  // Opening efficiency closes the parallel panels again.
  state = toggleDockTool(state, 'efficiency')
  assert.equal(state.sftp, false)
  assert.equal(state.monitor, false)
  assert.equal(state.efficiency, true)
})

test('Transfer summary counts active and failed items for the tool entry', () => {
  const summary = summarizeTransfers([
    { state: 'queued' },
    { state: 'running' },
    { state: 'completed' },
    { state: 'failed' },
    { state: 'failed' },
    { state: 'cancelled' }
  ])
  assert.deepEqual(summary, { active: 2, failed: 2 })
  assert.equal(hasTransferAttention(summary), true)
  assert.equal(hasTransferAttention({ active: 0, failed: 0 }), false)
})

test('Short windows reserve a taller minimum terminal height', () => {
  assert.equal(terminalMinHeightForViewport(900), 160)
  assert.equal(terminalMinHeightForViewport(700), 220)
  assert.equal(terminalMinHeightForViewport(600), 220)
  assert.equal(terminalMinHeightForViewport(0), 160)
  assert.equal(terminalMinHeightForViewport(Number.NaN), 160)
})

test('900x600 compresses the default bottom panel so the terminal keeps usable height', () => {
  // 600px column - tab bar 44 - utility bar 36 - status bar 24 = otherHeight 104.
  const input = {
    columnHeight: 600,
    otherHeight: 104,
    minTerminalHeight: terminalMinHeightForViewport(600)
  }
  const limits = sftpDrawerLimits(input)
  assert.equal(limits.max, 268)
  const height = resolveSftpDrawerHeight({ ...input, preferred: 420 })
  assert.equal(height, 268)
  const terminalStage = 600 - 104 - 8 - height
  assert.equal(terminalStage, 220)
  assert.ok(terminalStage >= terminalMinHeightForViewport(600))
})

test('1440x900 keeps the preferred drawer height and a comfortable terminal', () => {
  const input = {
    columnHeight: 900,
    otherHeight: 104,
    minTerminalHeight: terminalMinHeightForViewport(900)
  }
  const height = resolveSftpDrawerHeight({ ...input, preferred: 420 })
  assert.equal(height, 420)
  const terminalStage = 900 - 104 - 8 - height
  assert.equal(terminalStage, 368)
  assert.ok(terminalStage >= 160)
})

test('A user-adjusted preference is preserved and re-applied on wider windows', () => {
  const short = {
    columnHeight: 600,
    otherHeight: 104,
    minTerminalHeight: 220
  }
  const wide = {
    columnHeight: 900,
    otherHeight: 104,
    minTerminalHeight: 160
  }
  assert.equal(resolveSftpDrawerHeight({ ...short, preferred: 300 }), 268)
  assert.equal(resolveSftpDrawerHeight({ ...wide, preferred: 300 }), 300)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { collectContinuingRisks, collectExitRisks, hasExitRisk } from './exitRisk.ts'

const empty = {
  activeSshCount: 0,
  activeSftpTransferCount: 0,
  activeAiRunCount: 0,
  activeExecCount: 0,
  activePortForwardCount: 0,
  pendingApprovalCount: 0,
  dirtyRemoteEditor: false
}

test('collectExitRisks returns nothing for an idle app', () => {
  assert.deepEqual(collectExitRisks(empty), [])
  assert.equal(hasExitRisk(empty), false)
  assert.equal(hasExitRisk(null), false)
})

test('collectExitRisks lists every interrupted resource in display order', () => {
  const items = collectExitRisks({
    ...empty,
    activeSshCount: 2,
    activeSftpTransferCount: 1,
    activeAiRunCount: 3,
    activeExecCount: 4,
    activePortForwardCount: 5,
    pendingApprovalCount: 6,
    dirtyRemoteEditor: true
  })
  assert.deepEqual(items, [
    { key: 'ssh', count: 2 },
    { key: 'sftp', count: 1 },
    { key: 'exec', count: 4 },
    { key: 'portForward', count: 5 },
    { key: 'ai', count: 3 },
    { key: 'pendingApproval', count: 6 },
    { key: 'dirtyEditor' }
  ])
})

test('collectExitRisks ignores zero, negative and non-numeric counts', () => {
  assert.deepEqual(
    collectExitRisks({
      activeSshCount: -1,
      activeSftpTransferCount: Number.NaN,
      activeExecCount: 0,
      dirtyRemoteEditor: false
    }),
    []
  )
  assert.equal(hasExitRisk({ pendingApprovalCount: 1 }), true)
  assert.equal(hasExitRisk({ dirtyRemoteEditor: true }), true)
})

test('collectContinuingRisks keeps only tasks that survive closing a terminal', () => {
  const items = collectContinuingRisks({
    ...empty,
    activeSshCount: 2,
    activeSftpTransferCount: 1,
    activeAiRunCount: 1,
    activeExecCount: 1,
    activePortForwardCount: 1,
    pendingApprovalCount: 1,
    dirtyRemoteEditor: true
  })
  assert.deepEqual(items, [
    { key: 'sftp', count: 1 },
    { key: 'exec', count: 1 },
    { key: 'portForward', count: 1 },
    { key: 'ai', count: 1 },
    { key: 'pendingApproval', count: 1 }
  ])
})

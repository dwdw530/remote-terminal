import test from 'node:test'
import assert from 'node:assert/strict'
import { UpdateInstallCoordinator } from './updateInstall.ts'

function emptyGuard() {
  return {
    activeSshCount: 0,
    activeSftpTransferCount: 0,
    activeAiRunCount: 0,
    activeExecCount: 0,
    activePortForwardCount: 0,
    pendingApprovalCount: 0,
    dirtyRemoteEditor: false
  }
}

function harness(options = {}) {
  let guard = { ...emptyGuard(), ...(options.guard ?? {}) }
  let version = options.version === undefined ? '0.5.1' : options.version
  let installCalls = 0
  let clock = options.now ?? 1000
  let idSeq = 0
  const coordinator = new UpdateInstallCoordinator({
    getGuard: () => {
      if (options.guardThrows) throw new Error('guard unavailable')
      return { ...guard }
    },
    getInstallCandidateVersion: () => version,
    install: () => {
      installCalls += 1
      if (options.installThrows) throw new Error('installer failed')
    },
    now: () => clock,
    confirmationTtlMs: options.ttlMs ?? 1000,
    createRequestId: () => `req-${++idSeq}`
  })
  return {
    coordinator,
    setGuard: (patch) => {
      guard = { ...guard, ...patch }
    },
    setVersion: (next) => {
      version = next
    },
    advance: (ms) => {
      clock += ms
    },
    get installCalls() {
      return installCalls
    }
  }
}

test('no-risk install runs once; version and risk query failures abort without calling installer', () => {
  const h = harness()
  const decision = h.coordinator.request({ dirtyRemoteEditor: false }, 1)
  assert.deepEqual(decision, { status: 'installing', version: '0.5.1' })
  assert.equal(h.installCalls, 1)

  const broken = harness({ guardThrows: true })
  assert.throws(() => broken.coordinator.request({ dirtyRemoteEditor: false }, 1), /guard unavailable/)
  assert.equal(broken.installCalls, 0)

  const missing = harness({ version: null })
  assert.throws(() => missing.coordinator.request({ dirtyRemoteEditor: false }, 1), /只能安装已下载/)
  assert.equal(missing.installCalls, 0)
})

test('risky request returns one-time confirmation and never installs directly', () => {
  const h = harness({ guard: { activeSshCount: 1, dirtyRemoteEditor: true } })
  const decision = h.coordinator.request({ dirtyRemoteEditor: true }, 7)
  assert.equal(decision.status, 'confirmation-required')
  assert.equal(decision.requestId, 'req-1')
  assert.equal(decision.version, '0.5.1')
  assert.deepEqual(
    decision.risks.map((item) => item.key),
    ['ssh', 'dirtyEditor']
  )
  assert.equal(h.installCalls, 0)

  // Renderer-local unsaved edit flag is OR-ed with the main guard.
  const dirtyOnly = harness()
  const dirtyDecision = dirtyOnly.coordinator.request({ dirtyRemoteEditor: true }, 1)
  assert.equal(dirtyDecision.status, 'confirmation-required')
  assert.deepEqual(dirtyDecision.risks, [{ key: 'dirtyEditor' }])
  assert.equal(dirtyOnly.installCalls, 0)
})

test('confirm rechecks all risks, asks again when risks grew, and installs only after matching confirm', () => {
  const h = harness({ guard: { activeSftpTransferCount: 1 } })
  const first = h.coordinator.request({ dirtyRemoteEditor: false }, 1)
  assert.equal(first.status, 'confirmation-required')
  assert.equal(h.installCalls, 0)

  // A new transfer starts while the modal is open.
  h.setGuard({ activeSftpTransferCount: 2 })
  const second = h.coordinator.confirm({ requestId: first.requestId }, 1)
  assert.equal(second.status, 'confirmation-required')
  assert.notEqual(second.requestId, first.requestId)
  assert.deepEqual(second.risks, [{ key: 'sftp', count: 2 }])
  assert.equal(h.installCalls, 0)

  // The old request id cannot be replayed after the snapshot changed.
  const replay = h.coordinator.confirm({ requestId: first.requestId }, 1)
  assert.deepEqual(replay, { status: 'stale' })

  const third = h.coordinator.confirm({ requestId: second.requestId }, 1)
  assert.deepEqual(third, { status: 'installing', version: '0.5.1' })
  assert.equal(h.installCalls, 1)

  // Duplicate click of the consumed request cannot install twice.
  const dup = h.coordinator.confirm({ requestId: second.requestId }, 1)
  assert.deepEqual(dup, { status: 'stale' })
  assert.equal(h.installCalls, 1)
})

test('dirty editor appears during confirmation and blocks stale snapshot install', () => {
  const h = harness({ guard: { activeAiRunCount: 1 } })
  const first = h.coordinator.request({ dirtyRemoteEditor: false }, 1)
  h.setGuard({ dirtyRemoteEditor: true })
  const refreshed = h.coordinator.confirm({ requestId: first.requestId }, 1)
  assert.equal(refreshed.status, 'confirmation-required')
  assert.deepEqual(
    refreshed.risks.map((item) => item.key),
    ['ai', 'dirtyEditor']
  )
  assert.equal(h.installCalls, 0)
})

test('confirm installs when risks cleared or stayed identical', () => {
  const cleared = harness({ guard: { activeExecCount: 1 } })
  const a = cleared.coordinator.request({}, 1)
  cleared.setGuard({ activeExecCount: 0 })
  assert.equal(cleared.coordinator.confirm({ requestId: a.requestId }, 1).status, 'installing')
  assert.equal(cleared.installCalls, 1)

  const same = harness({ guard: { activePortForwardCount: 1, pendingApprovalCount: 2 } })
  const b = same.coordinator.request({}, 1)
  assert.equal(same.coordinator.confirm({ requestId: b.requestId }, 1).status, 'installing')
  assert.equal(same.installCalls, 1)
})

test('cancel, return, wrong owner, reload, expiry and version change invalidate old confirmations', () => {
  const base = { guard: { activeSshCount: 1 } }
  const cancelled = harness(base)
  const c1 = cancelled.coordinator.request({}, 1)
  assert.equal(cancelled.coordinator.cancel({ requestId: c1.requestId }, 1), true)
  assert.deepEqual(cancelled.coordinator.confirm({ requestId: c1.requestId }, 1), { status: 'stale' })
  assert.equal(cancelled.installCalls, 0)

  const wrongOwner = harness(base)
  const c2 = wrongOwner.coordinator.request({}, 1)
  assert.equal(wrongOwner.coordinator.confirm({ requestId: c2.requestId }, 2).status, 'stale')
  assert.equal(wrongOwner.installCalls, 0)

  const reloaded = harness(base)
  const c3 = reloaded.coordinator.request({}, 1)
  reloaded.coordinator.invalidateSender(1)
  assert.equal(reloaded.coordinator.confirm({ requestId: c3.requestId }, 1).status, 'stale')
  assert.equal(reloaded.installCalls, 0)

  const expired = harness({ ...base, ttlMs: 100 })
  const c4 = expired.coordinator.request({}, 1)
  expired.advance(101)
  assert.equal(expired.coordinator.confirm({ requestId: c4.requestId }, 1).status, 'stale')
  assert.equal(expired.installCalls, 0)

  const versionChanged = harness(base)
  const c5 = versionChanged.coordinator.request({}, 1)
  versionChanged.setVersion('0.5.2')
  assert.equal(versionChanged.coordinator.confirm({ requestId: c5.requestId }, 1).status, 'stale')
  assert.equal(versionChanged.installCalls, 0)
})

test('installer failure propagates, consumes the request, and retry requires a fresh confirmation', () => {
  const h = harness({ guard: { activeSshCount: 1 }, installThrows: true })
  const first = h.coordinator.request({}, 1)
  assert.throws(() => h.coordinator.confirm({ requestId: first.requestId }, 1), /installer failed/)
  assert.equal(h.installCalls, 1)
  assert.deepEqual(h.coordinator.confirm({ requestId: first.requestId }, 1), { status: 'stale' })
  assert.equal(h.installCalls, 1)

  const retry = h.coordinator.request({}, 1)
  assert.equal(retry.status, 'confirmation-required')
  assert.notEqual(retry.requestId, first.requestId)
  assert.throws(() => h.coordinator.confirm({ requestId: retry.requestId }, 1), /installer failed/)
  assert.equal(h.installCalls, 2)
})

test('a new request replaces the previous unanswered confirmation', () => {
  const h = harness({ guard: { activeSshCount: 1 } })
  const first = h.coordinator.request({}, 1)
  const second = h.coordinator.request({}, 1)
  assert.notEqual(first.requestId, second.requestId)
  assert.deepEqual(h.coordinator.confirm({ requestId: first.requestId }, 1), { status: 'stale' })
  assert.equal(h.coordinator.confirm({ requestId: second.requestId }, 1).status, 'installing')
  assert.equal(h.installCalls, 1)
})

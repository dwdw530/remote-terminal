import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acceptProgress,
  formatDurationMs,
  formatSeconds,
  frozenElapsedMs,
  phaseText,
  remainingSecondsAt,
  runOutcomeKey,
  storedOutcomeKey,
  storedVerificationKey,
  verificationConclusion
} from './runProgress.ts'

test('countdown ceils to seconds and clamps at zero', () => {
  assert.equal(remainingSecondsAt(78_000, 0), 78)
  assert.equal(remainingSecondsAt(78_000, 1_000), 77)
  assert.equal(remainingSecondsAt(78_001, 0), 79, 'partial seconds round up')
  assert.equal(remainingSecondsAt(500, 500), 0)
  assert.equal(remainingSecondsAt(500, 900), 0)
  assert.equal(formatSeconds(78), '01:18')
  assert.equal(formatSeconds(0), '00:00')
  assert.equal(formatSeconds(605), '10:05')
  assert.equal(formatDurationMs(125_900), '02:05')
  assert.equal(formatDurationMs(undefined), '--:--')
})

test('terminal elapsed times are frozen from the final progress budget', () => {
  const progress = { timeLimitMs: 300_000, remainingMs: 186_000 }
  assert.equal(frozenElapsedMs(progress), 114_000)
  assert.equal(frozenElapsedMs({ timeLimitMs: 300_000, remainingMs: 0 }), 300_000)
})

test('phase text keeps a single action per real state and shows check progress', () => {
  assert.equal(phaseText({ phase: 'preparing' }).key, '准备中')
  assert.equal(phaseText({ phase: 'waiting_model' }).key, '等待模型')
  assert.equal(phaseText({ phase: 'receiving' }).key, '正在接收')
  assert.equal(phaseText({ phase: 'tool' }, { toolName: 'exec_command' }).key, '正在调用 · {tool}')
  assert.equal(phaseText({ phase: 'awaiting_approval' }).key, '等待审批')
  assert.equal(phaseText({ phase: 'awaiting_question' }).key, '等待回答')
  const verifying = phaseText({ phase: 'verifying', checkIndex: 2, checkCount: 2 })
  assert.equal(verifying.key, '正在验收 · 第 {index} 项，共 {count} 项')
  assert.deepEqual(verifying.params, { index: 2, count: 2 })
  assert.equal(phaseText({ phase: 'stopping' }).key, '正在停止')
  // Terminal status wins over the stored phase.
  assert.equal(
    phaseText({ phase: 'finished' }, { status: 'completed' }).key,
    '已结束'
  )
})

test('outcome and verification labels distinguish all endings', () => {
  assert.equal(runOutcomeKey('completed'), '已结束')
  assert.equal(runOutcomeKey('failed'), '运行失败')
  assert.equal(runOutcomeKey('cancelled', 'user_stop'), '用户停止')
  assert.equal(runOutcomeKey('cancelled', 'disconnected'), '连接中断')
  assert.equal(runOutcomeKey('cancelled', 'time_limit'), '时间用尽')
  assert.equal(runOutcomeKey('max_steps', 'round_limit'), '轮次用尽')
  assert.equal(runOutcomeKey('interrupted', 'app_restart'), '应用中断')
  // Legacy rows without a recorded stop reason say so instead of guessing "user stop".
  assert.equal(storedOutcomeKey('cancelled', undefined), '已取消 · 原因未记录')
  assert.equal(storedOutcomeKey('failed'), '运行失败')

  assert.equal(storedVerificationKey('passed'), '通过')
  assert.equal(storedVerificationKey('failed'), '失败')
  assert.equal(storedVerificationKey('unverified'), '未验证')
  assert.equal(storedVerificationKey('not_configured'), '未配置验收')
  assert.equal(storedVerificationKey(undefined), '验收未记录')

  assert.equal(verificationConclusion(null), null)
  assert.equal(verificationConclusion({ configured: false }).key, '未配置验收')
  const failed = verificationConclusion({
    configured: true,
    status: 'failed',
    definitions: [
      { id: 'a', command: 'x', cwd: '/', expectedExitCode: 0 },
      { id: 'b', command: 'y', cwd: '/', expectedExitCode: 0 }
    ],
    checks: [{ status: 'passed' }, { status: 'failed' }],
    changeGeneration: 1,
    stale: false
  })
  assert.equal(failed.key, '验收失败 · {passed}/{total} 通过')
  assert.deepEqual(failed.params, { passed: 1, total: 2 })
  const passed = verificationConclusion({
    configured: true,
    status: 'passed',
    definitions: [],
    checks: [{ status: 'passed' }],
    changeGeneration: 0,
    stale: false
  })
  assert.equal(passed.key, '当时验收通过 · {passed}/{total} 通过')
  const unverified = verificationConclusion({
    configured: true,
    status: 'unverified',
    definitions: [],
    checks: [],
    changeGeneration: 0,
    stale: true
  })
  assert.equal(unverified.key, '未验证')
})

test('progress updates are accepted only for the right run and a newer revision', () => {
  const base = {
    runId: 'r1',
    revision: 3,
    phase: 'tool',
    phaseStartedAt: 1,
    round: 1,
    roundLimit: 12,
    remainingMs: 1000,
    timeLimitMs: 5000,
    toolCount: 1,
    omittedMessages: 0,
    lastActivityAt: 1
  }
  const stale = { ...base, revision: 2, phase: 'preparing' }
  const newer = { ...base, revision: 4, phase: 'waiting_model' }
  const other = { ...base, runId: 'r2', revision: 9 }
  assert.equal(acceptProgress(base, stale, 'r1'), base)
  assert.equal(acceptProgress(base, other, 'r1'), base)
  assert.equal(acceptProgress(base, newer, 'r1'), newer)
  assert.equal(acceptProgress(undefined, newer, 'r1'), newer)
})

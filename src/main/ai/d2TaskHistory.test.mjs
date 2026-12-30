import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, migrateDatabase } from '../store/migrations.ts'
import {
  AgentRunner,
  recoverInterruptedRuns,
  setAgentRunnerProductionDeps
} from './runner.ts'
import {
  appendMessage,
  clearHistory,
  conversationExists,
  createConversation,
  deleteConversation,
  ensureConversation,
  getMessagePage,
  getTaskDetail,
  listConversationMessages,
  listConversations,
  listTaskPage,
  setHistoryDbProvider
} from './history.ts'
import {
  TASK_SUMMARY_MAX_BYTES,
  TaskRecorder,
  parseTaskSummary
} from './taskRecord.ts'

class SimplePool {
  constructor() {
    this.connections = new Map()
    this.listeners = new Map()
  }
  connectionId(sessionId) {
    return this.connections.get(sessionId) ?? null
  }
  setConnection(sessionId, id) {
    if (id === null) this.connections.delete(sessionId)
    else this.connections.set(sessionId, id)
  }
  execIfConnected() {
    return Promise.resolve(null)
  }
  cancelExec() {
    return true
  }
  on(event, listener) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }
  off(event, listener) {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(
      event,
      list.filter((l) => l !== listener)
    )
    return this
  }
}

const baseProvider = {
  id: 'p1',
  name: 'Test Provider',
  apiProtocol: 'openai-completions',
  baseUrl: 'http://localhost:1/v1',
  model: 'test-model',
  supportsTools: true,
  stream: true,
  contextLimit: 128000,
  customHeaders: {},
  proxyMode: 'system',
  proxyUrl: '',
  hasKey: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

async function waitFor(predicate, label = 'condition', timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await flush()
  }
}

function toolCall(id, name, args) {
  return { id, name, arguments: JSON.stringify(args) }
}

function freshDb(version = 7) {
  const db = new DatabaseSync(':memory:')
  const list = version >= 7 ? MIGRATIONS : MIGRATIONS.filter((m) => m.version <= version)
  migrateDatabase(db, list)
  return db
}

function useDb(db) {
  setHistoryDbProvider(() => db)
  setAgentRunnerProductionDeps({ getDb: () => db })
}

function insertLegacyRun(db, row) {
  // v6 ai_runs columns
  db.prepare(
    `INSERT INTO ai_runs (id, session_id, provider_id, status, prompt, error, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.sessionId,
    'p1',
    row.status ?? 'completed',
    row.prompt ?? '',
    row.error ?? null,
    row.startedAt,
    row.endedAt ?? null
  )
}

function insertTaskRun(db, row) {
  db.prepare(
    `INSERT INTO ai_runs
       (id, session_id, provider_id, status, prompt, error, started_at, ended_at,
        conversation_id, user_message_id, verification_status, stop_reason, task_summary_json)
     VALUES (?, ?, 'p1', ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.sessionId,
    row.status,
    row.error ?? null,
    row.startedAt,
    row.endedAt ?? row.startedAt,
    row.conversationId,
    row.userMessageId,
    row.verificationStatus ?? null,
    row.stopReason ?? null,
    row.summaryJson ?? null
  )
}

function seedConversation(db, sessionId, title = 'conv') {
  const conv = createConversation(sessionId, title)
  return conv.id
}

function addUserMessage(db, conversationId, content, createdAt = new Date().toISOString()) {
  const res = db
    .prepare(
      'INSERT INTO ai_messages (conversation_id, role, content, reasoning_content, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(conversationId, 'user', content, null, createdAt)
  return Number(res.lastInsertRowid)
}

/* ------------------------------------------------------------------ */
/* B6: v6 → v7 migration and legacy rows                                */
/* ------------------------------------------------------------------ */

test('B6 v7 migration keeps legacy chat readable and hides unassociated rows', () => {
  const db = freshDb(6)
  useDb(db)
  try {
    // Legacy v6 data.
    const conv = createConversation('s1', 'legacy chat')
    const q1 = addUserMessage(db, conv.id, 'legacy question MARKER_OLD_Q_77', '2026-12-01T01:00:00.000Z')
    appendMessage(conv.id, 'assistant', 'legacy answer MARKER_OLD_A_88')
    insertLegacyRun(db, {
      id: 'legacy-run-1',
      sessionId: 's1',
      status: 'failed',
      prompt: 'legacy prompt MARKER_OLD_PROMPT_99',
      error: 'legacy error MARKER_OLD_ERR_11',
      startedAt: '2026-12-01T01:00:00.000Z',
      endedAt: '2026-12-01T01:02:00.000Z'
    })

    migrateDatabase(db)
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 8)

    // Legacy row keeps original columns untouched; new columns are NULL.
    const legacy = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get('legacy-run-1')
    assert.equal(legacy.prompt, 'legacy prompt MARKER_OLD_PROMPT_99')
    assert.equal(legacy.error, 'legacy error MARKER_OLD_ERR_11')
    assert.equal(legacy.conversation_id, null)
    assert.equal(legacy.user_message_id, null)
    assert.equal(legacy.verification_status, null)
    assert.equal(legacy.stop_reason, null)
    assert.equal(legacy.task_summary_json, null)

    // Old chat remains readable.
    const msgs = listConversationMessages(conv.id)
    assert.ok(msgs.some((m) => m.id === q1 && m.content.includes('MARKER_OLD_Q_77')))
    assert.equal(listConversations('s1').length, 1)

    // B6: an association-valid cancelled record with NULL verification/stop/summary.
    const q2 = addUserMessage(db, conv.id, 'verifiable cancelled question', '2026-12-02T01:00:00.000Z')
    insertTaskRun(db, {
      id: 'cancelled-linked-1',
      sessionId: 's1',
      status: 'cancelled',
      startedAt: '2026-12-02T01:00:00.000Z',
      conversationId: conv.id,
      userMessageId: q2
    })

    // List, search and counts expose only the verifiable record, never legacy rows.
    const all = listTaskPage({ sessionId: 's1' })
    assert.equal(all.total, 1)
    assert.equal(all.tasks.length, 1)
    assert.equal(all.tasks[0].runId, 'cancelled-linked-1')
    assert.equal(all.tasks[0].stopReason, undefined)
    assert.equal(all.tasks[0].verificationStatus, undefined)
    assert.equal(all.tasks[0].verificationPassed, undefined)

    assert.equal(listTaskPage({ sessionId: 's1', query: 'MARKER_OLD' }).total, 0)
    assert.equal(listTaskPage({ sessionId: 's1', query: 'MARKER_OLD_PROMPT' }).total, 0)
    assert.equal(listTaskPage({ sessionId: 's1', query: '1984' }).total, 0)
    assert.equal(getTaskDetail({ sessionId: 's1', runId: 'legacy-run-1' }), null)

    // Not classified into any specific verification filter.
    for (const filter of ['passed', 'failed', 'unverified', 'not_configured']) {
      assert.equal(
        listTaskPage({ sessionId: 's1', verificationFilter: filter }).total,
        0,
        `NULL verification must not be classified as ${filter}`
      )
    }
    assert.equal(listTaskPage({ sessionId: 's1', verificationFilter: 'all' }).total, 1)

    const detail = getTaskDetail({ sessionId: 's1', runId: 'cancelled-linked-1' })
    assert.ok(detail)
    assert.equal(detail.status, 'cancelled')
    assert.equal(detail.stopReason, undefined)
    assert.equal(detail.verificationStatus, undefined)
    assert.equal(detail.summary, null)
    assert.equal(detail.questionAvailable, true)
    assert.equal(detail.question, 'verifiable cancelled question')
    const json = JSON.stringify(detail)
    assert.equal(json.includes('MARKER_OLD'), false)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* B1: per-host task list, duplicate questions, pagination             */
/* ------------------------------------------------------------------ */

test('B1 task list paginates 31 items, isolates hosts and locates the exact question', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const convA = seedConversation(db, 's1', 'host A')
    const convB = seedConversation(db, 's2', 'host B')
    const base = Date.parse('2026-12-10T00:00:00.000Z')
    // 31 records on s1; two share one timestamp to exercise the id tie-breaker.
    // Two records in the same conversation repeat the exact same question.
    for (let i = 0; i < 31; i += 1) {
      const stamp = new Date(base + Math.floor(i / 2) * 1000).toISOString()
      const question = i === 4 || i === 5 ? 'repeat question same text' : `question ${i} of host A`
      const msgId = addUserMessage(db, convA, question, stamp)
      insertTaskRun(db, {
        id: `runA-${String(i).padStart(2, '0')}`,
        sessionId: 's1',
        status: i % 3 === 0 ? 'completed' : 'cancelled',
        startedAt: stamp,
        endedAt: new Date(Date.parse(stamp) + 5000).toISOString(),
        conversationId: convA,
        userMessageId: msgId,
        verificationStatus: i % 3 === 0 ? 'passed' : 'not_configured',
        stopReason: i % 3 === 0 ? null : 'user_stop',
        summaryJson: JSON.stringify({
          version: 1,
          rounds: 1,
          roundLimit: 12,
          toolCount: 0,
          changeCount: 0,
          omittedMessages: 0,
          events: [],
          ...(i % 3 === 0
            ? { verification: { configured: true, status: 'passed', passed: 1, total: 1, evaluatedAt: base, checks: [] } }
            : {})
        })
      })
    }
    // Other host with the same question text must never leak into s1 queries.
    const msgB = addUserMessage(db, convB, 'repeat question same text', '2026-12-11T00:00:00.000Z')
    insertTaskRun(db, {
      id: 'runB-1',
      sessionId: 's2',
      status: 'completed',
      startedAt: '2026-12-11T00:00:00.000Z',
      conversationId: convB,
      userMessageId: msgB,
      verificationStatus: 'passed'
    })
    // Host s1 run pointing at host s2's conversation (invalid ownership) must be hidden.
    insertTaskRun(db, {
      id: 'runA-cross',
      sessionId: 's1',
      status: 'completed',
      startedAt: '2026-12-12T00:00:00.000Z',
      conversationId: convB,
      userMessageId: msgB,
      verificationStatus: 'passed'
    })

    const total = listTaskPage({ sessionId: 's1' }).total
    assert.equal(total, 31)
    const page1 = listTaskPage({ sessionId: 's1', limit: 30 })
    assert.equal(page1.tasks.length, 30)
    assert.ok(page1.nextCursor)
    const page2 = listTaskPage({ sessionId: 's1', limit: 30, cursor: page1.nextCursor })
    assert.equal(page2.tasks.length, 1)
    assert.equal(page2.nextCursor, null)
    const ids = [...page1.tasks, ...page2.tasks].map((t) => t.runId)
    assert.equal(new Set(ids).size, 31)
    assert.equal(ids.includes('runA-cross'), false)
    // Ordering: started_at DESC, id DESC. The oldest item is on page 2.
    assert.equal(ids[ids.length - 1], 'runA-00')
    assert.ok(page1.tasks.every((t) => t.sessionId === 's1'))

    // Two identical questions in one conversation are separate records.
    const repeated = listTaskPage({ sessionId: 's1', query: 'repeat question same text' })
    assert.equal(repeated.total, 2)
    assert.equal(new Set(repeated.tasks.map((t) => t.runId)).size, 2)
    assert.ok(repeated.tasks.every((t) => t.userMessageId > 0))

    // Literal search: % and _ are not wildcards.
    const msgPct = addUserMessage(db, convA, 'disk 100% full alert', '2026-12-13T00:00:00.000Z')
    insertTaskRun(db, {
      id: 'runA-pct',
      sessionId: 's1',
      status: 'completed',
      startedAt: '2026-12-13T00:00:00.000Z',
      conversationId: convA,
      userMessageId: msgPct,
      verificationStatus: 'passed'
    })
    const msgPlain = addUserMessage(db, convA, 'disk 100 full alert', '2026-12-13T00:00:01.000Z')
    insertTaskRun(db, {
      id: 'runA-plain',
      sessionId: 's1',
      status: 'completed',
      startedAt: '2026-12-13T00:00:01.000Z',
      conversationId: convA,
      userMessageId: msgPlain,
      verificationStatus: 'passed'
    })
    assert.equal(listTaskPage({ sessionId: 's1', query: '100%' }).total, 1)
    assert.equal(listTaskPage({ sessionId: 's1', query: '100%' }).tasks[0].runId, 'runA-pct')

    // Filters intersect run status and verification status.
    const failedCompleted = listTaskPage({
      sessionId: 's1',
      runStatus: 'completed',
      verificationFilter: 'passed'
    })
    const cancelledNotConfigured = listTaskPage({
      sessionId: 's1',
      runStatus: 'cancelled',
      verificationFilter: 'not_configured'
    })
    assert.ok(failedCompleted.total > 0)
    assert.ok(cancelledNotConfigured.total > 0)
    assert.ok(failedCompleted.tasks.every((t) => t.status === 'completed'));
    assert.ok(cancelledNotConfigured.tasks.every((t) => t.status === 'cancelled'))
    assert.throws(() => listTaskPage({ sessionId: 's1', runStatus: 'bogus' }), /无效的运行状态筛选/)
    assert.throws(
      () => listTaskPage({ sessionId: 's1', verificationFilter: 'bogus' }),
      /无效的验收状态筛选/
    )
    assert.throws(() => listTaskPage({ sessionId: '' }), /缺少会话 ID/)
    assert.throws(() => listTaskPage({ sessionId: 's1', limit: 51 }), /无效的分页大小/)

    // Cross-host queries are rejected / return nothing.
    assert.equal(listTaskPage({ sessionId: 's2' }).total, 1)
    assert.equal(listTaskPage({ sessionId: 's2' }).tasks[0].runId, 'runB-1')
    assert.equal(getTaskDetail({ sessionId: 's2', runId: 'runA-00' }), null)
    assert.equal(getTaskDetail({ sessionId: 's1', runId: 'runA-cross' }), null)
    assert.equal(getTaskDetail({ sessionId: 's1', runId: 'runB-1' }), null)

    // Locate the exact original message via the existing aroundId paging.
    const detail = getTaskDetail({ sessionId: 's1', runId: 'runA-04' })
    assert.ok(detail)
    const page = getMessagePage({
      sessionId: 's1',
      conversationId: detail.conversationId,
      aroundId: detail.userMessageId,
      limit: 10
    })
    assert.equal(page.exists, true)
    assert.ok(page.messages.some((m) => m.id === detail.userMessageId && m.content === 'repeat question same text'))
    // Wrong host cannot read that conversation preview.
    const forged = getMessagePage({
      sessionId: 's2',
      conversationId: detail.conversationId,
      aroundId: detail.userMessageId,
      limit: 10
    })
    assert.equal(forged.exists, false)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* B2: frozen verification across reconnect, three outcomes            */
/* ------------------------------------------------------------------ */

function createRunner(db, options = {}) {
  const pool = options.pool ?? new SimplePool()
  const events = []
  const chatCalls = []
  const executeCalls = []
  const responses = options.responses ?? [{ content: 'done', toolCalls: [], finishReason: 'stop' }]
  let chatIndex = 0
  const provider = { ...baseProvider, ...(options.provider ?? {}) }
  const runner = new AgentRunner({
    pool,
    getDb: () => db,
    getProviderWithKey: async () => ({ record: provider, apiKey: 'test-key' }),
    chatCompletion: async (o) => {
      chatCalls.push(o)
      const next = responses[Math.min(chatIndex, responses.length - 1)]
      chatIndex += 1
      if (typeof next === 'function') return next(o)
      return next
    },
    executeTool: async (name, rawArgs, ctx) => {
      executeCalls.push({ name, rawArgs, ctx })
      if (options.executeTool) return options.executeTool(name, rawArgs, ctx)
      return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
    },
    ensureConversation,
    listConversationMessages: (conversationId) => listConversationMessages(conversationId),
    appendMessage,
    shouldSaveHistory: () => true,
    conversationExists,
    getSessionHost: () => '10.0.0.5',
    getLanguage: () => 'zh',
    translate: (message) => message,
    runRoundLimit: options.runRoundLimit
  })
  runner.on('event', (event) => events.push(event))
  return { runner, db, pool, events, chatCalls, executeCalls }
}

test('B2 passed, failed and unverified conclusions stay frozen after reconnect', async () => {
  const checks = [
    { id: 'check-1', command: 'ls /nonce-dir-A', cwd: '/', expectedExitCode: 0 },
    { id: 'check-2', command: 'ls /nonce-dir-B', cwd: '/', expectedExitCode: 0 }
  ]
  const start = (runner, prompt) =>
    runner.start({
      providerId: 'p1',
      sessionId: 's1',
      prompt,
      analyzeOnly: false,
      verificationChecks: checks
    })

  // 1) Passed.
  {
    const db = freshDb(7)
    useDb(db)
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    const { runner, events } = createRunner(db, { pool })
    const snap = start(runner, 'checks pass')
    await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'pass completion')
    const finished = events.find((e) => e.type === 'run_finished')
    assert.equal(finished.verification.status, 'passed')
    // Reconnect with a new connection generation; conclusions must not be rewritten.
    pool.setConnection('s1', 2)
    assert.equal(runner.getRun(snap.runId).verification.status, 'passed')
    assert.equal(runner.listRuns().find((r) => r.runId === snap.runId).verification.status, 'passed')
    const detail = getTaskDetail({ sessionId: 's1', runId: snap.runId })
    assert.equal(detail.verificationStatus, 'passed')
    assert.equal(detail.summary.verification.status, 'passed')
    assert.equal(detail.summary.verification.passed, 2)
    assert.equal(detail.summary.verification.total, 2)
    const list = listTaskPage({ sessionId: 's1' })
    assert.equal(list.tasks[0].verificationStatus, 'passed')
    assert.equal(list.tasks[0].verificationPassed, 2)
    assert.equal(list.tasks[0].verificationTotal, 2)
    // History records never expose commands/arguments and cannot be executed/approved.
    const text = JSON.stringify({ detail, list })
    assert.equal(text.includes('/nonce-dir-A'), false)
    assert.equal(text.includes('/nonce-dir-B'), false)
    assert.equal('pendingApproval' in detail, false)
    assert.equal('commands' in detail, false)
    db.close()
  }

  // 2) Failed: one check has a mismatching exit code.
  {
    const db = freshDb(7)
    useDb(db)
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    let checkRuns = 0
    const { runner, events } = createRunner(db, {
      pool,
      executeTool: async (name, rawArgs) => {
        if (name === 'exec_command') {
          checkRuns += 1
          const args = JSON.parse(rawArgs)
          if (args.command.includes('nonce-dir-B')) {
            return { output: 'bad', outcome: { kind: 'non_zero_exit', exitCode: 2 } }
          }
        }
        return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
      }
    })
    const snap = start(runner, 'checks fail')
    await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'fail completion')
    const finished = events.find((e) => e.type === 'run_finished')
    assert.equal(finished.verification.status, 'failed')
    pool.setConnection('s1', 2)
    assert.equal(runner.getRun(snap.runId).verification.status, 'failed')
    const detail = getTaskDetail({ sessionId: 's1', runId: snap.runId })
    assert.equal(detail.verificationStatus, 'failed')
    assert.equal(detail.summary.verification.status, 'failed')
    assert.equal(detail.summary.verification.passed, 1)
    assert.equal(detail.summary.verification.total, 2)
    assert.equal(detail.summary.verification.checks[1].status, 'failed')
    assert.equal(detail.summary.verification.checks[1].exitCode, 2)
    assert.ok(checkRuns >= 2)
    db.close()
  }

  // 3) Unverified: connection lost while running the end-of-run checks.
  {
    const db = freshDb(7)
    useDb(db)
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    const { runner, events } = createRunner(db, {
      pool,
      executeTool: async (name, rawArgs) => {
        if (name === 'exec_command') {
          return {
            output: '',
            error: '连接中断',
            outcome: { kind: 'connection_lost', resultUnknown: true }
          }
        }
        return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
      }
    })
    const snap = start(runner, 'checks unknown')
    await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'unknown completion')
    const finished = events.find((e) => e.type === 'run_finished')
    assert.equal(finished.verification.status, 'unverified')
    // Reconnect to a new generation: the frozen conclusion stays unverified.
    pool.setConnection('s1', 2)
    assert.equal(runner.getRun(snap.runId).verification.status, 'unverified')
    const detail = getTaskDetail({ sessionId: 's1', runId: snap.runId })
    assert.equal(detail.verificationStatus, 'unverified')
    assert.equal(detail.summary.verification.status, 'unverified')
    assert.ok(detail.summary.verification.checks.every((c) => c.status === 'unverified'))
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* B3: write failures, corrupt records, oversize caps, interruption     */
/* ------------------------------------------------------------------ */

test('B3 summary stays within 64 KiB and reports omitted events', () => {
  const recorder = new TaskRecorder({
    startedAt: 1_000,
    roundLimit: 12,
    sourceCounts: [{ kind: 'file_snippet', count: 2 }]
  })
  recorder.setRounds(3)
  recorder.setToolCount(5)
  for (let i = 1; i <= 150; i += 1) {
    recorder.addCheck(
      {
        checkId: `check-${i}`,
        command: 'NONCE_CMD_XYZ',
        cwd: '/',
        expectedExitCode: 0,
        expectedOutputContains: '中'.repeat(160),
        status: 'failed',
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        truncated: true,
        connectionId: 1,
        changeGeneration: 0,
        executedAt: 1_000 + i,
        exitCodeOnly: false,
        stale: true,
        reason: '原'.repeat(200)
      },
      (i % 6) + 1,
      1_000 + i
    )
  }
  const { summary, json, trimmed } = recorder.finalize({
    stopReason: 'user_stop',
    durationMs: 4200,
    incomplete: false
  })
  assert.equal(trimmed, true)
  assert.ok(Buffer.byteLength(json, 'utf8') <= TASK_SUMMARY_MAX_BYTES)
  assert.ok(summary.omittedEvents > 0)
  assert.ok(summary.events.length < 150)
  assert.ok(summary.events.every((e) => e.kind === 'check'))
  const parsed = parseTaskSummary(json)
  assert.equal(parsed.corrupt, false)
  assert.equal(parsed.summary.omittedEvents, summary.omittedEvents)
  assert.equal(parsed.summary.stopReason, 'user_stop')
  assert.equal(parsed.summary.durationMs, 4200)
  // No free-text command/path/body is recorded in events or the summary.
  assert.equal(json.includes('NONCE_CMD_XYZ'), false)
})

test('B3 corrupt summary degrades to summaryCorrupt without crashing pages', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const conv = seedConversation(db, 's1')
    const msg = addUserMessage(db, conv, 'corrupt record question')
    insertTaskRun(db, {
      id: 'corrupt-run',
      sessionId: 's1',
      status: 'completed',
      startedAt: '2026-12-20T00:00:00.000Z',
      conversationId: conv,
      userMessageId: msg,
      verificationStatus: 'passed',
      summaryJson: '{not valid json'
    })
    const list = listTaskPage({ sessionId: 's1' })
    assert.equal(list.total, 1)
    assert.equal(list.tasks[0].runId, 'corrupt-run')
    const detail = getTaskDetail({ sessionId: 's1', runId: 'corrupt-run' })
    assert.equal(detail.summary, null)
    assert.equal(detail.summaryCorrupt, true)
    assert.equal(detail.verificationStatus, 'passed')
    assert.equal(detail.questionAvailable, true)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('B3 local write failures degrade clearly without re-running remote actions', async () => {
  // Insert failure: result stays visible in memory, recordState not_saved.
  {
    const db = freshDb(7)
    useDb(db)
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    const wrapped = {
      prepare(sql) {
        if (sql.includes('INSERT INTO ai_runs')) {
          return {
            run: () => {
              throw new Error('disk full')
            },
            get: (...a) => db.prepare(sql).get(...a),
            all: (...a) => db.prepare(sql).all(...a)
          }
        }
        return db.prepare(sql)
      }
    }
    const events = []
    const executeCalls = []
    const runner = new AgentRunner({
      pool,
      getDb: () => wrapped,
      getProviderWithKey: async () => ({ record: baseProvider, apiKey: 'k' }),
      chatCompletion: async () => ({
        content: '',
        toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
        finishReason: 'tool_calls'
      }),
      executeTool: async (name) => {
        executeCalls.push(name)
        return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
      },
      ensureConversation,
      listConversationMessages: (id) => listConversationMessages(id),
      appendMessage,
      shouldSaveHistory: () => true,
      conversationExists,
      getSessionHost: () => '10.0.0.5',
      getLanguage: () => 'zh',
      translate: (m) => m,
      runRoundLimit: 1
    })
    runner.on('event', (e) => events.push(e))
    const snap = runner.start({
      providerId: 'p1',
      sessionId: 's1',
      prompt: 'insert fail',
      analyzeOnly: false
    })
    await waitFor(() => runner.getRun(snap.runId)?.status === 'max_steps', 'round limit finish')
    const final = runner.getRun(snap.runId)
    assert.equal(final.recordState, 'not_saved')
    assert.equal(final.progress.recordState, 'not_saved')
    // The remote tool executed exactly once; write failures never re-trigger it.
    assert.equal(executeCalls.length, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs').get().c, 0)
    assert.equal(events.filter((e) => e.type === 'run_finished').length, 1)
    db.close()
  }

  // Intermediate summary failure keeps the run going and marks the record incomplete.
  {
    const db = freshDb(7)
    useDb(db)
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    const wrapped = {
      prepare(sql) {
        if (sql.includes('UPDATE ai_runs SET task_summary_json')) {
          return {
            run: () => {
              throw new Error('disk full')
            },
            get: (...a) => db.prepare(sql).get(...a),
            all: (...a) => db.prepare(sql).all(...a)
          }
        }
        return db.prepare(sql)
      }
    }
    const events = []
    const runner = new AgentRunner({
      pool,
      getDb: () => wrapped,
      getProviderWithKey: async () => ({ record: baseProvider, apiKey: 'k' }),
      chatCompletion: async () => ({
        content: '',
        toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
        finishReason: 'tool_calls'
      }),
      executeTool: async () => ({ output: 'ok', outcome: { kind: 'success', exitCode: 0 } }),
      ensureConversation,
      listConversationMessages: (id) => listConversationMessages(id),
      appendMessage,
      shouldSaveHistory: () => true,
      conversationExists,
      getSessionHost: () => '10.0.0.5',
      getLanguage: () => 'zh',
      translate: (m) => m,
      runRoundLimit: 1
    })
    runner.on('event', (e) => events.push(e))
    const snap = runner.start({
      providerId: 'p1',
      sessionId: 's1',
      prompt: 'summary fail',
      analyzeOnly: false
    })
    await waitFor(() => runner.getRun(snap.runId)?.status === 'max_steps', 'round limit finish')
    const final = runner.getRun(snap.runId)
    assert.equal(final.recordState, 'incomplete')
    const row = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(snap.runId)
    assert.equal(row.status, 'max_steps')
    assert.equal(row.stop_reason, 'round_limit')
    const parsed = parseTaskSummary(row.task_summary_json)
    assert.equal(parsed.summary.incomplete, true)
    const detail = getTaskDetail({ sessionId: 's1', runId: snap.runId })
    assert.equal(detail.recordIncomplete, true)
    void events
    db.close()
  }
})

test('B3 interrupted runs are marked app_restart and show missing verification', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const conv = seedConversation(db, 's1')
    const msg = addUserMessage(db, conv, 'will be interrupted')
    insertTaskRun(db, {
      id: 'running-run',
      sessionId: 's1',
      status: 'running',
      startedAt: '2026-12-21T00:00:00.000Z',
      endedAt: null,
      conversationId: conv,
      userMessageId: msg,
      summaryJson: JSON.stringify({
        version: 1,
        rounds: 1,
        roundLimit: 12,
        toolCount: 1,
        changeCount: 0,
        omittedMessages: 0,
        events: []
      })
    })
    assert.equal(listTaskPage({ sessionId: 's1' }).total, 0, 'running rows are not listed')
    recoverInterruptedRuns()
    const row = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get('running-run')
    assert.equal(row.status, 'interrupted')
    assert.equal(row.stop_reason, 'app_restart')
    assert.equal(row.error, 'app_restart')
    assert.ok(row.ended_at)
    const detail = getTaskDetail({ sessionId: 's1', runId: 'running-run' })
    assert.equal(detail.status, 'interrupted')
    assert.equal(detail.stopReason, 'app_restart')
    assert.equal(detail.verificationStatus, undefined)
    assert.equal(listTaskPage({ sessionId: 's1', verificationFilter: 'passed' }).total, 0)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* B4: deletion, clear history, rollback, active-run guard             */
/* ------------------------------------------------------------------ */

test('B4 deleting a conversation removes only its own messages and task records', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const conv1 = seedConversation(db, 's1', 'one')
    const conv2 = seedConversation(db, 's1', 'two')
    const convOther = seedConversation(db, 's2', 'other')
    const m1 = addUserMessage(db, conv1, 'q1')
    const m2 = addUserMessage(db, conv2, 'q2')
    const m3 = addUserMessage(db, convOther, 'q3')
    insertTaskRun(db, { id: 'r1', sessionId: 's1', status: 'completed', startedAt: '2026-12-22T00:00:00Z', conversationId: conv1, userMessageId: m1, verificationStatus: 'passed' })
    insertTaskRun(db, { id: 'r2', sessionId: 's1', status: 'completed', startedAt: '2026-12-22T00:00:01Z', conversationId: conv2, userMessageId: m2, verificationStatus: 'passed' })
    insertTaskRun(db, { id: 'r3', sessionId: 's2', status: 'completed', startedAt: '2026-12-22T00:00:02Z', conversationId: convOther, userMessageId: m3, verificationStatus: 'passed' })
    // A legacy row without association must never be touched by this deletion.
    insertLegacyRun(db, { id: 'legacy-keep', sessionId: 's1', prompt: 'legacy keep', startedAt: '2026-12-01T00:00:00Z' })
    // Audit rows are independent.
    db.prepare(
      `INSERT INTO ai_audit_log (run_id, session_id, tool_name, command, risk_level, approval, result_summary, created_at)
       VALUES ('r1', 's1', 'exec_command', 'ls', 'low', 'auto', 'ok', '2026-12-22T00:00:00Z')`
    ).run()

    // Wrong host cannot delete conv1.
    assert.equal(deleteConversation(conv1, 's2'), false)
    assert.ok(conversationExists('s1', conv1))

    assert.equal(deleteConversation(conv1, 's1'), true)
    assert.equal(conversationExists('s1', conv1), false)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE conversation_id = ?').get(conv1).c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r1').c, 0)
    // Other conversation, other host, legacy row and audit remain.
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r2').c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r3').c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('legacy-keep').c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_audit_log').get().c, 1)
    assert.equal(listTaskPage({ sessionId: 's1' }).total, 1)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('B4 clear history removes linked task records for that host only and preserves legacy rows', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const c1 = seedConversation(db, 's1')
    const c2 = seedConversation(db, 's2')
    const m1 = addUserMessage(db, c1, 'q1')
    const m2 = addUserMessage(db, c2, 'q2')
    insertTaskRun(db, { id: 'r1', sessionId: 's1', status: 'completed', startedAt: '2026-12-22T00:00:00Z', conversationId: c1, userMessageId: m1, verificationStatus: 'passed' })
    insertTaskRun(db, { id: 'r2', sessionId: 's2', status: 'completed', startedAt: '2026-12-22T00:00:01Z', conversationId: c2, userMessageId: m2, verificationStatus: 'passed' })
    insertLegacyRun(db, { id: 'legacy-s1', sessionId: 's1', prompt: 'legacy retained', startedAt: '2026-12-01T00:00:00Z' })

    clearHistory('s1')
    assert.equal(listConversations('s1').length, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r1').c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r2').c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('legacy-s1').c, 1)
    assert.equal(listConversations('s2').length, 1)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('B4 transaction failure rolls back messages, conversation and task rows together', () => {
  const db = freshDb(7)
  useDb(db)
  try {
    const conv = seedConversation(db, 's1')
    const msg = addUserMessage(db, conv, 'q')
    insertTaskRun(db, { id: 'r1', sessionId: 's1', status: 'completed', startedAt: '2026-12-22T00:00:00Z', conversationId: conv, userMessageId: msg, verificationStatus: 'passed' })
    db.exec(
      `CREATE TRIGGER fail_ai_runs_delete BEFORE DELETE ON ai_runs
       BEGIN SELECT RAISE(ABORT, 'boom'); END;`
    )
    assert.throws(() => deleteConversation(conv, 's1'), /boom/)
    assert.ok(conversationExists('s1', conv))
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE conversation_id = ?').get(conv).c, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r1').c, 1)
    db.exec('DROP TRIGGER fail_ai_runs_delete')
    assert.equal(deleteConversation(conv, 's1'), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_runs WHERE id = ?').get('r1').c, 0)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('B4 an active run blocks history mutation until it finishes', async () => {
  const db = freshDb(7)
  useDb(db)
  const pool = new SimplePool()
  pool.setConnection('s1', 1)
  const conv = seedConversation(db, 's1')
  const { runner, events } = createRunner(db, {
    pool,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/lock.txt', content: 'x' })],
        finishReason: 'tool_calls'
      }
    ]
  })
  const snap = runner.start({
    providerId: 'p1',
    sessionId: 's1',
    conversationId: conv,
    prompt: 'running task',
    analyzeOnly: false
  })
  await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval')
  // The IPC delete/clear handlers reject when this guard is true.
  assert.equal(runner.hasActiveRunForSession('s1'), true)
  runner.cancel(snap.runId)
  await waitFor(() => runner.getRun(snap.runId)?.status === 'cancelled', 'finish')
  assert.equal(runner.hasActiveRunForSession('s1'), false)
  db.close()
})

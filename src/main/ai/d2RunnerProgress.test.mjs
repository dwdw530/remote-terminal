import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrateDatabase } from '../store/migrations.ts'
import {
  AgentRunner,
  compressContextMessagesDetailed,
  setAgentRunnerProductionDeps
} from './runner.ts'
import {
  appendMessage,
  conversationExists,
  ensureConversation,
  listConversationMessages,
  listTaskPage,
  getTaskDetail,
  setHistoryDbProvider
} from './history.ts'
import { parseTaskSummary } from './taskRecord.ts'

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
  emitState(sessionId, state) {
    for (const listener of this.listeners.get('state') ?? []) listener(sessionId, state)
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

function createDb() {
  const db = new DatabaseSync(':memory:')
  migrateDatabase(db)
  setHistoryDbProvider(() => db)
  setAgentRunnerProductionDeps({ getDb: () => db })
  return db
}

function createRunner(options = {}) {
  const db = options.db ?? createDb()
  const pool = options.pool ?? new SimplePool()
  const events = []
  const chatCalls = []
  const executeCalls = []
  const responses = options.responses ?? [{ content: 'done', toolCalls: [], finishReason: 'stop' }]
  let chatIndex = 0
  const provider = { ...baseProvider, ...(options.provider ?? {}) }
  const runner = new AgentRunner({
    pool,
    getDb: options.getDb ?? (() => db),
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
    shouldSaveHistory: options.shouldSaveHistory,
    conversationExists,
    getSessionHost: () => options.host ?? '10.0.0.5',
    getLanguage: () => 'zh',
    translate: (message) => message,
    readWriteTarget: options.readWriteTarget,
    runTimeLimitMs: options.runTimeLimitMs,
    runRoundLimit: options.runRoundLimit
  })
  runner.on('event', (event) => events.push(event))
  return { runner, db, pool, events, chatCalls, executeCalls }
}

function startInput(sessionId, prompt, extra = {}) {
  return {
    providerId: 'p1',
    sessionId,
    prompt,
    analyzeOnly: false,
    ...extra
  }
}

function callRows(db) {
  return db
    .prepare('SELECT * FROM ai_runs ORDER BY started_at ASC')
    .all()
}

/* ------------------------------------------------------------------ */
/* A1: 3 tool calls in one round + 2 auto checks = 1 model round       */
/* ------------------------------------------------------------------ */

test('A1 one round with 3 tool calls and 2 automatic checks counts one round', async () => {
  const { runner, db, pool, events, chatCalls, executeCalls } = createRunner({
    responses: [
      {
        content: '',
        toolCalls: [
          toolCall('c1', 'write_file', { path: '/tmp/app.conf', content: 'width=320\n' }),
          toolCall('c2', 'list_dir', { path: '/tmp' }),
          toolCall('c3', 'read_file', { path: '/tmp/readme.txt' })
        ],
        finishReason: 'tool_calls'
      },
      { content: 'done', toolCalls: [], finishReason: 'stop' }
    ],
    executeTool: async (name) => {
      if (name === 'write_file') return { output: 'written', outcome: { kind: 'written', wrote: true } }
      if (name === 'exec_command') return { output: 'checked', outcome: { kind: 'success', exitCode: 0 } }
      return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
    }
  })
  pool.setConnection('s1', 1)
  const snap = runner.start(
    startInput('s1', 'change width', {
      verificationChecks: [
        { id: 'check-1', command: 'ls /tmp', cwd: '/', expectedExitCode: 0 },
        { id: 'check-2', command: 'ls /', cwd: '/', expectedExitCode: 0 }
      ]
    })
  )
  await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval request')
  const request = events.find((e) => e.type === 'approval_request').request
  assert.equal(
    runner.resolveApproval({ requestId: request.requestId, decision: 'approved', argsHash: request.argsHash }),
    true
  )
  await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'run completion')

  // 2 model requests (initial + final), not 4.
  assert.equal(chatCalls.length, 2)
  const final = runner.getRun(snap.runId)
  assert.equal(final.progress.round, 2)
  assert.equal(final.progress.toolCount, 3)
  assert.equal(final.verification.configured, true)
  assert.equal(final.verification.status, 'passed')
  assert.equal(final.verification.checks.length, 2)

  const progressEvents = events.filter((e) => e.type === 'run_progress' && e.runId === snap.runId)
  const revisions = progressEvents.map((e) => e.progress.revision)
  for (let i = 1; i < revisions.length; i += 1) {
    assert.ok(revisions[i] > revisions[i - 1], 'progress revisions must strictly increase')
  }
  const verifying = progressEvents.filter((e) => e.progress.phase === 'verifying')
  assert.ok(verifying.length >= 2, 'verifying phase emitted from real check entry')
  assert.ok(verifying.some((e) => e.progress.checkIndex === 1 && e.progress.checkCount === 2))
  assert.ok(verifying.some((e) => e.progress.checkIndex === 2 && e.progress.checkCount === 2))
  // 3 model-visible tool executions + 2 checks = 5 executeTool calls; checks do not add rounds.
  assert.equal(executeCalls.length, 5)

  const taskPage = listTaskPage({ sessionId: 's1' })
  assert.equal(taskPage.total, 1)
  assert.equal(taskPage.tasks[0].status, 'completed')
  assert.equal(taskPage.tasks[0].verificationStatus, 'passed')
  assert.equal(taskPage.tasks[0].verificationPassed, 2)
  assert.equal(taskPage.tasks[0].verificationTotal, 2)
  const row = callRows(db)[0]
  assert.equal(row.prompt, '')
  const { summary } = parseTaskSummary(row.task_summary_json)
  assert.equal(summary.rounds, 2)
  assert.equal(summary.toolCount, 3)
  assert.equal(summary.changeCount, 1)
  assert.equal(summary.verification.passed, 2)
})

/* ------------------------------------------------------------------ */
/* A2: 5-minute budget while awaiting approval / question             */
/* ------------------------------------------------------------------ */

test('A2 time limit while awaiting approval ends once and rejects late responses', async () => {
  const { runner, db, pool, events, executeCalls } = createRunner({
    runTimeLimitMs: 80,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/x.txt', content: 'hello' })],
        finishReason: 'tool_calls'
      },
      { content: 'done', toolCalls: [], finishReason: 'stop' }
    ]
  })
  pool.setConnection('s1', 1)
  const snap = runner.start(startInput('s1', 'write x'))
  await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval request')
  const request = events.find((e) => e.type === 'approval_request').request
  await waitFor(() => events.some((e) => e.type === 'run_finished'), 'timeout finish', 1500)
  // Give the loop a chance to unwind if it misbehaves.
  await new Promise((r) => setTimeout(r, 30))

  const finished = events.filter((e) => e.type === 'run_finished')
  assert.equal(finished.length, 1)
  assert.equal(finished[0].status, 'cancelled')
  assert.equal(finished[0].stopReason, 'time_limit')
  assert.equal(finished[0].error, '运行超过 5 分钟上限，已自动停止')
  assert.equal(executeCalls.length, 0, 'approved action must never run after timeout')
  assert.equal(runner.pendingApprovalCount(), 0)
  assert.equal(runner.hasActiveRunForSession('s1'), false)
  const resolved = events.find((e) => e.type === 'approval_resolved')
  assert.equal(resolved.cancelled, true)
  const late = runner.resolveApproval({
    requestId: request.requestId,
    decision: 'approved',
    argsHash: request.argsHash
  })
  assert.equal(late, false)
  const tool = events.filter((e) => e.type === 'tool_update').at(-1).call
  assert.equal(tool.status, 'cancelled')
  assert.equal(tool.approval, 'cancelled')
  assert.ok(!db.prepare('SELECT * FROM ai_audit_log').all().some((r) => r.approval === 'rejected'))
  const row = callRows(db)[0]
  assert.equal(row.status, 'cancelled')
  assert.equal(row.stop_reason, 'time_limit')
  assert.equal(row.error, 'time_limit')
  const snapAfter = runner.getRun(snap.runId)
  assert.equal(snapAfter.pendingApproval, null)
})

test('A2 time limit while awaiting a question ends without user input', async () => {
  const { runner, db, pool, events } = createRunner({
    runTimeLimitMs: 80,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'ask_user', { question: 'Which port?' })],
        finishReason: 'tool_calls'
      },
      { content: 'done', toolCalls: [], finishReason: 'stop' }
    ],
    executeTool: async (name, rawArgs, ctx) => {
      if (name === 'ask_user') {
        const answer = await ctx.askUser('Which port?', ['80', '443'])
        return { output: `answer=${answer}` }
      }
      return { output: 'ok' }
    }
  })
  pool.setConnection('s1', 1)
  const snap = runner.start(startInput('s1', 'ask'))
  await waitFor(() => events.some((e) => e.type === 'question_request'), 'question request')
  const request = events.find((e) => e.type === 'question_request').request
  await waitFor(() => events.some((e) => e.type === 'run_finished'), 'timeout finish', 1500)
  await new Promise((r) => setTimeout(r, 30))
  const finished = events.filter((e) => e.type === 'run_finished')
  assert.equal(finished.length, 1)
  assert.equal(finished[0].status, 'cancelled')
  assert.equal(finished[0].stopReason, 'time_limit')
  const resolved = events.find((e) => e.type === 'question_resolved')
  assert.equal(resolved.cancelled, true)
  assert.equal(runner.resolveQuestion({ requestId: request.requestId, answer: '443' }), false)
  assert.equal(runner.getRun(snap.runId).pendingQuestion, null)
  const row = callRows(db)[0]
  assert.equal(row.stop_reason, 'time_limit')
  // The internal empty answer must not be recorded as a user answer or rejection.
  assert.ok(!events.some((e) => e.type === 'tool_update' && /拒绝/.test(e.call.error ?? '')))
})

/* ------------------------------------------------------------------ */
/* A3: reject / user stop / disconnect / stop during end checks        */
/* ------------------------------------------------------------------ */

test('A3 rejection, user stop, disconnect and stop during end checks stay distinguishable', async () => {
  // 1) Rejection: only that call is rejected; the run may still finish normally.
  {
    const { runner, db, pool, events } = createRunner({
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/a.txt', content: 'x' })],
          finishReason: 'tool_calls'
        },
        { content: 'done', toolCalls: [], finishReason: 'stop' }
      ]
    })
    pool.setConnection('s1', 1)
    const snap = runner.start(startInput('s1', 'write a'))
    await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval request')
    const req = events.find((e) => e.type === 'approval_request').request
    runner.resolveApproval({ requestId: req.requestId, decision: 'rejected' })
    await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'completion')
    const call = events.filter((e) => e.type === 'tool_update').at(-1).call
    assert.equal(call.status, 'rejected')
    assert.equal(call.approval, 'rejected')
    const row = callRows(db)[0]
    assert.equal(row.status, 'completed')
    assert.equal(row.stop_reason, null)
  }

  // 2) User stop while awaiting approval.
  {
    const { runner, db, pool, events } = createRunner({
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/b.txt', content: 'x' })],
          finishReason: 'tool_calls'
        }
      ]
    })
    pool.setConnection('s1', 1)
    const snap = runner.start(startInput('s1', 'write b'))
    await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval request')
    assert.equal(runner.hasActiveRunForSession('s1'), true)
    assert.equal(runner.cancel(snap.runId), true)
    await waitFor(() => runner.getRun(snap.runId)?.status === 'cancelled', 'cancel finish')
    const row = callRows(db)[0]
    assert.equal(row.stop_reason, 'user_stop')
    assert.equal(events.filter((e) => e.type === 'run_finished').length, 1)
    // A second cancel does nothing.
    assert.equal(runner.cancel(snap.runId), false)
    assert.equal(events.filter((e) => e.type === 'run_finished').length, 1)
    assert.equal(runner.hasActiveRunForSession('s1'), false)
  }

  // 3) Disconnect while awaiting approval.
  {
    const { runner, db, pool, events } = createRunner({
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/c.txt', content: 'x' })],
          finishReason: 'tool_calls'
        }
      ]
    })
    pool.setConnection('s1', 1)
    const snap = runner.start(startInput('s1', 'write c'))
    await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval request')
    pool.setConnection('s1', null)
    pool.emitState('s1', 'disconnected')
    await waitFor(() => runner.getRun(snap.runId)?.status === 'cancelled', 'disconnect finish')
    const row = callRows(db)[0]
    assert.equal(row.stop_reason, 'disconnected')
    const call = events.filter((e) => e.type === 'tool_update').at(-1).call
    assert.equal(call.approval, 'cancelled')
  }

  // 4) Stop during end-of-run verification must not be reported as completed.
  {
    let releaseCheck
    const checkGate = new Promise((resolve) => {
      releaseCheck = resolve
    })
    const { runner, db, pool, events, executeCalls } = createRunner({
      responses: [{ content: 'final', toolCalls: [], finishReason: 'stop' }],
      executeTool: async (name) => {
        if (name === 'exec_command') {
          await checkGate
          return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
        }
        return { output: 'ok', outcome: { kind: 'success', exitCode: 0 } }
      }
    })
    pool.setConnection('s1', 1)
    const snap = runner.start(
      startInput('s1', 'final answer', {
        verificationChecks: [
          { id: 'c1', command: 'ls /', cwd: '/', expectedExitCode: 0 },
          { id: 'c2', command: 'ls /tmp', cwd: '/', expectedExitCode: 0 }
        ]
      })
    )
    await waitFor(() => executeCalls.length === 1, 'first end check starts')
    assert.equal(runner.cancel(snap.runId), true)
    releaseCheck()
    await waitFor(() => runner.getRun(snap.runId)?.status === 'cancelled', 'stopped end checks')
    await new Promise((r) => setTimeout(r, 30))
    const finished = events.filter((e) => e.type === 'run_finished')
    assert.equal(finished.length, 1)
    assert.equal(finished[0].status, 'cancelled')
    assert.equal(finished[0].stopReason, 'user_stop')
    // The second check must not be executed after the stop.
    assert.equal(executeCalls.length, 1)
    const row = callRows(db)[0]
    assert.equal(row.status, 'cancelled')
    assert.equal(row.stop_reason, 'user_stop')
  }

  // 5) Unknown remote result is never shown as success.
  {
    const { runner, pool, events, executeCalls } = createRunner({
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
          finishReason: 'tool_calls'
        },
        { content: 'done', toolCalls: [], finishReason: 'stop' }
      ],
      executeTool: async () => ({
        output: '',
        error: '连接中断',
        outcome: { kind: 'connection_lost', resultUnknown: true }
      })
    })
    pool.setConnection('s1', 1)
    const snap = runner.start(startInput('s1', 'list'))
    await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'completion')
    const call = runner.getRun(snap.runId).calls[0]
    assert.equal(call.status, 'failed')
    assert.equal(call.resultUnknown, true)
    assert.notEqual(call.outcome, 'success')
    assert.equal(executeCalls.length, 1)
    assert.ok(events.some((e) => e.type === 'tool_update' && e.call.resultUnknown === true))
  }
})

/* ------------------------------------------------------------------ */
/* A4: round 12 final answer vs round 13 + compression counting        */
/* ------------------------------------------------------------------ */

test('A4 final answer on the last round completes; needing another round reports round_limit', async () => {
  // Last round (2) returns a final answer → completes.
  {
    const { runner, events, executeCalls } = createRunner({
      runRoundLimit: 2,
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
          finishReason: 'tool_calls'
        },
        { content: 'final answer', toolCalls: [], finishReason: 'stop' }
      ]
    })
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    // Re-create with a connected pool.
    const env = createRunner({
      pool,
      runRoundLimit: 2,
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
          finishReason: 'tool_calls'
        },
        { content: 'final answer', toolCalls: [], finishReason: 'stop' }
      ]
    })
    const snap = env.runner.start(startInput('s1', 'final round'))
    await waitFor(() => env.runner.getRun(snap.runId)?.status === 'completed', 'last round completion')
    assert.equal(env.events.filter((e) => e.type === 'run_finished').length, 1)
    assert.equal(env.runner.getRun(snap.runId).progress.round, 2)
    assert.equal(env.executeCalls.length, 1)
    void events
    void executeCalls
  }

  // Last round returns another tool call → no round 3, status max_steps round_limit.
  {
    const pool = new SimplePool()
    pool.setConnection('s1', 1)
    const { runner, events, chatCalls, executeCalls, db } = createRunner({
      pool,
      runRoundLimit: 2,
      responses: [
        {
          content: '',
          toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
          finishReason: 'tool_calls'
        },
        {
          content: '',
          toolCalls: [toolCall('c2', 'list_dir', { path: '/tmp' })],
          finishReason: 'tool_calls'
        }
      ]
    })
    const snap = runner.start(startInput('s1', 'needs round 3'))
    await waitFor(() => runner.getRun(snap.runId)?.status === 'max_steps', 'round limit')
    assert.equal(chatCalls.length, 2, 'no 13th (or 3rd) round request')
    assert.equal(executeCalls.length, 2)
    assert.equal(runner.getRun(snap.runId).progress.round, 2)
    const finished = events.filter((e) => e.type === 'run_finished')
    assert.equal(finished.length, 1)
    assert.equal(finished[0].stopReason, 'round_limit')
    const row = callRows(db)[0]
    assert.equal(row.status, 'max_steps')
    assert.equal(row.stop_reason, 'round_limit')
  }
})

test('A4 compression omits older messages per round without double counting', async () => {
  const db = createDb()
  const pool = new SimplePool()
  pool.setConnection('s1', 1)
  // Seed a conversation with large history so compression must trigger.
  const convId = ensureConversation('s1', 'big history')
  for (let i = 0; i < 6; i += 1) {
    appendMessage(convId, 'user', `old question ${i} ` + 'x'.repeat(3000))
    appendMessage(convId, 'assistant', `old answer ${i} ` + 'y'.repeat(3000))
  }
  const { runner, events } = createRunner({
    db,
    pool,
    provider: { contextLimit: 6000 },
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
        finishReason: 'tool_calls'
      },
      { content: 'done', toolCalls: [], finishReason: 'stop' }
    ],
    executeTool: async () => ({ output: 'z'.repeat(4000), outcome: { kind: 'success', exitCode: 0 } })
  })
  const snap = runner.start(startInput('s1', 'continue big history', { conversationId: convId }))
  await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'completion')
  const final = runner.getRun(snap.runId)
  assert.ok(final.progress.omittedMessages > 0, 'compression happened')
  const row = callRows(db).find((r) => r.id === snap.runId)
  const { summary } = parseTaskSummary(row.task_summary_json)
  assert.equal(summary.omittedMessages, final.progress.omittedMessages, 'per-round count is not accumulated')
  assert.ok(!('cost' in summary) && !('usd' in summary), 'no fabricated cost fields')

  // Direct helper sanity check: omitted is returned from the real compression.
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'u1 ' + 'a'.repeat(10000) },
    { role: 'assistant', content: 'a1 ' + 'b'.repeat(10000) },
    { role: 'user', content: 'u2 ' + 'c'.repeat(10000) },
    { role: 'assistant', content: 'a2 ' + 'd'.repeat(10000) },
    { role: 'user', content: 'u3 ' + 'e'.repeat(10000) },
    { role: 'assistant', content: 'a3 ' + 'f'.repeat(10000) },
    { role: 'user', content: 'now' }
  ]
  const direct = compressContextMessagesDetailed(messages, 6000, 'now', [])
  assert.ok(direct.omitted >= 1)
  assert.ok(direct.messages.length < messages.length)
  const second = compressContextMessagesDetailed(messages, 6000, 'now', [])
  assert.equal(second.omitted, direct.omitted)
  void events
})

/* ------------------------------------------------------------------ */
/* A5: old run finishing after a new run started                       */
/* ------------------------------------------------------------------ */

test('A5 an old run finishing never clears the new run pending approval', async () => {
  const pool = new SimplePool()
  pool.setConnection('s1', 1)
  const callsByPrompt = { 'run A': 0, 'run B': 0 }
  const { runner, events } = createRunner({
    pool,
    responses: [
      (o) => {
        const userMsgs = o.messages.filter((m) => m.role === 'user')
        const lastUser = userMsgs[userMsgs.length - 1]
        const content = typeof lastUser?.content === 'string' ? lastUser.content : ''
        const key = content.includes('run B') ? 'run B' : 'run A'
        callsByPrompt[key] += 1
        if (callsByPrompt[key] === 1) {
          return {
            content: '',
            toolCalls: [
              toolCall(key === 'run A' ? 'a1' : 'b1', 'write_file', {
                path: key === 'run A' ? '/tmp/a.txt' : '/tmp/b.txt',
                content: 'x'
              })
            ],
            finishReason: 'tool_calls'
          }
        }
        return { content: `done ${key}`, toolCalls: [], finishReason: 'stop' }
      }
    ]
  })
  const snapA = runner.start(startInput('s1', 'run A'))
  await waitFor(() => events.some((e) => e.type === 'approval_request' && e.runId === snapA.runId), 'A approval')
  // Cancel A while it is pending; A is still unwinding.
  assert.equal(runner.cancel(snapA.runId), true)
  // Start B immediately while A may still be finishing.
  const snapB = runner.start(startInput('s1', 'run B'))
  assert.notEqual(snapA.runId, snapB.runId)
  await waitFor(
    () =>
      events.some(
        (e) => e.type === 'approval_request' && e.runId === snapB.runId
      ),
    'B approval'
  )
  const reqB = events.find((e) => e.type === 'approval_request' && e.runId === snapB.runId).request
  // Wait for A to finish while B is pending.
  await waitFor(() => runner.getRun(snapA.runId)?.status === 'cancelled', 'A finish')
  assert.equal(runner.pendingApprovalCount(), 1, "A's cleanup must not remove B's pending approval")
  assert.equal(runner.getRun(snapB.runId).pendingApproval?.requestId, reqB.requestId)
  // A's late approval response is invalid; B's works.
  const reqA = events.find((e) => e.type === 'approval_request' && e.runId === snapA.runId).request
  assert.equal(runner.resolveApproval({ requestId: reqA.requestId, decision: 'rejected' }), false)
  assert.equal(
    runner.resolveApproval({ requestId: reqB.requestId, decision: 'approved', argsHash: reqB.argsHash }),
    true
  )
  await waitFor(() => runner.getRun(snapB.runId)?.status === 'completed', 'B completion')
  // Each run only published its own terminal event once.
  assert.equal(events.filter((e) => e.type === 'run_finished' && e.runId === snapA.runId).length, 1)
  assert.equal(events.filter((e) => e.type === 'run_finished' && e.runId === snapB.runId).length, 1)
})

/* ------------------------------------------------------------------ */
/* A6: history save switch and prompt/error privacy                    */
/* ------------------------------------------------------------------ */

test('A6 history off writes no conversation/message/run rows and keeps audit', async () => {
  const { runner, db, pool, events } = createRunner({
    shouldSaveHistory: () => false,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp' })],
        finishReason: 'tool_calls'
      },
      () => {
        throw new Error('provider error MARKER_ERR_OFF_9f3')
      }
    ]
  })
  pool.setConnection('s1', 1)
  const snap = runner.start(startInput('s1', 'question MARKER_Q_OFF_9f3'))
  await waitFor(() => runner.getRun(snap.runId)?.status === 'failed', 'failed run')
  const count = (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c
  assert.equal(count('ai_conversations'), 0)
  assert.equal(count('ai_messages'), 0)
  assert.equal(count('ai_runs'), 0)
  assert.ok(count('ai_audit_log') > 0, 'audit keeps its independent policy')
  const auditText = JSON.stringify(db.prepare('SELECT * FROM ai_audit_log').all())
  assert.equal(auditText.includes('MARKER_Q_OFF_9f3'), false)
  assert.equal(auditText.includes('MARKER_ERR_OFF_9f3'), false)
  const final = events.find((e) => e.type === 'run_finished')
  assert.equal(final.status, 'failed')
  assert.equal(final.recordState, 'history_off')
  assert.equal(runner.getRun(snap.runId).progress.recordState, 'history_off')
  // Live snapshot still shows the in-memory error so the user can read the result.
  assert.ok(runner.getRun(snap.runId).error.includes('MARKER_ERR_OFF_9f3'))
})

test('A6 history on stores readable user message, empty ai_runs.prompt and fixed error code', async () => {
  const { runner, db, pool, events } = createRunner({
    shouldSaveHistory: () => true,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'list_dir', { path: '/tmp/MARKER_PATH_3c1' })],
        finishReason: 'tool_calls'
      },
      () => {
        throw new Error('provider error MARKER_ERR_ON_3c1')
      }
    ]
  })
  pool.setConnection('s1', 1)
  const snap = runner.start(startInput('s1', 'question MARKER_Q_ON_3c1'))
  await waitFor(() => runner.getRun(snap.runId)?.status === 'failed', 'failed run')
  const finished = events.find((e) => e.type === 'run_finished')
  assert.equal(finished.status, 'failed')

  const row = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(snap.runId)
  assert.equal(row.prompt, '')
  assert.equal(row.error, 'run_failed')
  assert.ok(row.conversation_id)
  assert.ok(row.user_message_id > 0)
  const msg = db.prepare('SELECT * FROM ai_messages WHERE id = ?').get(row.user_message_id)
  assert.equal(msg.role, 'user')
  assert.ok(msg.content.includes('MARKER_Q_ON_3c1'), 'user message is readable')
  const rowText = JSON.stringify(row)
  assert.equal(rowText.includes('MARKER_ERR_ON_3c1'), false)
  assert.equal(rowText.includes('MARKER_Q_ON_3c1'), false)
  assert.equal(rowText.includes('MARKER_PATH_3c1'), false)
  assert.equal(row.task_summary_json.includes('MARKER_PATH_3c1'), false)
  assert.equal(row.task_summary_json.includes('MARKER_Q_ON_3c1'), false)
  assert.equal(events.some((e) => e.type === 'run_finished' && e.recordState === 'saved'), true)
})

test('A6 save-history snapshot is fixed at send time', async () => {
  let enabled = true
  const pool = new SimplePool()
  pool.setConnection('s1', 1)
  const { runner, db, events } = createRunner({
    pool,
    shouldSaveHistory: () => enabled,
    responses: [
      {
        content: '',
        toolCalls: [toolCall('c1', 'write_file', { path: '/tmp/snap.txt', content: 'x' })],
        finishReason: 'tool_calls'
      },
      { content: 'done', toolCalls: [], finishReason: 'stop' }
    ]
  })
  const snap = runner.start(startInput('s1', 'snapshot save on'))
  // Turn saving off after the run started; this run keeps its start-time choice.
  enabled = false
  await waitFor(() => events.some((e) => e.type === 'approval_request'), 'approval')
  const req = events.find((e) => e.type === 'approval_request').request
  runner.resolveApproval({ requestId: req.requestId, decision: 'rejected' })
  await waitFor(() => runner.getRun(snap.runId)?.status === 'completed', 'completion')
  const row = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(snap.runId)
  assert.ok(row, 'run started with saving on still saves')
  assert.equal(row.status, 'completed')

  // Next run sees the new setting and does not persist.
  const before = db.prepare('SELECT COUNT(*) AS c FROM ai_runs').get().c
  const snap2 = runner.start(startInput('s1', 'next run saves off'))
  await waitFor(() => runner.getRun(snap2.runId)?.status === 'completed', 'completion 2')
  const after = db.prepare('SELECT COUNT(*) AS c FROM ai_runs').get().c
  assert.equal(after, before)
})

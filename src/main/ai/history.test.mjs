import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  appendMessage,
  conversationExists,
  getMessagePage,
  listConversations,
  listConversationsPage,
  searchConversations,
  setHistoryDbProvider
} from './history.ts'
import { AgentRunner } from './runner.ts'

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE ai_conversations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      reasoning_content TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE ai_runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE ai_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      command TEXT NOT NULL,
      risk TEXT NOT NULL,
      approval TEXT NOT NULL,
      result_summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)
  setHistoryDbProvider(() => db)
  return db
}

function insertConversation(db, id, sessionId, title, updatedAt) {
  db.prepare(
    'INSERT INTO ai_conversations (id, session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, sessionId, title, updatedAt, updatedAt)
}

function insertMessage(db, conversationId, role, content, createdAt, reasoning = null) {
  const res = db
    .prepare(
      'INSERT INTO ai_messages (conversation_id, role, content, reasoning_content, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(conversationId, role, content, reasoning, createdAt)
  return Number(res.lastInsertRowid)
}

test('conversation pagination is stable across equal timestamps and isolated per host', () => {
  const db = createDb()
  try {
    // 51 conversations for host s1, all sharing one timestamp to exercise the id tie-breaker.
    const stamp = '2026-12-01T00:00:00.000Z'
    for (let i = 1; i <= 51; i += 1) {
      insertConversation(db, `c-${String(i).padStart(2, '0')}`, 's1', `title ${i}`, stamp)
    }
    insertConversation(db, 'other-host', 's2', 'other host secret', stamp)
    insertMessage(db, 'c-51', 'user', 'first question of newest', stamp)

    const first = listConversationsPage({ sessionId: 's1', cursor: null, limit: 30 })
    assert.equal(first.total, 51)
    assert.equal(first.conversations.length, 30)
    assert.ok(first.nextCursor)
    // Newest id first when timestamps tie.
    assert.equal(first.conversations[0].id, 'c-51')
    assert.equal(first.conversations[0].fallbackTitle, 'first question of newest')
    assert.ok(!first.conversations.some((c) => c.id === 'other-host'))

    const second = listConversationsPage({ sessionId: 's1', cursor: first.nextCursor, limit: 30 })
    assert.equal(second.conversations.length, 21)
    assert.equal(second.nextCursor, null)
    assert.equal(second.total, 51)
    const allIds = [...first.conversations, ...second.conversations].map((c) => c.id)
    assert.equal(new Set(allIds).size, 51)
    assert.equal(allIds[0], 'c-51')
    assert.equal(allIds[allIds.length - 1], 'c-01')

    // Compatibility list still caps at 50 and is newest-first.
    const legacy = listConversations('s1')
    assert.equal(legacy.length, 50)
    assert.equal(legacy[0].id, 'c-51')
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('search matches titles and user/assistant bodies literally, ignoring tool/reasoning and other hosts', () => {
  const db = createDb()
  try {
    const t = '2026-12-02T10:00:00.000Z'
    insertConversation(db, 'title-hit', 's1', 'Disk 100% alert', t)
    insertConversation(db, 'body-hit', 's1', 'plain', t)
    insertConversation(db, 'tool-only', 's1', 'plain2', t)
    insertConversation(db, 'reasoning-only', 's1', 'plain3', t)
    insertConversation(db, 'wildcard', 's1', 'percent 100% and under_score', t)
    insertConversation(db, 'other', 's2', 'Disk 100% alert', t)
    insertMessage(db, 'body-hit', 'user', 'please inspect DISK usage', t)
    insertMessage(db, 'body-hit', 'assistant', 'disk looks fine', t)
    insertMessage(db, 'tool-only', 'tool', 'disk tool output', t)
    insertMessage(db, 'reasoning-only', 'assistant', 'answer', t, 'internal disk reasoning')

    const hit = searchConversations({ sessionId: 's1', query: 'disk', cursor: null, limit: 30 })
    assert.equal(hit.total, 2)
    const byId = new Map(hit.results.map((r) => [r.id, r]))
    assert.equal(byId.get('title-hit').titleMatched, true)
    assert.equal(byId.get('title-hit').matchCount, 0)
    assert.equal(byId.get('body-hit').titleMatched, false)
    assert.equal(byId.get('body-hit').matchCount, 2)
    assert.equal(byId.get('body-hit').matchMessageIds.length, 2)
    assert.ok(byId.get('body-hit').snippet.toLowerCase().includes('disk'))
    assert.ok(!byId.has('tool-only'))
    assert.ok(!byId.has('reasoning-only'))
    assert.ok(!byId.has('other'))

    // Literal % and _ are not SQL wildcards.
    const pct = searchConversations({ sessionId: 's1', query: '100%', cursor: null, limit: 30 })
    assert.deepEqual(pct.results.map((r) => r.id), ['wildcard', 'title-hit'])
    const underscore = searchConversations({ sessionId: 's1', query: '_', cursor: null, limit: 30 })
    assert.deepEqual(underscore.results.map((r) => r.id), ['wildcard'])

    // Empty query equals the paginated list.
    const empty = searchConversations({ sessionId: 's1', query: '   ', cursor: null, limit: 30 })
    assert.equal(empty.total, 5)
    assert.equal(empty.results.length, 5)

    // No results and validation errors.
    const none = searchConversations({ sessionId: 's1', query: 'not-there', cursor: null, limit: 30 })
    assert.equal(none.total, 0)
    assert.deepEqual(none.results, [])
    assert.throws(() => searchConversations({ sessionId: 's1', query: 'x'.repeat(129) }), /搜索词过长/)
    assert.throws(() => listConversationsPage({ sessionId: 's1', cursor: '%%%bad' }), /无效的分页游标/)
    assert.throws(() => listConversationsPage({ sessionId: 's1', limit: 51 }), /无效的分页大小/)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('message paging supports latest/before/after/around and enforces host ownership read-only', () => {
  const db = createDb()
  try {
    const t = '2026-12-03T10:00:00.000Z'
    insertConversation(db, 'long', 's1', 'long', t)
    insertConversation(db, 'foreign', 's2', 'foreign', t)
    const ids = []
    for (let i = 1; i <= 205; i += 1) {
      ids.push(insertMessage(db, 'long', i % 2 ? 'user' : 'assistant', `msg ${i}`, t))
    }
    insertMessage(db, 'foreign', 'user', 'foreign secret', t)

    const beforeUpdated = db.prepare('SELECT updated_at FROM ai_conversations WHERE id = ?').get('long').updated_at
    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM ai_messages').get().n

    const latest = getMessagePage({ sessionId: 's1', conversationId: 'long', limit: 30 })
    assert.equal(latest.exists, true)
    assert.equal(latest.messages.length, 30)
    assert.equal(latest.messages[0].content, 'msg 176')
    assert.equal(latest.messages[29].content, 'msg 205')
    assert.equal(latest.hasMoreBefore, true)
    assert.equal(latest.hasMoreAfter, false)

    // ids[174] is msg 175; beforeId is exclusive, afterId is exclusive.
    const earlier = getMessagePage({ sessionId: 's1', conversationId: 'long', beforeId: ids[174], limit: 30 })
    assert.equal(earlier.messages[0].content, 'msg 145')
    assert.equal(earlier.messages[29].content, 'msg 174')
    assert.equal(earlier.hasMoreBefore, true)
    assert.equal(earlier.hasMoreAfter, true)

    const later = getMessagePage({ sessionId: 's1', conversationId: 'long', afterId: ids[174], limit: 30 })
    assert.equal(later.messages[0].content, 'msg 176')
    assert.equal(later.hasMoreBefore, true)

    const around = getMessagePage({ sessionId: 's1', conversationId: 'long', aroundId: ids[100], limit: 30 })
    assert.ok(around.messages.some((m) => m.id === ids[100]))
    assert.equal(around.messages.length, 30)
    assert.equal(around.hasMoreBefore, true)
    assert.equal(around.hasMoreAfter, true)

    // Cross-host and missing conversation read returns exists:false without leaking messages.
    const foreign = getMessagePage({ sessionId: 's1', conversationId: 'foreign', limit: 30 })
    assert.deepEqual(foreign, {
      conversationId: 'foreign',
      exists: false,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false
    })
    const missing = getMessagePage({ sessionId: 's1', conversationId: 'nope', limit: 30 })
    assert.equal(missing.exists, false)
    assert.equal(conversationExists('s1', 'long'), true)
    assert.equal(conversationExists('s1', 'foreign'), false)
    assert.equal(conversationExists('s2', 'long'), false)

    // Read-only: previewing never updates timestamps or message counts.
    const afterUpdated = db.prepare('SELECT updated_at FROM ai_conversations WHERE id = ?').get('long').updated_at
    const afterCount = db.prepare('SELECT COUNT(*) AS n FROM ai_messages').get().n
    assert.equal(afterUpdated, beforeUpdated)
    assert.equal(afterCount, beforeCount)

    assert.throws(
      () => getMessagePage({ sessionId: 's1', conversationId: 'long', beforeId: 1, afterId: 2 }),
      /无效的消息分页参数/
    )
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('appendMessage returns the persisted message with its id', () => {
  const db = createDb()
  try {
    insertConversation(db, 'c1', 's1', 't', '2026-12-04T00:00:00.000Z')
    const saved = appendMessage('c1', 'assistant', 'hello', 'thinking')
    assert.ok(saved)
    assert.equal(saved.role, 'assistant')
    assert.equal(saved.content, 'hello')
    assert.equal(saved.reasoning, 'thinking')
    assert.ok(saved.id > 0)
    assert.equal(appendMessage('c1', 'assistant', '   ', null), null)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('AgentRunner requireConversation rejects missing/foreign/disabled history and never falls back', async () => {
  const db = createDb()
  try {
    insertConversation(db, 'own', 's1', 'own', '2026-12-05T00:00:00.000Z')
    insertConversation(db, 'foreign', 's2', 'foreign', '2026-12-05T00:00:00.000Z')
    const ensureCalls = []
    const chatCalls = []
    const appended = []
    let save = true
    const runner = new AgentRunner({
      pool: {
        connectionId: () => 1,
        execIfConnected: async () => null,
        cancelExec: () => true,
        on: () => {},
        off: () => {}
      },
      getDb: () => db,
      getProviderWithKey: async () => ({
        record: {
          id: 'p1',
          name: 'P',
          apiProtocol: 'openai-completions',
          baseUrl: 'http://localhost:1/v1',
          model: 'm',
          supportsTools: false,
          stream: false,
          contextLimit: 128000
        },
        apiKey: 'k'
      }),
      chatCompletion: async (opts) => {
        chatCalls.push(opts)
        return { content: 'ok', toolCalls: [], finishReason: 'stop' }
      },
      executeTool: async () => ({ output: 'ok' }),
      ensureConversation: (sid, title, pref) => {
        ensureCalls.push({ sid, title, pref })
        return pref && conversationExists(sid, pref) ? pref : 'fallback'
      },
      listConversationMessages: () => [],
      appendMessage: (conversationId, role, content) => {
        const saved = appendMessage(conversationId, role, content)
        appended.push(saved)
        return saved
      },
      shouldSaveHistory: () => save,
      conversationExists: (sid, cid) => conversationExists(sid, cid),
      getLanguage: () => 'zh',
      translate: (m) => m
    })

    assert.throws(
      () =>
        runner.start({
          providerId: 'p1',
          sessionId: 's1',
          conversationId: 'foreign',
          prompt: 'hi',
          requireConversation: true
        }),
      /目标对话不存在或不属于当前主机/
    )
    assert.throws(
      () =>
        runner.start({
          providerId: 'p1',
          sessionId: 's1',
          conversationId: 'missing',
          prompt: 'hi',
          requireConversation: true
        }),
      /目标对话不存在或不属于当前主机/
    )
    assert.equal(chatCalls.length, 0)
    assert.equal(ensureCalls.length, 0)

    save = false
    assert.throws(
      () =>
        runner.start({
          providerId: 'p1',
          sessionId: 's1',
          conversationId: 'own',
          prompt: 'hi',
          requireConversation: true
        }),
      /已关闭对话历史保存/
    )
    save = true

    const events = []
    runner.on('event', (e) => events.push(e))
    const snap = runner.start({
      providerId: 'p1',
      sessionId: 's1',
      conversationId: 'own',
      prompt: 'continue please',
      requireConversation: true
    })
    assert.equal(ensureCalls.length, 1)
    assert.equal(ensureCalls[0].pref, 'own')
    for (let i = 0; i < 200 && runner.getRun(snap.runId)?.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(runner.getRun(snap.runId)?.status, 'completed')
    const started = events.find((e) => e.type === 'run_started')
    assert.equal(started.conversationId, 'own')
    assert.ok(typeof started.userMessageId === 'number')
    const assistant = events.find((e) => e.type === 'assistant_message')
    assert.ok(typeof assistant.messageId === 'number')
    assert.ok(appended.some((m) => m && m.id === assistant.messageId))
    const finished = events.find((e) => e.type === 'run_finished')
    assert.equal(finished.conversationId, 'own')

    // Plain send without requireConversation keeps legacy fallback behavior.
    const plain = runner.start({ providerId: 'p1', sessionId: 's1', prompt: 'plain' })
    assert.ok(plain.runId)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

test('history pagination handles corrupt/foreign cursors and long multi-host search without leaks', () => {
  const db = createDb()
  try {
    const stamp = '2026-12-06T00:00:00.000Z'
    for (let i = 0; i < 12; i += 1) {
      insertConversation(db, `h1-${i}`, 'host-a', i % 2 ? '' : `host a ${i}`, stamp)
      insertConversation(db, `h2-${i}`, 'host-b', `host b secret ${i}`, stamp)
      insertMessage(db, `h1-${i}`, 'user', `mixed Case Token_${i} 100%`, stamp)
    }
    const first = listConversationsPage({ sessionId: 'host-a', cursor: null, limit: 5 })
    assert.equal(first.total, 12)
    // Cursor created for host-a cannot leak host-b rows even when reused.
    const next = listConversationsPage({ sessionId: 'host-b', cursor: first.nextCursor, limit: 5 })
    assert.ok(next.conversations.every((c) => c.sessionId === 'host-b'))
    // Garbage cursors are rejected cleanly.
    assert.throws(() => listConversationsPage({ sessionId: 'host-a', cursor: 'not-base64-json' }), /无效的分页游标/)
    assert.throws(() => listConversationsPage({ sessionId: 'host-a', cursor: 'e30' }), /无效的分页游标/)
    // Mixed-case and symbol search only returns host-a hits; empty titles fall back.
    const found = searchConversations({ sessionId: 'host-a', query: 'token_3', cursor: null, limit: 30 })
    assert.equal(found.total, 1)
    assert.equal(found.results[0].id, 'h1-3')
    assert.equal(found.results[0].fallbackTitle, 'mixed Case Token_3 100%')
    const pct = searchConversations({ sessionId: 'host-a', query: '100%', cursor: null, limit: 30 })
    assert.equal(pct.total, 12)
    const foreignSearch = searchConversations({ sessionId: 'host-b', query: 'token_3', cursor: null, limit: 30 })
    assert.equal(foreignSearch.total, 0)
  } finally {
    setHistoryDbProvider(null)
    db.close()
  }
})

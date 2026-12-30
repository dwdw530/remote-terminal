import test from 'node:test'
import assert from 'node:assert/strict'
import { ContextAttachmentStore } from './contextAttachments.ts'
import {
  AI_ATTACHMENT_LIMITS,
  SENSITIVE_READ_CONFIRM_PREFIX,
  utf8ByteLength
} from '../../shared/aiAttachments.ts'

const now = 1700000000000

function monitorSnapshot(sessionId, status = 'ready', latest = true) {
  return {
    sessionId,
    status,
    intervalMs: 2000,
    osName: 'Linux',
    deltaReady: true,
    latest: latest
      ? {
          sampledAt: now,
          osName: 'Linux',
          cpuPercent: 12.5,
          cpuCores: 2,
          loadAvg: [0.1, 0.2, 0.3],
          uptimeSeconds: 1234,
          memTotalBytes: 1000,
          memUsedBytes: 400,
          memAvailableBytes: 600,
          memPercent: 40,
          swapTotalBytes: null,
          swapUsedBytes: null,
          swapPercent: null,
          diskReadBps: null,
          diskWriteBps: null,
          netRxBps: null,
          netTxBps: null,
          interfaces: [],
          mounts: [],
          processes: []
        }
      : null,
    history: [],
    lastSampledAt: latest ? now : null,
    staleSince: null,
    error: null
  }
}

function createStore(overrides = {}) {
  const calls = { readFile: [], monitorRead: [], termRead: [] }
  const sessions = {
    s1: { name: 'Prod', host: '10.0.0.5' },
    s2: { name: 'Stage', host: '10.0.0.6' }
  }
  const deps = {
    getSessionInfo: (sid) =>
      overrides.getSessionInfo ? overrides.getSessionInfo(sid) : sessions[sid] ?? null,
    listTerminalIds: (sid) =>
      overrides.listTerminalIds
        ? overrides.listTerminalIds(sid)
        : sid === 's1'
          ? ['term-1', 'term-2']
          : sid === 's2'
            ? ['term-other']
            : [],
    readTerminalBuffer: (tid, max) => {
      calls.termRead.push({ tid, max })
      if (overrides.terminalText !== undefined) return overrides.terminalText
      return `output of ${tid}`
    },
    getConnectionId: (sid) => (sid === 's1' ? 1 : null),
    readRemoteTextFile: async (sid, p) => {
      calls.readFile.push({ sid, p })
      if (overrides.readFile) return overrides.readFile(sid, p)
      return { content: 'alpha\nbeta\ngamma\ndelta', encoding: 'utf8', size: 23 }
    },
    getCachedMonitorSnapshot: (sid) => {
      if (overrides.cachedMonitor !== undefined) return overrides.cachedMonitor
      return monitorSnapshot(sid)
    },
    readMonitorSnapshot: async (sid, refresh) => {
      calls.monitorRead.push({ sid, refresh })
      if (overrides.monitorSnapshot !== undefined) return overrides.monitorSnapshot
      return monitorSnapshot(sid)
    },
    getToolCall: (runId, toolCallId) => {
      if (overrides.toolCall) return overrides.toolCall(runId, toolCallId)
      return {
        sessionId: 's1',
        toolName: 'exec_command',
        output: 'tool output line',
        status: 'completed',
        truncated: false,
        pagination: { page: 1, totalPages: 2 },
        endedAt: now
      }
    },
    now: overrides.now ?? (() => now)
  }
  const store = new ContextAttachmentStore(deps)
  return { store, calls }
}

test('terminal selection capture validates ownership, bounds and redacts; no remote read occurs', async () => {
  const { store, calls } = createStore()
  const att = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'password=supersecret123 normal'
  })
  assert.equal(att.source.kind, 'terminal_selection')
  assert.equal(att.source.hostName, 'Prod (10.0.0.5)')
  assert.equal(att.source.sourceLabel, '终端 term-1')
  assert.equal(att.source.capturedAt, now)
  assert.equal(att.source.redacted, true)
  assert.equal(att.preview.includes('supersecret123'), false)
  assert.match(att.preview, /\[REDACTED\]/)
  assert.equal(calls.termRead.length, 0)
  assert.equal(calls.readFile.length, 0)

  // Terminal belonging to another host or closed is rejected.
  await assert.rejects(
    store.capture({ sessionId: 's1', kind: 'terminal_selection', terminalId: 'term-other', text: 'x' }),
    /不属于当前目标主机/
  )
  await assert.rejects(
    store.capture({ sessionId: 's1', kind: 'terminal_selection', terminalId: 'term-1', text: '   ' }),
    /没有选中的终端文本/
  )
  await assert.rejects(
    store.capture({
      sessionId: 's1',
      kind: 'terminal_selection',
      terminalId: 'term-1',
      text: 'x'.repeat(AI_ATTACHMENT_LIMITS.maxCharsPerAttachment + 1)
    }),
    /缩小选区/
  )
  await assert.rejects(
    store.capture({ sessionId: 'missing', kind: 'terminal_selection', terminalId: 'term-1', text: 'x' })
  )
})

test('terminal recent output is explicit, bounded and flagged when truncated', async () => {
  const { store, calls } = createStore({ terminalText: 'a'.repeat(AI_ATTACHMENT_LIMITS.maxCharsPerAttachment + 50) })
  const att = await store.capture({ sessionId: 's1', kind: 'terminal_recent', terminalId: 'term-2' })
  assert.equal(att.source.kind, 'terminal_recent')
  assert.equal(att.source.truncated, true)
  assert.equal(att.preview.length, AI_ATTACHMENT_LIMITS.maxCharsPerAttachment)
  assert.deepEqual(calls.termRead[0], {
    tid: 'term-2',
    max: AI_ATTACHMENT_LIMITS.maxCharsPerAttachment + 1
  })

  const { store: s2 } = createStore({ terminalText: '' })
  await assert.rejects(s2.capture({ sessionId: 's1', kind: 'terminal_recent' }), /输出为空/)
  await assert.rejects(
    s2.capture({ sessionId: 's1', kind: 'terminal_recent', terminalId: 'term-other' }),
    /不属于当前目标主机/
  )
})

test('file snippet requires absolute path, connected session, sensitive confirmation and explicit range bounds', async () => {
  const { store, calls } = createStore()
  await assert.rejects(store.capture({ sessionId: 's1', kind: 'file_snippet', path: 'relative/file' }), /绝对路径/)
  // Disconnected host: explicit error, no automatic connection and no remote read.
  await assert.rejects(
    store.capture({ sessionId: 's2', kind: 'file_snippet', path: '/etc/hosts' }),
    /连接未就绪/
  )
  assert.equal(calls.readFile.length, 0)

  // Sensitive path needs explicit confirmation and does not read before confirmation.
  await assert.rejects(
    store.capture({ sessionId: 's1', kind: 'file_snippet', path: '/etc/shadow' }),
    (err) => err.message.startsWith(SENSITIVE_READ_CONFIRM_PREFIX)
  )
  assert.equal(calls.readFile.length, 0)
  const confirmed = await store.capture({
    sessionId: 's1',
    kind: 'file_snippet',
    path: '/etc/shadow',
    sensitiveConfirmed: true,
    startLine: 1,
    endLine: 1
  })
  assert.equal(calls.readFile.length, 1)
  assert.equal(confirmed.preview, 'alpha')

  const snippet = await store.capture({
    sessionId: 's1',
    kind: 'file_snippet',
    path: '/var/log/app.log',
    startLine: 2,
    endLine: 3
  })
  assert.equal(snippet.preview, 'beta\ngamma')
  assert.match(snippet.source.sourceLabel, /\/var\/log\/app\.log/)
  assert.match(snippet.source.sourceLabel, /第 2–3 行 \/ 共 4 行/)
  assert.match(snippet.source.sourceLabel, /UTF-8/)
  assert.equal(snippet.source.truncated, false)

  // Whole file when no range is given.
  const whole = await store.capture({ sessionId: 's1', kind: 'file_snippet', path: '/etc/hosts' })
  assert.equal(whole.preview, 'alpha\nbeta\ngamma\ndelta')

  // A too-large selection is rejected explicitly (user must shrink the range); never silently dropped.
  const { store: bigStore } = createStore({
    readFile: async () => ({
      content: `${'中'.repeat(10000)}\n${'文'.repeat(10000)}`,
      encoding: 'gbk',
      size: 12000
    })
  })
  await assert.rejects(
    bigStore.capture({ sessionId: 's1', kind: 'file_snippet', path: '/tmp/big.log' }),
    /缩小行范围/
  )
  // Single-line range within limit succeeds and reports GBK encoding.
  const gbk = await bigStore.capture({
    sessionId: 's1',
    kind: 'file_snippet',
    path: '/tmp/big.log',
    startLine: 1,
    endLine: 1
  })
  assert.equal(gbk.preview.length, 10000)
  assert.match(gbk.source.sourceLabel, /GBK/)

  // Boundary errors from the SFTP reader propagate (symlink / size / missing).
  const { store: errStore } = createStore({
    readFile: async () => {
      throw new Error('不支持直接读取符号链接，请使用目标真实路径')
    }
  })
  await assert.rejects(
    errStore.capture({ sessionId: 's1', kind: 'file_snippet', path: '/tmp/link' }),
    /符号链接/
  )
})

test('monitor snapshot attaches once from cache or explicit refresh; offline and stale states are visible', async () => {
  const { store, calls } = createStore()
  const cached = await store.capture({ sessionId: 's1', kind: 'monitor_snapshot' })
  assert.equal(calls.monitorRead.length, 0)
  assert.equal(cached.source.monitorStatus, 'ready')
  assert.equal(cached.source.kind, 'monitor_snapshot')
  assert.match(cached.preview, /监控状态：ready/)
  assert.match(cached.preview, /最近采样时间：2023-11-14T22:13:20\.000Z/)
  assert.match(cached.source.sourceLabel, /监控快照（ready）/)

  await store.capture({ sessionId: 's1', kind: 'monitor_snapshot', refresh: true })
  assert.deepEqual(calls.monitorRead, [{ sid: 's1', refresh: true }])

  // Disconnected host: shows offline status without probing or reconnecting.
  const offline = await store.capture({ sessionId: 's2', kind: 'monitor_snapshot' })
  assert.equal(offline.source.monitorStatus, 'disconnected')
  assert.match(offline.preview, /离线/)
  assert.equal(calls.monitorRead.filter((c) => c.sid === 's2').length, 0)
  const offlineRefresh = await store.capture({ sessionId: 's2', kind: 'monitor_snapshot', refresh: true })
  assert.match(offlineRefresh.preview, /不会自动连接/)
  assert.equal(calls.monitorRead.filter((c) => c.sid === 's2').length, 0)

  const { store: staleStore } = createStore({
    cachedMonitor: monitorSnapshot('s1', 'stale')
  })
  const stale = await staleStore.capture({ sessionId: 's1', kind: 'monitor_snapshot' })
  assert.equal(stale.source.monitorStatus, 'stale')
  assert.match(stale.preview, /缓存已过期/)
})

test('tool result capture uses authoritative run lookup, same-host check, pagination and truncation info', async () => {
  const { store } = createStore()
  const att = await store.capture({
    sessionId: 's1',
    kind: 'tool_result',
    runId: 'run-1',
    toolCallId: 'call-1'
  })
  assert.equal(att.source.kind, 'tool_result')
  assert.match(att.source.sourceLabel, /工具 exec_command/)
  assert.match(att.source.sourceLabel, /第 1\/2 页/)
  assert.equal(att.source.page, 1)
  assert.equal(att.source.totalPages, 2)
  assert.equal(att.preview, 'tool output line')

  await assert.rejects(
    store.capture({ sessionId: 's1', kind: 'tool_result', runId: 'run-1', toolCallId: '' }),
    /缺少工具调用标识/
  )

  const { store: crossStore } = createStore({
    toolCall: () => ({
      sessionId: 's2',
      toolName: 'exec_command',
      output: 'secret from other host',
      status: 'completed'
    })
  })
  await assert.rejects(
    crossStore.capture({ sessionId: 's1', kind: 'tool_result', runId: 'r', toolCallId: 'c' }),
    /不属于当前目标主机/
  )

  const { store: missingStore } = createStore({ toolCall: () => null })
  await assert.rejects(
    missingStore.capture({ sessionId: 's1', kind: 'tool_result', runId: 'r', toolCallId: 'c' }),
    /未找到该工具调用结果/
  )
  const { store: emptyStore } = createStore({
    toolCall: () => ({ sessionId: 's1', toolName: 'exec_command', output: '', status: 'completed' })
  })
  await assert.rejects(
    emptyStore.capture({ sessionId: 's1', kind: 'tool_result', runId: 'r', toolCallId: 'c' }),
    /没有可附加/
  )
  const { store: longStore } = createStore({
    toolCall: () => ({
      sessionId: 's1',
      toolName: 'exec_command',
      output: 'y'.repeat(AI_ATTACHMENT_LIMITS.maxCharsPerAttachment + 500),
      status: 'completed',
      truncated: true
    })
  })
  const long = await longStore.capture({
    sessionId: 's1',
    kind: 'tool_result',
    runId: 'r',
    toolCallId: 'c'
  })
  assert.equal(long.source.truncated, true)
  assert.equal(long.preview.length, AI_ATTACHMENT_LIMITS.maxCharsPerAttachment)
})

test('resolveForSend re-validates ownership and limits, rejects forged/cross-host/duplicate/oversized selections', async () => {
  const { store, calls } = createStore()
  const a1 = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'hello token=abcdefghijklmnop'
  })
  const a2 = await store.capture({
    sessionId: 's2',
    kind: 'terminal_selection',
    terminalId: 'term-other',
    text: 'stage material'
  })
  const readCountBefore = calls.readFile.length + calls.termRead.length

  assert.deepEqual(store.resolveForSend([], 's1'), [])
  await assert.rejects(async () => store.resolveForSend(['forged-id'], 's1'), /失效|不存在/)
  await assert.rejects(async () => store.resolveForSend([a2.id], 's1'), /不属于本次目标会话/)
  await assert.rejects(async () => store.resolveForSend([a1.id, a1.id], 's1'), /重复/)
  await assert.rejects(async () => store.resolveForSend('not-array', 's1'), /参数无效/)

  const resolved = store.resolveForSend([a1.id], 's1')
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].kind, 'terminal_selection')
  assert.equal(resolved[0].sessionId, 's1')
  assert.equal(resolved[0].text.includes('abcdefghijklmnop'), false)
  assert.equal(resolved[0].hostName, 'Prod (10.0.0.5)')
  // Re-validation does not trigger remote reads.
  assert.equal(calls.readFile.length + calls.termRead.length, readCountBefore)

  // Max 8 attachments enforced (even if main store allows more captures).
  const ids = []
  for (let i = 0; i < 9; i++) {
    const att = await store.capture({
      sessionId: 's1',
      kind: 'terminal_selection',
      terminalId: 'term-1',
      text: `item ${i}`
    })
    ids.push(att.id)
  }
  await assert.rejects(async () => store.resolveForSend(ids, 's1'), /最多/)

  // Total UTF-8 byte limit (64 KiB) with multibyte Chinese text: reject explicitly, never silently drop.
  // Use terminal_recent with long Chinese text to build large valid attachments without remote reads.
  const { store: bigStore } = createStore({
    terminalText: '中'.repeat(15000) // 45,000 UTF-8 bytes
  })
  const b1 = await bigStore.capture({ sessionId: 's1', kind: 'terminal_recent', terminalId: 'term-1' })
  const b2 = await bigStore.capture({ sessionId: 's1', kind: 'terminal_recent', terminalId: 'term-2' })
  assert.ok(utf8ByteLength(b1.preview) > 32 * 1024)
  await assert.rejects(async () => bigStore.resolveForSend([b1.id, b2.id], 's1'), /64 KiB/)
})

test('discard and session discard remove tokens without remote side effects', async () => {
  const { store, calls } = createStore()
  const a = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'material a'
  })
  const b = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'material b'
  })
  const c = await store.capture({
    sessionId: 's2',
    kind: 'terminal_selection',
    terminalId: 'term-other',
    text: 'material c'
  })
  const before = calls.readFile.length + calls.termRead.length + calls.monitorRead.length
  assert.equal(store.discard(a.id), true)
  assert.equal(store.discard(a.id), false)
  assert.throws(() => store.resolveForSend([a.id], 's1'), /失效/)
  assert.equal(store.discardSession('s1'), 1)
  assert.throws(() => store.resolveForSend([b.id], 's1'), /失效/)
  assert.equal(store.resolveForSend([c.id], 's2').length, 1)
  assert.equal(calls.readFile.length + calls.termRead.length + calls.monitorRead.length, before)
})

test('same-name hosts, panes and conversations stay isolated by session and terminal ownership', async () => {
  const { store } = createStore({
    getSessionInfo: (sid) =>
      sid === 's1' || sid === 's2' ? { name: 'Prod', host: '10.0.0.5' } : null,
    listTerminalIds: (sid) => (sid === 's1' ? ['term-a', 'term-b'] : ['term-a'])
  })
  const fromA = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-b',
    text: 'from pane b on host A'
  })
  assert.equal(fromA.source.hostName, 'Prod (10.0.0.5)')
  assert.equal(fromA.source.sourceLabel, '终端 term-b')
  // Same host label on another session must still be rejected by authoritative session id.
  const fromB = await store.capture({
    sessionId: 's2',
    kind: 'terminal_selection',
    terminalId: 'term-a',
    text: 'from host B'
  })
  assert.throws(() => store.resolveForSend([fromB.id], 's1'), /不属于本次目标会话/)
  assert.equal(store.resolveForSend([fromA.id], 's1')[0].text, 'from pane b on host A')
  // Another pane on the same session can attach, but a terminal from a foreign session cannot.
  await assert.rejects(
    store.capture({
      sessionId: 's1',
      kind: 'terminal_selection',
      terminalId: 'term-other',
      text: 'foreign pane'
    }),
    /不属于当前目标主机/
  )
})

test('captured snapshots are historical: source file changes need manual refresh; closed terminals are not re-read', async () => {
  let fileContent = 'old line\nsecond'
  let terminals = ['term-1']
  const { store, calls } = createStore({
    readFile: async () => ({ content: fileContent, encoding: 'utf8', size: fileContent.length }),
    listTerminalIds: () => terminals
  })
  const captured = await store.capture({
    sessionId: 's1',
    kind: 'file_snippet',
    path: '/var/log/app.log',
    startLine: 1,
    endLine: 1
  })
  assert.equal(captured.preview, 'old line')
  const readsAfterCapture = calls.readFile.length
  fileContent = 'new line\nsecond'
  // Resolving/sending does not re-read the changed source; the captured snapshot is sent as-is.
  assert.equal(store.resolveForSend([captured.id], 's1')[0].text, 'old line')
  assert.equal(calls.readFile.length, readsAfterCapture)
  // Only an explicit refresh request creates a new capture from the current file content.
  const refreshed = await store.capture(
    {
      sessionId: 's1',
      kind: 'file_snippet',
      path: '/var/log/app.log',
      startLine: 1,
      endLine: 1
    }
  )
  assert.equal(refreshed.preview, 'new line')

  const termAtt = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'before close'
  })
  terminals = []
  // A previously captured snapshot remains usable, but new capture from the closed terminal is rejected.
  assert.equal(store.resolveForSend([termAtt.id], 's1')[0].text, 'before close')
  await assert.rejects(
    store.capture({
      sessionId: 's1',
      kind: 'terminal_selection',
      terminalId: 'term-1',
      text: 'after close'
    }),
    /不属于当前目标主机/
  )
})

test('truncation alone does not claim redaction, and expired attachment bodies are rejected on send', async () => {
  let clock = now
  const { store } = createStore({
    terminalText: 'x'.repeat(AI_ATTACHMENT_LIMITS.maxCharsPerAttachment + 20),
    now: () => clock
  })
  const att = await store.capture({
    sessionId: 's1',
    kind: 'terminal_recent',
    terminalId: 'term-1'
  })
  assert.equal(att.source.truncated, true)
  assert.equal(att.source.redacted, false)
  clock = now + AI_ATTACHMENT_LIMITS.ttlMs + 1
  assert.throws(() => store.resolveForSend([att.id], 's1'), /失效|不存在/)
})

test('main releases accepted attachments and keeps them for retry when run start fails', async () => {
  const { startRunReleasingAttachments } = await import('./contextAttachments.ts')
  const { store } = createStore()
  const att = await store.capture({
    sessionId: 's1',
    kind: 'terminal_selection',
    terminalId: 'term-1',
    text: 'password=supersecret123'
  })
  const resolved = store.resolveForSend([att.id], 's1')
  assert.equal(resolved.length, 1)
  // A rejected start must not consume the attachment; the user can retry it.
  assert.throws(
    () =>
      startRunReleasingAttachments(store, resolved, () => {
        throw new Error('provider rejected')
      }),
    /provider rejected/
  )
  assert.equal(store.resolveForSend([att.id], 's1').length, 1)
  // Once the main process accepts the run, the token can no longer be reused,
  // even by the same session or after a renderer reload.
  const snapshot = startRunReleasingAttachments(store, resolved, () => ({ runId: 'r1' }))
  assert.deepEqual(snapshot, { runId: 'r1' })
  assert.throws(() => store.resolveForSend([att.id], 's1'), /附件已失效/)
  assert.throws(() => store.resolveForSend([att.id], 's2'), /目标会话|附件已失效/)
  // Cross-host ids are still rejected before release.
  const other = await store.capture({
    sessionId: 's2',
    kind: 'terminal_selection',
    terminalId: 'term-other',
    text: 'stage-only'
  })
  assert.throws(() => store.resolveForSend([other.id], 's1'), /不属于本次目标会话/)
})

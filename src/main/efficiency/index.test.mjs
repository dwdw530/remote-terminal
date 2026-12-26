import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  listQuickCommands,
  saveQuickCommand,
  deleteQuickCommand
} from './quickCommands.ts'
import {
  MAX_COMMAND_HISTORY,
  TerminalInputLineTracker,
  clearCommandHistory,
  deleteCommandHistory,
  listCommandHistory,
  looksLikePasswordPrompt,
  recordCommandHistory
} from './history.ts'
import { TerminalLogManager, buildLogFileName } from '../ssh/logger.ts'
import {
  extractCommandPlaceholders,
  renderCommandTemplate
} from '../../shared/quickCommand.ts'
import {
  resolveDispatchTargets,
  resolveSyncTargets
} from '../../shared/syncInput.ts'

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE quick_commands (
      id TEXT PRIMARY KEY,
      group_name TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      auto_enter INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE command_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      command TEXT NOT NULL,
      executed_at TEXT NOT NULL
    );
  `)
  return db
}

function countHistory(db) {
  return Number(db.prepare('SELECT COUNT(*) AS c FROM command_history').get().c)
}

/* ------------------------------------------------------------------ */
/* 1. Quick command CRUD & validation                                  */
/* ------------------------------------------------------------------ */

test('quick commands support create, group/sort ordering, update, delete and validation', () => {
  const db = createDb()
  try {
    const c1 = saveQuickCommand(
      { groupName: 'disk', name: 'df', command: 'df -h', autoEnter: true, sortOrder: 2 },
      db
    )
    const c2 = saveQuickCommand(
      { groupName: 'disk', name: 'du', command: 'du -sh *', autoEnter: false, sortOrder: 1 },
      db
    )
    const c3 = saveQuickCommand(
      { groupName: 'net', name: 'ss', command: 'ss -tulnp', autoEnter: true, sortOrder: 0 },
      db
    )
    assert.ok(c1.id && c2.id && c3.id)
    assert.equal(c1.autoEnter, true)
    assert.equal(c2.autoEnter, false)

    const listed = listQuickCommands(db)
    assert.deepEqual(
      listed.map((c) => c.name),
      ['du', 'df', 'ss']
    )
    assert.equal(listed[0].groupName, 'disk')
    assert.equal(listed[2].groupName, 'net')

    const updated = saveQuickCommand(
      {
        id: c2.id,
        groupName: 'disk',
        name: 'du-top',
        command: 'du -sh * | sort -h',
        autoEnter: true,
        sortOrder: 0
      },
      db
    )
    assert.equal(updated.id, c2.id)
    assert.equal(updated.name, 'du-top')
    const afterUpdate = listQuickCommands(db)
    assert.equal(afterUpdate[0].name, 'du-top')
    assert.equal(afterUpdate[0].command, 'du -sh * | sort -h')

    assert.equal(deleteQuickCommand(c1.id, db), true)
    assert.equal(deleteQuickCommand(c1.id, db), false)
    assert.equal(listQuickCommands(db).length, 2)

    assert.throws(() => saveQuickCommand({ name: '', command: 'ls' }, db), /名称不能为空/)
    assert.throws(
      () => saveQuickCommand({ name: 'x'.repeat(101), command: 'ls' }, db),
      /快捷命令名称过长/
    )
    assert.throws(
      () => saveQuickCommand({ name: 'big', command: 'x'.repeat(4001) }, db),
      /命令过长/
    )
    assert.throws(
      () => saveQuickCommand({ groupName: 'g'.repeat(61), name: 'x', command: 'ls' }, db),
      /分组名称过长/
    )
    assert.throws(
      () => saveQuickCommand({ name: 'x', command: 'ls', autoEnter: 'yes' }, db),
      /无效的自动回车设置/
    )
    assert.throws(
      () => saveQuickCommand({ name: 'x', command: 'ls', sortOrder: 1.5 }, db),
      /无效的排序值/
    )
    assert.throws(() => saveQuickCommand({ id: '', name: 'x', command: 'ls' }, db), /无效的快捷命令 ID/)
    assert.throws(
      () => saveQuickCommand({ id: 'missing-id', name: 'x', command: 'ls' }, db),
      /快捷命令不存在/
    )
    assert.throws(() => deleteQuickCommand('', db), /无效的快捷命令 ID/)
  } finally {
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* 2. Placeholder extraction & rendering                               */
/* ------------------------------------------------------------------ */

test('quick command placeholders extract defaults and render safely', () => {
  const template = 'ssh {{user}}@{{host:example.com}} -p {{port:22}} {{user}}'
  const placeholders = extractCommandPlaceholders(template)
  assert.deepEqual(placeholders, [
    { key: 'user', defaultValue: null },
    { key: 'host', defaultValue: 'example.com' },
    { key: 'port', defaultValue: '22' }
  ])

  const merged = extractCommandPlaceholders('{{host}} {{host:fallback}}')
  assert.deepEqual(merged, [{ key: 'host', defaultValue: 'fallback' }])

  assert.equal(
    renderCommandTemplate(template, { user: 'root' }),
    'ssh root@example.com -p 22 root'
  )
  assert.equal(
    renderCommandTemplate(template, { user: 'admin', host: '10.0.0.1', port: '2222' }),
    'ssh admin@10.0.0.1 -p 2222 admin'
  )
  assert.equal(
    renderCommandTemplate('{{host:fallback}}', { host: '' }),
    'fallback'
  )
  // Same-name placeholders share the merged default regardless of declaration order.
  assert.equal(renderCommandTemplate('{{host}} {{host:fallback}}', {}), 'fallback fallback')
  assert.equal(renderCommandTemplate('{{host:fallback}} {{host}}', {}), 'fallback fallback')
  assert.equal(
    renderCommandTemplate('{{host}} {{host:fallback}}', { host: 'db1' }),
    'db1 db1'
  )
  assert.throws(() => renderCommandTemplate(template, {}), /缺少必填参数：user/)
  assert.equal(renderCommandTemplate('ls -la', { ignored: 'x' }), 'ls -la')
})

/* ------------------------------------------------------------------ */
/* 3. Command history storage, dedupe, 2000 cap and queries            */
/* ------------------------------------------------------------------ */

test('command history dedupes consecutive commands and trims to 2000 rows', () => {
  const db = createDb()
  try {
    const first = recordCommandHistory('s1', 'ls -la', db)
    assert.ok(first)
    const second = recordCommandHistory('s1', 'ls -la', db)
    assert.equal(second.id, first.id)
    assert.equal(countHistory(db), 1)

    const otherSession = recordCommandHistory('s2', 'ls -la', db)
    assert.notEqual(otherSession.id, first.id)
    assert.equal(countHistory(db), 2)

    const different = recordCommandHistory('s2', 'pwd', db)
    assert.notEqual(different.id, otherSession.id)
    assert.equal(countHistory(db), 3)

    for (let i = 0; i < MAX_COMMAND_HISTORY + 5; i += 1) {
      recordCommandHistory('bulk', `echo cmd-${i}`, db)
    }
    const total = countHistory(db)
    assert.equal(total, MAX_COMMAND_HISTORY)
    const allBulk = listCommandHistory({ sessionId: 'bulk', limit: 2000 }, db)
    assert.equal(allBulk.length, 2000)
    assert.equal(allBulk.some((e) => e.command === 'echo cmd-0'), false)
    assert.equal(allBulk[0].command, `echo cmd-${MAX_COMMAND_HISTORY + 4}`)

    // Filtering and case-insensitive keyword search.
    recordCommandHistory('s1', 'Tail /var/log/Nginx.log', db)
    const filtered = listCommandHistory({ sessionId: 's1', query: 'nginx' }, db)
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].command, 'Tail /var/log/Nginx.log')
    assert.equal(listCommandHistory({ query: 'CMD-1999' }, db).length, 1)
    assert.equal(listCommandHistory({ limit: 2 }, db).length, 2)

    assert.equal(deleteCommandHistory(filtered[0].id, db), true)
    assert.equal(deleteCommandHistory(filtered[0].id, db), false)
    assert.throws(() => deleteCommandHistory(0, db), /无效的历史记录 ID/)

    recordCommandHistory('s1', 'uptime', db)
    const clearedSession = clearCommandHistory('s1', db)
    assert.ok(clearedSession >= 1)
    assert.equal(listCommandHistory({ sessionId: 's1' }, db).length, 0)
    assert.ok(clearCommandHistory(undefined, db) > 0)
    assert.equal(countHistory(db), 0)
  } finally {
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* 4. Password prompt protection and redaction                         */
/* ------------------------------------------------------------------ */

test('password prompts are detected and interactive input tracking avoids false records', () => {
  assert.equal(looksLikePasswordPrompt('user@host:~$ '), false)
  assert.equal(looksLikePasswordPrompt('password: '), true)
  assert.equal(looksLikePasswordPrompt('[sudo] password for root:'), true)
  assert.equal(looksLikePasswordPrompt('Enter passphrase for key /home/user/.ssh/id_rsa:'), true)
  assert.equal(looksLikePasswordPrompt('\x1b[33mVerification code:\x1b[0m '), true)
  assert.equal(looksLikePasswordPrompt('请输入密码：'), true)
  assert.equal(looksLikePasswordPrompt('登录口令: '), true)
  assert.equal(looksLikePasswordPrompt('短信验证码：'), true)

  const tracker = new TerminalInputLineTracker()
  assert.deepEqual(tracker.processInput('ls -la\r', 'user@host:~$ '), ['ls -la'])
  assert.deepEqual(tracker.processInput('secret\r', 'password: '), [])
  assert.deepEqual(tracker.processInput('vim\x1b[A\r', 'user@host:~$ '), [])
  assert.deepEqual(tracker.processInput('abc\x03ls\r', 'user@host:~$ '), ['ls'])
  assert.deepEqual(tracker.processInput('lsx\x7f\r', 'user@host:~$ '), ['ls'])
  assert.deepEqual(
    tracker.processInput('\x1b[200~echo hi\x1b[201~\r', 'user@host:~$ '),
    ['echo hi']
  )
  assert.deepEqual(
    tracker.processInput('\x1b[200~echo a\necho b\x1b[201~\r', 'user@host:~$ '),
    []
  )
})

test('command history redacts secrets before persisting', () => {
  const db = createDb()
  try {
    recordCommandHistory('s1', 'export API_KEY=supersecretvalue', db)
    recordCommandHistory('s1', 'curl postgres://user:secretpass@db.example.com/app', db)
    const rows = listCommandHistory({}, db)
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.ok(!row.command.includes('supersecretvalue'))
      assert.ok(!row.command.includes('secretpass'))
      assert.ok(row.command.includes('REDACTED'))
    }
  } finally {
    db.close()
  }
})

/* ------------------------------------------------------------------ */
/* 5. Terminal log manager                                             */
/* ------------------------------------------------------------------ */

test('log filenames sanitize Windows reserved names and illegal characters', () => {
  const date = new Date(2026, 0, 2, 3, 4, 5)
  assert.equal(
    buildLogFileName('prod:1/a', date, 'abcdef123456'),
    'prod_1_a_20260102-030405_abcdef.log'
  )
  assert.equal(buildLogFileName('CON', date, '123456'), '_CON_20260102-030405_123456.log')
  assert.equal(buildLogFileName('NUL', date, '123456'), '_NUL_20260102-030405_123456.log')
  assert.equal(buildLogFileName('', date, ''), 'session_20260102-030405_term.log')
})

test('terminal logger strips ANSI, supports raw mode, idempotent start, stop trailer and safe open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-log-test-'))
  try {
    const fixedNow = () => new Date(2026, 0, 2, 3, 4, 5)
    const manager = new TerminalLogManager({ baseDir: dir, now: fixedNow })

    const started = manager.start({
      terminalId: 'term-abcdef',
      sessionId: 's1',
      sessionName: 'web:1/a',
      stripAnsi: true
    })
    assert.equal(started.recording, true)
    assert.equal(started.bytesWritten, 0)
    assert.ok(started.filePath)
    assert.match(path.basename(started.filePath), /^web_1_a_20260102-030405_term-a\.log$/)

    const again = manager.start({
      terminalId: 'term-abcdef',
      sessionId: 's1',
      sessionName: 'web:1/a',
      stripAnsi: true
    })
    assert.equal(again.filePath, started.filePath)

    manager.append('term-abcdef', '\x1b[31mred\x1b[0m\r\nline2')
    const stopped = manager.stop('term-abcdef')
    assert.equal(stopped.recording, false)
    assert.ok(stopped.bytesWritten > 0)

    // Raw stream mode keeps escape sequences.
    const raw = manager.start({
      terminalId: 'term-raw',
      sessionId: 's1',
      sessionName: 'raw',
      stripAnsi: false
    })
    manager.append('term-raw', '\x1b[32mgreen\x1b[0m')
    manager.stop('term-raw')

    await manager.closeAll()

    const strippedContent = fs.readFileSync(started.filePath, 'utf8')
    assert.ok(strippedContent.includes('=== Remote Terminal Log Started:'))
    assert.ok(strippedContent.includes('red\nline2'))
    assert.ok(strippedContent.includes('red\nline2\n=== Remote Terminal Log Ended:'))
    assert.ok(!strippedContent.includes('\x1b[31m'))
    assert.ok(strippedContent.includes('=== Remote Terminal Log Ended:'))

    const rawContent = fs.readFileSync(raw.filePath, 'utf8')
    assert.ok(rawContent.includes('\x1b[32mgreen\x1b[0m'))
    assert.ok(rawContent.includes('\x1b[32mgreen\x1b[0m\n=== Remote Terminal Log Ended:'))

    const opened = []
    assert.equal(manager.openLogDir('/etc/passwd', (p) => opened.push(p)), false)
    assert.equal(opened.length, 0)
    assert.equal(manager.openLogDir(started.filePath, (p) => opened.push(p)), true)
    assert.deepEqual(opened, [path.resolve(started.filePath)])
    fs.unlinkSync(started.filePath)
    assert.equal(manager.openLogDir(started.filePath, (p) => opened.push(p)), false)
    assert.equal(opened.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('terminal logger degrades gracefully when the directory cannot be created', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-log-fail-'))
  try {
    const blockingFile = path.join(root, 'not-a-dir')
    fs.writeFileSync(blockingFile, 'x')
    const manager = new TerminalLogManager({ baseDir: blockingFile })
    const state = manager.start({
      terminalId: 'term-fail',
      sessionId: 's1',
      sessionName: 'fail'
    })
    assert.equal(state.recording, false)
    assert.ok(state.error)
    // Must not throw on subsequent append/stop/close.
    manager.append('term-fail', 'hello')
    assert.equal(manager.stop('term-fail')?.recording, false)
    await manager.closeAll()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 6. Sync input target resolution                                     */
/* ------------------------------------------------------------------ */

test('sync input targets respect enabled/mode/connected panes and never double-send source', () => {
  const disabled = { enabled: false, mode: 'tab', customPaneIds: [] }
  assert.deepEqual(resolveSyncTargets(disabled, ['p1', 'p2'], ['p1', 'p2']), [])
  assert.deepEqual(resolveDispatchTargets('p1', disabled, ['p1', 'p2'], ['p1', 'p2']), ['p1'])

  const tabMode = { enabled: true, mode: 'tab', customPaneIds: [] }
  const tabTargets = resolveSyncTargets(tabMode, ['p1', 'p2', 'p3'], ['p1', 'p3', 'p4'])
  assert.deepEqual(tabTargets, ['p1', 'p3'])
  assert.deepEqual(
    resolveDispatchTargets('p1', tabMode, ['p1', 'p2', 'p3'], ['p1', 'p3', 'p4']),
    ['p1', 'p3']
  )
  assert.deepEqual(
    resolveDispatchTargets('p2', tabMode, ['p1', 'p2', 'p3'], ['p1', 'p3', 'p4']),
    ['p2']
  )

  const customMode = {
    enabled: true,
    mode: 'custom',
    customPaneIds: ['p2', 'p4', 'missing', 'p2']
  }
  assert.deepEqual(resolveSyncTargets(customMode, ['p1'], ['p1', 'p2']), ['p2'])
  assert.deepEqual(resolveDispatchTargets('p2', customMode, ['p1'], ['p1', 'p2']), ['p2'])
  assert.deepEqual(resolveDispatchTargets('p1', customMode, ['p1'], ['p1', 'p2']), ['p1'])
})

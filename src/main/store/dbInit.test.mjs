import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DatabaseCompatibilityError,
  MAX_SUPPORTED_SCHEMA_VERSION,
  MIGRATIONS,
  assertDatabaseCompatible,
  migrateDatabase
} from './migrations.ts'
import { openDatabaseFile } from './dbInit.ts'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rt-db-'))
}

async function removeDir(dir) {
  // Windows may keep a short-lived handle after sqlite closes WAL files; retry briefly.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return
    } catch (err) {
      if (err?.code !== 'EBUSY' && err?.code !== 'EPERM') throw err
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

function seedVersion(dir, version, fileName = 'remote-terminal.db') {
  const file = path.join(dir, fileName)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON;')
  migrateDatabase(db, MIGRATIONS.filter((m) => m.version <= version))
  return { file, db }
}

function insertSampleData(db, version) {
  const t = '2026-01-01T00:00:00.000Z'
  db.prepare(
    `INSERT INTO sessions (id, name, type, host, port, username, auth_type, key_path, created_at, updated_at)
     VALUES ('s1', 'demo', 'ssh', '127.0.0.1', 22, 'tester', 'password', NULL, ?, ?)`
  ).run(t, t)
  db.prepare(
    'INSERT INTO secrets (session_id, ciphertext, created_at) VALUES (?, ?, ?)'
  ).run('s1', Buffer.from('synthetic-encrypted-bytes'), t)
  db.prepare(
    'INSERT INTO known_hosts (host_port, key_type, fingerprint, added_at) VALUES (?, ?, ?, ?)'
  ).run('127.0.0.1:22', 'ssh-ed25519', 'SHA256:demo', t)
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('language', 'en')
  db.prepare(
    'INSERT INTO quick_commands (id, group_name, name, command, auto_enter, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('q1', '', 'uptime', 'uptime', 0, 0)
  db.prepare(
    'INSERT INTO command_history (session_id, command, executed_at) VALUES (?, ?, ?)'
  ).run('s1', 'uptime', t)
  db.prepare(
    `INSERT INTO ai_conversations (id, session_id, title, created_at, updated_at)
     VALUES ('c1', 's1', 'chat', ?, ?)`
  ).run(t, t)
  db.prepare(
    'INSERT INTO ai_messages (conversation_id, role, content, reasoning_content, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run('c1', 'user', 'hello', null, t)
  db.prepare(
    `INSERT INTO ai_providers (id, name, base_url, model, api_key_ciphertext, supports_tools, context_limit, created_at, updated_at)
     VALUES ('p1', 'fake', 'http://127.0.0.1:1', 'fake-model', ?, 1, 128000, ?, ?)`
  ).run(Buffer.from('synthetic-key-bytes'), t, t)
  if (version >= 6) {
    db.prepare(
      `INSERT INTO session_groups (id, parent_id, name, sort_order)
       VALUES ('g1', NULL, 'prod', 0)`
    ).run()
    db.prepare('UPDATE sessions SET group_id = ?, sort_order = 1 WHERE id = ?').run('g1', 's1')
  }
  if (version >= 7) {
    db.prepare(
      `INSERT INTO ai_runs (id, session_id, provider_id, status, prompt, error, started_at, ended_at)
       VALUES ('r1', 's1', 'p1', 'done', 'task', NULL, ?, ?)`
    ).run(t, t)
  }
  if (version >= 8) {
    db.prepare(
      `INSERT INTO sftp_bookmarks
        (id, session_id, name, remote_path, local_path, target_fingerprint, version, created_at, updated_at)
       VALUES ('b1', 's1', 'logs', '/var/log', NULL, 'fp:127.0.0.1:22', 1, ?, ?)`
    ).run(t, t)
  }
}

function snapshot(db, version) {
  const out = {}
  out.version = db.prepare('SELECT version FROM schema_version').get().version
  out.sessions = db
    .prepare('SELECT id, name, group_id, sort_order FROM sessions ORDER BY id')
    .all()
    .map((row) => ({ ...row }))
  out.secrets = db
    .prepare('SELECT session_id, ciphertext, created_at FROM secrets ORDER BY session_id')
    .all()
    .map((row) => ({
      session_id: row.session_id,
      bytes: Buffer.from(row.ciphertext).toString('base64'),
      created_at: row.created_at
    }))
  out.hostkeys = db
    .prepare('SELECT host_port, key_type, fingerprint FROM known_hosts ORDER BY host_port')
    .all()
    .map((row) => ({ ...row }))
  out.settings = db.prepare('SELECT key, value FROM settings ORDER BY key').all().map((r) => ({ ...r }))
  out.quick = db.prepare('SELECT id, name, command FROM quick_commands ORDER BY id').all().map((r) => ({ ...r }))
  out.history = db
    .prepare('SELECT command, session_id FROM command_history ORDER BY id')
    .all()
    .map((r) => ({ ...r }))
  out.messages = db
    .prepare('SELECT conversation_id, role, content FROM ai_messages ORDER BY id')
    .all()
    .map((r) => ({ ...r }))
  out.providers = db
    .prepare('SELECT id, name, base_url, model, api_key_ciphertext FROM ai_providers ORDER BY id')
    .all()
    .map((r) => ({ ...r, api_key_ciphertext: Buffer.from(r.api_key_ciphertext).toString('base64') }))
  out.foreignKeyErrors = db.prepare('PRAGMA foreign_key_check').all().length
  if (version >= 6) {
    out.groups = db.prepare('SELECT id, name FROM session_groups ORDER BY id').all().map((r) => ({ ...r }))
  }
  if (version >= 7) {
    out.tasks = db
      .prepare('SELECT id, session_id, status, prompt FROM ai_runs ORDER BY id')
      .all()
      .map((r) => ({ ...r }))
  }
  if (version >= 8) {
  out.bookmarks = db
    .prepare(
      'SELECT id, name, remote_path, local_path, target_fingerprint, version FROM sftp_bookmarks ORDER BY id'
    )
      .all()
      .map((r) => ({ ...r }))
  }
  return out
}

test('fresh temp file creates schema v8 with foreign keys enabled', async () => {
  const dir = tempDir()
  try {
    const opened = openDatabaseFile({ userDataDir: dir })
    try {
      assert.equal(opened.version, MAX_SUPPORTED_SCHEMA_VERSION)
      assert.equal(opened.version, 8)
      assert.equal(opened.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
      assert.ok(
        opened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sftp_bookmarks'").get()
      )
      // Reopening is a no-op and keeps the schema version.
      opened.db.close()
      const reopened = openDatabaseFile({ userDataDir: dir })
      assert.equal(reopened.version, 8)
      assert.equal(reopened.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
      reopened.db.close()
    } catch (err) {
      try {
        opened.db.close()
      } catch {
        // already closed
      }
      throw err
    }
  } finally {
    await removeDir(dir)
  }
})

for (const from of [6, 7, 8]) {
  test(`v${from} -> v8 upgrade preserves sessions, groups, settings, fingerprints, ciphertext, history and bookmarks`, async () => {
    const dir = tempDir()
    try {
      const { db } = seedVersion(dir, from)
      insertSampleData(db, from)
      const before = snapshot(db, from)
      db.close()

      const opened = openDatabaseFile({ userDataDir: dir })
      try {
        assert.equal(opened.version, 8)
        const after = snapshot(opened.db, 8)
        assert.equal(after.version, 8)
        assert.equal(after.foreignKeyErrors, 0)
        assert.deepEqual(after.sessions, before.sessions)
        assert.deepEqual(after.secrets, before.secrets)
        assert.deepEqual(after.hostkeys, before.hostkeys)
        assert.deepEqual(after.settings, before.settings)
        assert.deepEqual(after.quick, before.quick)
        assert.deepEqual(after.history, before.history)
        assert.deepEqual(after.messages, before.messages)
        assert.deepEqual(after.providers, before.providers)
        if (from >= 6) assert.deepEqual(after.groups, before.groups)
        if (from >= 7) assert.deepEqual(after.tasks, before.tasks)
        if (from === 8) assert.deepEqual(after.bookmarks, before.bookmarks)
        // v8 bookmarks table exists after upgrades from v6/v7.
        assert.ok(
          opened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sftp_bookmarks'").get()
        )
      } finally {
        opened.db.close()
      }

      // v8 reopen does not re-run migrations or alter data.
      const reopened = openDatabaseFile({ userDataDir: dir })
      try {
        assert.equal(reopened.version, 8)
        assert.deepEqual(snapshot(reopened.db, 8).secrets, before.secrets)
        assert.equal(
          reopened.db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c,
          1
        )
      } finally {
        reopened.db.close()
      }
    } finally {
      await removeDir(dir)
    }
  })
}

test('future schema version and corrupt version stop before modifying structure or data', async () => {
  const dir = tempDir()
  try {
    const { file, db } = seedVersion(dir, 8)
    insertSampleData(db, 8)
    db.prepare('UPDATE schema_version SET version = 9').run()
    const before = snapshot(db, 8)
    db.close()

    assert.throws(
      () => openDatabaseFile({ userDataDir: dir }),
      (err) => {
        assert.ok(err instanceof DatabaseCompatibilityError)
        assert.equal(err.code, 'future-version')
        assert.equal(err.foundVersion, 9)
        assert.match(err.message, /保留/)
        assert.match(err.message, /匹配的程序版本/)
        assert.match(err.message, /备份恢复/)
        return true
      }
    )

    const check = new DatabaseSync(file)
    try {
      assert.deepEqual(snapshot(check, 8), before)
      assert.equal(check.prepare('SELECT version FROM schema_version').get().version, 9)
    } finally {
      check.close()
    }
    // The existing file must survive the failed startup.
    assert.equal(fs.existsSync(file), true)

    // Corrupted version values are rejected without touching the row.
    for (const corrupt of [
      "UPDATE schema_version SET version = 'abc'",
      'DELETE FROM schema_version',
      'UPDATE schema_version SET version = 1.5',
      'DROP TABLE schema_version; CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (-1)'
    ]) {
      const cdir = tempDir()
      try {
        const seeded = seedVersion(cdir, 8)
        seeded.db.exec(corrupt)
        seeded.db.close()
        assert.throws(
          () => openDatabaseFile({ userDataDir: cdir }),
          (err) => err instanceof DatabaseCompatibilityError && err.code === 'corrupt-version'
        )
        const handle = new DatabaseSync(path.join(cdir, 'remote-terminal.db'))
        try {
          assert.equal(handle.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 0)
        } finally {
          handle.close()
        }
      } finally {
        await removeDir(cdir)
      }
    }
  } finally {
    await removeDir(dir)
  }
})

test('a database with tables but no schema_version is treated as corrupt', async () => {
  const dir = tempDir()
  try {
    const file = path.join(dir, 'remote-terminal.db')
    const db = new DatabaseSync(file)
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO sessions VALUES ('s1', 'keep')")
    db.close()
    assert.throws(
      () => openDatabaseFile({ userDataDir: dir }),
      (err) => err instanceof DatabaseCompatibilityError && err.code === 'corrupt-version'
    )
    const verify = new DatabaseSync(file)
    try {
      assert.equal(verify.prepare('SELECT name FROM sessions').get().name, 'keep')
      assert.equal(
        verify.prepare("SELECT name FROM sqlite_master WHERE name='schema_version'").get(),
        undefined
      )
    } finally {
      verify.close()
    }
  } finally {
    await removeDir(dir)
  }
})

test('unreadable or non-SQLite file fails without deleting the existing file', async () => {
  const dir = tempDir()
  try {
    const file = path.join(dir, 'remote-terminal.db')
    fs.writeFileSync(file, 'this is not a sqlite database')
    assert.throws(
      () => openDatabaseFile({ userDataDir: dir }),
      (err) => err instanceof DatabaseCompatibilityError && err.code === 'unreadable'
    )
    assert.equal(fs.readFileSync(file, 'utf8'), 'this is not a sqlite database')
  } finally {
    await removeDir(dir)
  }
})

test('a failed first-time migration cleans up the half-created file and retry succeeds', async () => {
  const dir = tempDir()
  try {
    const failing = [
      ...MIGRATIONS.slice(0, 7),
      {
        version: 8,
        up: () => {
          throw new Error('injected failure')
        }
      }
    ]
    assert.throws(() => openDatabaseFile({ userDataDir: dir, migrations: failing }), /injected failure/)
    assert.equal(fs.existsSync(path.join(dir, 'remote-terminal.db')), false)
    assert.equal(fs.existsSync(path.join(dir, 'remote-terminal.db-wal')), false)
    assert.equal(fs.existsSync(path.join(dir, 'remote-terminal.db-shm')), false)

    // Retry with the normal migrations succeeds from a clean state.
    const opened = openDatabaseFile({ userDataDir: dir })
    try {
      assert.equal(opened.version, 8)
      assert.equal(opened.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 0)
    } finally {
      opened.db.close()
    }
  } finally {
    await removeDir(dir)
  }
})

test('an existing database failing a later migration keeps v7 data and the same file for retry', async () => {
  const dir = tempDir()
  try {
    const { file, db } = seedVersion(dir, 7)
    insertSampleData(db, 7)
    const before = snapshot(db, 7)
    db.close()

    const failing = [
      ...MIGRATIONS.slice(0, 7),
      {
        version: 8,
        up: () => {
          throw new Error('injected v8 failure')
        }
      }
    ]
    assert.throws(() => openDatabaseFile({ userDataDir: dir, migrations: failing }), /injected v8 failure/)
    assert.equal(fs.existsSync(file), true)

    // The half-step is rolled back and the database remains at v7.
    const check = new DatabaseSync(file)
    try {
      assert.equal(check.prepare('SELECT version FROM schema_version').get().version, 7)
      assert.equal(
        check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sftp_bookmarks'").get(),
        undefined
      )
      assert.deepEqual(snapshot(check, 7), before)
    } finally {
      check.close()
    }

    // Retrying with the real migrations succeeds and preserves v7 data.
    const opened = openDatabaseFile({ userDataDir: dir })
    try {
      assert.equal(opened.version, 8)
      const after = snapshot(opened.db, 8)
      assert.deepEqual(after.secrets, before.secrets)
      assert.deepEqual(after.settings, before.settings)
      assert.ok(
        opened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sftp_bookmarks'").get()
      )
    } finally {
      opened.db.close()
    }
  } finally {
    await removeDir(dir)
  }
})

test('assertDatabaseCompatible is a no-op for a fresh empty handle', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.doesNotThrow(() => assertDatabaseCompatible(db))
    migrateDatabase(db)
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 8)
  } finally {
    db.close()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrateDatabase } from './migrations.ts'
import { BookmarkDirectoryError, openSftpBookmark } from '../sftp/bookmarkNavigation.ts'
import { commitSessionImport, parseSessionImportJson } from './sessionTransfer.ts'
import {
  deleteSession,
  listSessions,
  saveSession,
  setSessionDbProvider,
  setSessionSecretCryptoProvider,
  setSessionActivityProvider,
  validateSessionInput
} from './sessions.ts'
import {
  bookmarkTargetFingerprint,
  countBookmarks,
  deleteBookmark,
  listBookmarks,
  MAX_BOOKMARKS_PER_SESSION,
  normalizeBookmarkName,
  requireOpenableBookmark,
  saveBookmark,
  setBookmarkDbProvider,
  validateBookmarkLocalPath,
  validateBookmarkRemotePath
} from './bookmarks.ts'

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  migrateDatabase(db)
  return db
}

function setup() {
  const db = createDb()
  setSessionDbProvider(() => db)
  setBookmarkDbProvider(() => db)
  setSessionSecretCryptoProvider({ encrypt: async () => Buffer.from('x'), decrypt: async () => 'x' })
  setSessionActivityProvider(() => false)
  return db
}

test.afterEach(() => {
  setSessionDbProvider(null)
  setBookmarkDbProvider(null)
  setSessionSecretCryptoProvider(null)
  setSessionActivityProvider(null)
})

function insertSession(db, overrides = {}) {
  const now = '2026-12-30T00:00:00.000Z'
  const row = {
    id: 's-1',
    name: '测试站点',
    type: 'ssh',
    host: 'test.example',
    port: 22,
    username: 'ops',
    jump_session_id: null,
    ...overrides
  }
  db.prepare(
    `INSERT INTO sessions
      (id, name, type, host, port, username, auth_type, key_path,
       jump_session_id, proxy_type, proxy_host, proxy_port, proxy_username,
       group_id, sort_order, is_favorite, note, tags_json, color, rdp_options_json,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'password', NULL, ?, 'none', '', 0, '', NULL, 0, 0, '', '[]', NULL, NULL, ?, ?)`
  ).run(
    row.id,
    row.name,
    row.type,
    row.host,
    row.port,
    row.username,
    row.jump_session_id,
    now,
    now
  )
}

test('bookmark paths and names validate strictly without altering valid characters', () => {
  assert.equal(normalizeBookmarkName('  站点 资源  '), '站点 资源')
  for (const bad of ['', '   ', null, 12, {}, [], 'a\nb', 'x'.repeat(65)]) {
    assert.throws(() => normalizeBookmarkName(bad))
  }
  // Absolute POSIX paths keep case and internal spaces; trailing slashes are normalized.
  assert.equal(validateBookmarkRemotePath('/srv/Site Data/'), '/srv/Site Data')
  assert.equal(validateBookmarkRemotePath('/'), '/')
  assert.equal(validateBookmarkRemotePath('/a/./b/../c'), '/a/c')
  for (const bad of ['', '   ', 'relative/path', './x', '../x', '/a\u0000b', '/x\n', null, 5]) {
    assert.throws(() => validateBookmarkRemotePath(bad))
  }
  assert.equal(validateBookmarkLocalPath(undefined), null)
  assert.equal(validateBookmarkLocalPath(null), null)
  assert.equal(validateBookmarkLocalPath(''), null)
  assert.equal(validateBookmarkLocalPath('d:\\work\\site\\'), 'D:\\work\\site')
  assert.equal(validateBookmarkLocalPath('D:/work/site'), 'D:\\work\\site')
  assert.equal(validateBookmarkLocalPath('C:\\'), 'C:\\')
  for (const bad of ['relative\\dir', '\\\\server\\share', '//server/share', 'D:', 'D:\\a\nb', 42]) {
    assert.throws(() => validateBookmarkLocalPath(bad), Error, String(bad))
  }
})

test('bookmarks are isolated per session and sorted stably by name', () => {
  const db = setup()
  insertSession(db, { id: 's-1', name: '测试站点', host: 'test.example' })
  insertSession(db, { id: 's-2', name: '正式站点', host: 'prod.example' })

  const a = saveBookmark({
    sessionId: 's-1',
    name: '站点资源',
    remotePath: '/srv/site',
    localPath: 'D:\\work\\site-test'
  })
  const b = saveBookmark({ sessionId: 's-1', name: '每日归档', remotePath: '/srv/archive' })
  const c = saveBookmark({ sessionId: 's-2', name: '站点资源', remotePath: '/srv/site' })
  assert.equal(a.localPath, 'D:\\work\\site-test')
  assert.equal(b.localPath, null)
  assert.equal(a.version, 1)
  assert.equal(a.stale, false)
  assert.equal(a.targetFingerprint, bookmarkTargetFingerprint({
    type: 'ssh', host: 'test.example', port: 22, username: 'ops', jumpSessionId: null
  }))

  const s1 = listBookmarks('s-1')
  assert.deepEqual(s1.map((x) => x.name), ['每日归档', '站点资源'])
  const s2 = listBookmarks('s-2')
  assert.deepEqual(s2.map((x) => x.id), [c.id])
  assert.equal(countBookmarks('s-1'), 2)
  assert.equal(countBookmarks('s-2'), 1)
  assert.equal(countBookmarks('missing'), 0)

  // Same remote path with a different local pairing is allowed under another name.
  const d = saveBookmark({
    sessionId: 's-1',
    name: '站点资源（另一份）',
    remotePath: '/srv/site',
    localPath: 'E:\\site-copy'
  })
  assert.notEqual(d.id, a.id)
  // Exact same path combination is rejected and points at the existing bookmark.
  assert.throws(
    () => saveBookmark({ sessionId: 's-1', name: '重复', remotePath: '/srv/site', localPath: 'D:\\work\\site-test' }),
    /相同路径的书签已存在/
  )
  // Same name in the same session is rejected even with another path.
  assert.throws(
    () => saveBookmark({ sessionId: 's-1', name: '站点资源', remotePath: '/other' }),
    /同名书签/
  )
  // Same name in another session is fine.
  assert.doesNotThrow(() => saveBookmark({ sessionId: 's-2', name: '每日归档', remotePath: '/srv/archive' }))
})

test('bookmark updates, renames, unpairing and removal keep unrelated fields', () => {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/site',
    localPath: 'D:\\work\\site-test'
  })
  // Omitted localPath keeps the existing pairing.
  const renamed = saveBookmark({ id: saved.id, sessionId: 's-1', name: '站点资源', remotePath: '/srv/site' })
  assert.equal(renamed.id, saved.id)
  assert.equal(renamed.name, '站点资源')
  assert.equal(renamed.localPath, 'D:\\work\\site-test')
  // Explicit null removes the pairing but keeps the bookmark.
  const unpaired = saveBookmark({ id: saved.id, sessionId: 's-1', name: '站点资源', remotePath: '/srv/site', localPath: null })
  assert.equal(unpaired.localPath, null)
  assert.equal(listBookmarks('s-1').length, 1)
  // Updating an id from another session is rejected.
  insertSession(db, { id: 's-2', name: '正式站点', host: 'prod.example' })
  assert.throws(
    () => saveBookmark({ id: saved.id, sessionId: 's-2', name: 'x', remotePath: '/x' }),
    /书签不存在或不属于该会话/
  )
  deleteBookmark(saved.id)
  assert.equal(listBookmarks('s-1').length, 0)
  assert.throws(() => deleteBookmark(''), /无效的书签 ID/)
})

test('a changed target marks bookmarks stale and blocks re-pointing without explicit rebind', () => {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/site',
    localPath: 'D:\\work\\site-test'
  })
  const originalFingerprint = saved.targetFingerprint
  // A real jump target is needed for the jump-binding case (FK on jump_session_id).
  insertSession(db, { id: 'jump-1', name: 'bastion', host: 'bastion.example', username: 'admin' })

  // Changing host, port, username or jump target invalidates the old binding.
  for (const change of [
    { host: 'prod.example' },
    { port: 2222 },
    { username: 'deploy' },
    { jump_session_id: 'jump-1' }
  ]) {
    db.prepare(
      `UPDATE sessions SET host = ?, port = ?, username = ?, jump_session_id = ? WHERE id = 's-1'`
    ).run(
      change.host ?? 'test.example',
      change.port ?? 22,
      change.username ?? 'ops',
      change.jump_session_id ?? null
    )
    const listed = listBookmarks('s-1')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].stale, true, JSON.stringify(change))
    // Opening a stale bookmark is refused with an actionable message.
    assert.throws(
      () => requireOpenableBookmark({ id: saved.id, version: listed[0].version, includeLocal: true }),
      /目标已变更/
    )
    // Renaming stays allowed and keeps the old binding stale.
    const renamed = saveBookmark({ id: saved.id, sessionId: 's-1', name: '资源', remotePath: '/srv/site' })
    assert.equal(renamed.stale, true)
    assert.equal(renamed.targetFingerprint, originalFingerprint)
    // Re-pointing the path to the changed target needs an explicit rebind.
    assert.throws(
      () => saveBookmark({ id: saved.id, sessionId: 's-1', name: '资源', remotePath: '/srv/other' }),
      /重新绑定/
    )
    const rebound = saveBookmark({
      id: saved.id,
      sessionId: 's-1',
      name: '资源',
      remotePath: '/srv/other',
      localPath: 'D:\\work\\site-test',
      rebind: true
    })
    assert.equal(rebound.stale, false)
    assert.notEqual(rebound.targetFingerprint, originalFingerprint)
    // Restore the original target for the next iteration.
    db.prepare(
      `UPDATE sessions SET host = 'test.example', port = 22, username = 'ops', jump_session_id = NULL WHERE id = 's-1'`
    ).run()
    saveBookmark({
      id: saved.id,
      sessionId: 's-1',
      name: '资源',
      remotePath: '/srv/site',
      localPath: 'D:\\work\\site-test',
      rebind: true
    })
  }

  // RDP sessions cannot hold SSH directory bookmarks and existing ones become stale.
  db.prepare(`UPDATE sessions SET type = 'rdp' WHERE id = 's-1'`).run()
  assert.equal(listBookmarks('s-1')[0].stale, true)
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: listBookmarks('s-1')[0].version, includeLocal: false }),
    /不是 SSH 会话/
  )
  assert.throws(
    () => saveBookmark({ sessionId: 's-1', name: '新书签', remotePath: '/x' }),
    /只有 SSH 会话/
  )
})

function navigationFixture() {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({
    sessionId: 's-1', name: 'Logs', remotePath: '/logs', localPath: 'D:\\logs'
  })
  const input = { id: saved.id, version: saved.version, includeLocal: true }
  const listing = (path) => ({ path, entries: [], parent: null })
  const readers = {
    connectionId: () => 1,
    remote: async (id, path) => {
      assert.equal(id, saved.sessionId)
      return listing(path)
    },
    local: async (path) => listing(path)
  }
  return { db, saved, input, readers, listing }
}

test('paired navigation rechecks changes while either directory is still loading', async () => {
  for (const action of ['rename', 'remove', 'reconnect', 'target']) {
    const { db, saved, input, readers, listing } = navigationFixture()
    const gate = Promise.withResolvers()
    const delayLocal = action === 'rename' || action === 'reconnect'
    readers[delayLocal ? 'local' : 'remote'] = () => gate.promise
    const result = openSftpBookmark(input, readers)
    await new Promise((resolve) => setImmediate(resolve))
    if (action === 'rename') saveBookmark({ ...saved, name: 'New name' })
    if (action === 'remove') deleteBookmark(saved.id)
    if (action === 'reconnect') readers.connectionId = () => 2
    if (action === 'target') db.prepare("UPDATE sessions SET host = 'other' WHERE id = 's-1'").run()
    gate.resolve(listing(delayLocal ? saved.localPath : saved.remotePath))
    const expected = { rename: /已更新/, remove: /已移除/, reconnect: /断开/, target: /目标已变更/ }
    await assert.rejects(result, expected[action])
    db.close()
  }
})

test('paired navigation commits both matching listings and supports an explicit remote-only retry', async () => {
  const { input, readers, saved } = navigationFixture()
  const result = await openSftpBookmark(input, readers)
  assert.equal(result.remote.path, saved.remotePath)
  assert.equal(result.local.path, saved.localPath)
  readers.local = async () => { throw new Error('missing') }
  await assert.rejects(openSftpBookmark(input, readers),
    (e) => e instanceof BookmarkDirectoryError && e.side === 'local' && e.path === saved.localPath)
  const retried = await openSftpBookmark({ ...input, includeLocal: false }, readers)
  assert.equal(retried.local, null)
  assert.equal(retried.remote.path, saved.remotePath)
})

test('unexpected paths and timeouts identify the failing side without returning partial results', async () => {
  for (const side of ['local', 'remote']) {
    const { input, readers, listing, saved } = navigationFixture()
    readers[side] = async () => listing('/different')
    await assert.rejects(openSftpBookmark(input, readers),
      (e) => e.side === side && /解析到其他位置/.test(e.message))
    const gate = Promise.withResolvers()
    readers[side] = () => gate.promise
    await assert.rejects(openSftpBookmark(input, readers, 10),
      (e) => e.side === side && /超时/.test(e.message))
    gate.resolve(listing(side === 'remote' ? saved.remotePath : saved.localPath))
    assert.equal(requireOpenableBookmark(input).bookmark.version, saved.version)
  }
})

test('offline and obsolete opens reject before either directory is read', async () => {
  const { input, readers } = navigationFixture()
  let count = 0
  readers.local = readers.remote = () => { count++ }
  readers.connectionId = () => null
  await assert.rejects(openSftpBookmark(input, readers), /断开/)
  readers.connectionId = () => 2
  await assert.rejects(openSftpBookmark({ ...input, version: 2 }, readers), /已更新/)
  assert.equal(count, 0)
})

test('a version mismatch or removed bookmark rejects opening', () => {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({ sessionId: 's-1', name: '资源', remotePath: '/srv/site' })
  db.prepare('UPDATE sftp_bookmarks SET version = version + 1 WHERE id = ?').run(saved.id)
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: saved.version, includeLocal: true }),
    /书签已更新/
  )
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: '1', includeLocal: true }),
    /版本无效/
  )
  assert.throws(
    () => requireOpenableBookmark({ id: 'missing', version: 1, includeLocal: true }),
    /书签不存在/
  )
  deleteBookmark(saved.id)
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: saved.version, includeLocal: true }),
    /书签不存在/
  )
})

test('deleting a session cascades its bookmarks but leaves other sessions intact', () => {
  const db = setup()
  insertSession(db, { id: 's-1' })
  insertSession(db, { id: 's-2', name: '正式站点', host: 'prod.example' })
  saveBookmark({ sessionId: 's-1', name: '资源', remotePath: '/srv/site' })
  saveBookmark({ sessionId: 's-2', name: '资源', remotePath: '/srv/site' })
  db.prepare('DELETE FROM sessions WHERE id = ?').run('s-1')
  assert.equal(countBookmarks('s-1'), 0)
  assert.equal(countBookmarks('s-2'), 1)
  assert.equal(listBookmarks('s-1').length, 0)
})

test('deleting the first jump host rejects every downstream bookmark with zero directory reads', async () => {
  const db = setup()
  const base = {
    type: 'ssh', authType: 'password', keyPath: null, password: null, jumpSessionId: null
  }
  const a = await saveSession({ ...base, name: 'A', host: 'a.example', port: 22, username: 'ops' }, db)
  const b = await saveSession(
    { ...base, name: 'B', host: 'b.example', port: 22, username: 'ops', jumpSessionId: a.id }, db
  )
  const c = await saveSession(
    { ...base, name: 'C', host: 'c.example', port: 22, username: 'ops', jumpSessionId: b.id }, db
  )
  const d = await saveSession({ ...base, name: 'D', host: 'd.example', port: 22, username: 'ops' }, db)
  const bmB = saveBookmark({ sessionId: b.id, name: 'B', remotePath: '/srv/b', localPath: 'D:\\b' })
  const bmC = saveBookmark({ sessionId: c.id, name: 'C', remotePath: '/srv/c', localPath: 'D:\\c' })
  const bmD = saveBookmark({ sessionId: d.id, name: 'D', remotePath: '/srv/d' })

  deleteSession(a.id, db)

  assert.equal(listSessions(db).some((s) => s.id === a.id), false)
  assert.equal(listSessions(db).find((s) => s.id === b.id).jumpSessionId, null)
  assert.equal(listSessions(db).find((s) => s.id === c.id).jumpSessionId, b.id)
  assert.equal(countBookmarks(a.id), 0)

  for (const [sessionId, bookmark, remotePath] of [[b.id, bmB, '/srv/b'], [c.id, bmC, '/srv/c']]) {
    const listed = listBookmarks(sessionId)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].stale, true, sessionId)
    assert.throws(
      () => requireOpenableBookmark({ id: bookmark.id, version: listed[0].version, includeLocal: true }),
      /目标已变更/
    )
    let remoteReads = 0
    let localReads = 0
    await assert.rejects(
      openSftpBookmark(
        { id: bookmark.id, version: listed[0].version, includeLocal: true },
        {
          connectionId: () => 1,
          remote: async () => { remoteReads += 1; return { path: remotePath, entries: [], parent: null } },
          local: async () => { localReads += 1; return { path: bookmark.localPath, entries: [], parent: null } }
        }
      ),
      /目标已变更/
    )
    assert.equal(remoteReads, 0)
    assert.equal(localReads, 0)
  }

  const dListed = listBookmarks(d.id)
  assert.equal(dListed[0].stale, false)
  assert.equal(
    requireOpenableBookmark({ id: bmD.id, version: dListed[0].version, includeLocal: false }).bookmark.remotePath,
    '/srv/d'
  )
})

test('deleting a middle jump host rejects its downstream bookmarks but keeps upstream', async () => {
  const db = setup()
  const base = {
    type: 'ssh', authType: 'password', keyPath: null, password: null, jumpSessionId: null
  }
  const a = await saveSession({ ...base, name: 'A', host: 'a.example', port: 22, username: 'ops' }, db)
  const b = await saveSession(
    { ...base, name: 'B', host: 'b.example', port: 22, username: 'ops', jumpSessionId: a.id }, db
  )
  const c = await saveSession(
    { ...base, name: 'C', host: 'c.example', port: 22, username: 'ops', jumpSessionId: b.id }, db
  )
  const bmA = saveBookmark({ sessionId: a.id, name: 'A', remotePath: '/a' })
  const bmC = saveBookmark({ sessionId: c.id, name: 'C', remotePath: '/c' })

  deleteSession(b.id, db)

  const listedA = listBookmarks(a.id)
  assert.equal(listedA[0].stale, false)
  assert.equal(
    requireOpenableBookmark({ id: bmA.id, version: listedA[0].version, includeLocal: false }).bookmark.remotePath,
    '/a'
  )
  assert.equal(countBookmarks(b.id), 0)
  const listedC = listBookmarks(c.id)
  assert.equal(listedC[0].stale, true)
  assert.throws(
    () => requireOpenableBookmark({ id: bmC.id, version: listedC[0].version, includeLocal: true }),
    /目标已变更/
  )
  let reads = 0
  await assert.rejects(
    openSftpBookmark(
      { id: bmC.id, version: listedC[0].version, includeLocal: true },
      {
        connectionId: () => 1,
        remote: async () => { reads += 1; return { path: '/c', entries: [], parent: null } },
        local: async () => { reads += 1; return { path: 'D:\\c', entries: [], parent: null } }
      }
    ),
    /目标已变更/
  )
  assert.equal(reads, 0)
})

test('a failed session deletion rolls back bookmark invalidation and keeps rows intact', async () => {
  const db = setup()
  const base = {
    type: 'ssh', authType: 'password', keyPath: null, password: null, jumpSessionId: null
  }
  const a = await saveSession({ ...base, name: 'A', host: 'a.example', port: 22, username: 'ops' }, db)
  const b = await saveSession(
    { ...base, name: 'B', host: 'b.example', port: 22, username: 'ops', jumpSessionId: a.id }, db
  )
  const c = await saveSession(
    { ...base, name: 'C', host: 'c.example', port: 22, username: 'ops', jumpSessionId: b.id }, db
  )
  saveBookmark({ sessionId: a.id, name: 'A', remotePath: '/a' })
  const bmB = saveBookmark({ sessionId: b.id, name: 'B', remotePath: '/b' })
  const bmC = saveBookmark({ sessionId: c.id, name: 'C', remotePath: '/c' })
  const fingerprintOf = (sessionId) =>
    db.prepare('SELECT target_fingerprint FROM sftp_bookmarks WHERE session_id = ?').get(sessionId)
      .target_fingerprint
  const before = { a: fingerprintOf(a.id), b: fingerprintOf(b.id), c: fingerprintOf(c.id) }
  db.exec(`
    CREATE TRIGGER block_delete BEFORE DELETE ON sessions WHEN OLD.id = '${a.id}'
    BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;
  `)
  assert.throws(() => deleteSession(a.id, db), /simulated delete failure/)
  db.exec('DROP TRIGGER block_delete;')

  assert.equal(listSessions(db).length, 3)
  assert.equal(countBookmarks(a.id), 1)
  assert.equal(fingerprintOf(a.id), before.a)
  assert.equal(fingerprintOf(b.id), before.b)
  assert.equal(fingerprintOf(c.id), before.c)
  assert.equal(listBookmarks(b.id)[0].stale, false)
  assert.equal(listBookmarks(c.id)[0].stale, false)
  assert.equal(
    requireOpenableBookmark({ id: bmB.id, version: listBookmarks(b.id)[0].version, includeLocal: false }).bookmark.remotePath,
    '/b'
  )
  assert.equal(
    requireOpenableBookmark({ id: bmC.id, version: listBookmarks(c.id)[0].version, includeLocal: false }).bookmark.remotePath,
    '/c'
  )
})

test('bookmark limit keeps existing entries and rejects new saves', () => {
  const db = setup()
  insertSession(db)
  for (let i = 0; i < MAX_BOOKMARKS_PER_SESSION; i += 1) {
    saveBookmark({ sessionId: 's-1', name: `目录${i}`, remotePath: `/dir/${i}` })
  }
  assert.equal(countBookmarks('s-1'), MAX_BOOKMARKS_PER_SESSION)
  assert.throws(
    () => saveBookmark({ sessionId: 's-1', name: '超限', remotePath: '/overflow' }),
    /最多保存 100 条书签/
  )
  // Updating an existing entry still works at the limit.
  const first = listBookmarks('s-1')[0]
  const renamed = saveBookmark({
    id: first.id,
    sessionId: 's-1',
    name: `${first.name}-改名`,
    remotePath: first.remotePath
  })
  assert.equal(renamed.name, `${first.name}-改名`)
  assert.equal(countBookmarks('s-1'), MAX_BOOKMARKS_PER_SESSION)
})

test('migration v8 creates the bookmarks table and is idempotent on reopen', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    migrateDatabase(db)
    const version = db.prepare('SELECT version FROM schema_version').get().version
    assert.equal(version, 8)
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sftp_bookmarks'").get()
    )
    migrateDatabase(db)
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 8)
  } finally {
    db.close()
  }
})

test('normal bookmark saves increment the version so old open requests are rejected', () => {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({
    sessionId: 's-1',
    name: '资源',
    remotePath: '/old',
    localPath: 'D:\\work\\site'
  })
  assert.equal(saved.version, 1)
  const updated = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '资源',
    remotePath: '/logs',
    localPath: 'D:\\work\\site'
  })
  assert.equal(updated.version, 2)
  assert.equal(updated.remotePath, '/logs')
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: saved.version, includeLocal: true }),
    /书签已更新/
  )
  const opened = requireOpenableBookmark({ id: saved.id, version: updated.version, includeLocal: true })
  assert.equal(opened.bookmark.remotePath, '/logs')
  // Renaming and local pairing changes are also real updates.
  const renamed = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '日志',
    remotePath: '/logs',
    localPath: 'D:\\work\\site'
  })
  assert.equal(renamed.version, 3)
  const unpaired = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '日志',
    remotePath: '/logs',
    localPath: null
  })
  assert.equal(unpaired.version, 4)
})

test('unpairing or changing local path on a stale bookmark never rebinds the new target', () => {
  const db = setup()
  insertSession(db)
  const saved = saveBookmark({
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/site',
    localPath: 'D:\\work\\site-test'
  })
  db.prepare("UPDATE sessions SET host = 'new.example' WHERE id = 's-1'").run()
  assert.equal(listBookmarks('s-1')[0].stale, true)

  const unpaired = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/site',
    localPath: null
  })
  assert.equal(unpaired.stale, true)
  assert.equal(unpaired.localPath, null)
  assert.equal(unpaired.targetFingerprint, saved.targetFingerprint)
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: unpaired.version, includeLocal: false }),
    /目标已变更/
  )

  const localChanged = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/site',
    localPath: 'E:\\other-copy'
  })
  assert.equal(localChanged.stale, true)
  assert.equal(localChanged.localPath, 'E:\\other-copy')
  // Changing the remote path still requires an explicit rebind.
  assert.throws(
    () => saveBookmark({
      id: saved.id,
      sessionId: 's-1',
      name: '资源',
      remotePath: '/srv/other',
      localPath: 'E:\\other-copy'
    }),
    /重新绑定/
  )
  const rebound = saveBookmark({
    id: saved.id,
    sessionId: 's-1',
    name: '资源',
    remotePath: '/srv/other',
    localPath: 'E:\\other-copy',
    rebind: true
  })
  assert.equal(rebound.stale, false)
  assert.equal(rebound.targetFingerprint, bookmarkTargetFingerprint({
    type: 'ssh', host: 'new.example', port: 22, username: 'ops', jumpSessionId: null
  }))
})

test('importing a note keeps bookmarks valid but overwriting a jump target invalidates dependent paths', async () => {
  const db = setup()
  insertSession(db, { id: 'gateway', name: 'Gateway', host: 'gateway.example' })
  insertSession(db, { jump_session_id: 'gateway' })
  const saved = saveBookmark({ sessionId: 's-1', name: 'Private', remotePath: '/old' })
  const overwrite = async (host) => {
    const source = {
      exportKey: 'hop', type: 'ssh', host, name: 'Gateway', port: 22, username: 'ops',
      authType: 'password', note: 'Updated'
    }
    const { candidates } = parseSessionImportJson(JSON.stringify({ schemaVersion: 1, sessions: [source] }), {
      existingSessions: listSessions(db)
    })
    const result = await commitSessionImport(
      { candidates, selectedKeys: ['hop'], conflictMode: 'overwrite' },
      {
        listSessions: () => listSessions(db),
        saveSession: (input) => saveSession(validateSessionInput(input, db), db),
        savePortForward: () => assert.fail('no forwarding rules in this import')
      }
    )
    assert.equal(result.updated, 1, result.warnings.join('\n'))
  }
  await overwrite('gateway.example')
  assert.equal(listBookmarks('s-1')[0].stale, false)
  await overwrite('other.example')
  assert.equal(listBookmarks('s-1')[0].stale, true)
  await overwrite('gateway.example')
  assert.throws(() => requireOpenableBookmark({ id: saved.id, version: saved.version }), /目标已变更/)
})

test('jump target, protocol round-trip and saveSession overwrite keep old bookmarks stale', async () => {
  const db = setup()
  const mk = {
    name: 'bastion',
    type: 'ssh',
    host: 'bastion.example',
    port: 22,
    username: 'admin',
    authType: 'password',
    keyPath: null,
    password: null,
    jumpSessionId: null
  }
  const jump = await saveSession(mk, db)
  const target = await saveSession(
    { ...mk, name: 'app', host: 'app.example', username: 'ops', jumpSessionId: jump.id },
    db
  )
  const saved = saveBookmark({
    sessionId: target.id,
    name: '资源',
    remotePath: '/srv/site'
  })
  assert.equal(saved.stale, false)

  // Changing the same-ID jump host's target invalidates dependent bookmarks.
  await saveSession({ ...mk, id: jump.id, host: 'bastion2.example' }, db)
  assert.equal(listBookmarks(target.id)[0].stale, true)
  assert.throws(
    () => requireOpenableBookmark({ id: saved.id, version: saved.version, includeLocal: false }),
    /目标已变更/
  )
  // Restoring the old jump target does not reactivate old path bindings.
  await saveSession({ ...mk, id: jump.id, host: 'bastion.example' }, db)
  assert.equal(listBookmarks(target.id)[0].stale, true)

  // SSH -> RDP -> SSH round trip on the bound session keeps the record stale.
  await saveSession(
    { ...mk, id: target.id, name: 'app', host: 'app.example', username: 'ops', jumpSessionId: jump.id },
    db
  )
  const rebound = saveBookmark({
    id: saved.id,
    sessionId: target.id,
    name: '资源',
    remotePath: '/srv/site',
    rebind: true
  })
  assert.equal(rebound.stale, false)
  await saveSession(
    {
      ...mk,
      id: target.id,
      name: 'app',
      type: 'rdp',
      port: 3389,
      host: 'app.example',
      username: 'ops',
      jumpSessionId: null
    },
    db
  )
  assert.equal(listBookmarks(target.id)[0].stale, true)
  await saveSession(
    { ...mk, id: target.id, name: 'app', host: 'app.example', username: 'ops', jumpSessionId: jump.id },
    db
  )
  const afterRoundTrip = listBookmarks(target.id)[0]
  assert.equal(afterRoundTrip.stale, true)
  assert.throws(
    () => requireOpenableBookmark({
      id: saved.id,
      version: afterRoundTrip.version,
      includeLocal: false
    }),
    /目标已变更/
  )
  // Overwrite via saveSession changing jump binding also stays stale until rebind.
  const rebound2 = saveBookmark({
    id: saved.id,
    sessionId: target.id,
    name: '资源',
    remotePath: '/srv/site',
    rebind: true
  })
  assert.equal(rebound2.stale, false)
  await saveSession(
    { ...mk, id: target.id, name: 'app', host: 'app.example', username: 'ops', jumpSessionId: null },
    db
  )
  assert.equal(listBookmarks(target.id)[0].stale, true)
})

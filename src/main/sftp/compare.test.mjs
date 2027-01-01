import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bookmarkTargetFingerprint } from '../../shared/sftpTargets.ts'
import { SftpCompareManager } from './compareManager.ts'
import { SftpCompareFatalError, DEFAULT_COMPARE_LIMITS } from './compareEngine.ts'
import { checkLocalRoot, revalidateLocalDirectory } from './compareLocal.ts'
import {
  createCompareFixture,
  compareDir,
  compareFile,
  compareSymlink
} from './compareFixture.mjs'

function tempRoot(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-compare-'))
  const root = path.join(base, 'root')
  fs.mkdirSync(root, { recursive: true })
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true })
    } catch {
      // Windows may briefly keep handles; temp cleanup is best effort.
    }
  })
  return root
}

function writeNode(dir, spec) {
  const target = path.join(dir, spec.name)
  if (spec.kind === 'directory') {
    fs.mkdirSync(target, { recursive: true })
    for (const child of spec.children ?? []) writeNode(target, child)
    if (typeof spec.mtime === 'number') fs.utimesSync(target, spec.mtime, spec.mtime)
    return
  }
  if (spec.kind === 'symlink') {
    const linkTarget = spec.target === '.' ? dir : spec.target
    fs.symlinkSync(linkTarget, target, spec.linkType ?? 'junction')
    return
  }
  fs.writeFileSync(target, Buffer.alloc(spec.size ?? 0))
  if (typeof spec.mtime === 'number') fs.utimesSync(target, spec.mtime, spec.mtime)
}

function buildLocalTree(root, specs) {
  for (const spec of specs) writeNode(root, spec)
}

function waitFor(predicate, label, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`))
      setTimeout(tick, 5)
    }
    tick()
  })
}

async function setup(t, options = {}) {
  const root = options.root ?? tempRoot(t)
  if (options.local) buildLocalTree(root, options.local)
  const fx = await createCompareFixture(t, { entries: options.remoteEntries })
  const lease = await fx.pool.acquireLease(fx.sessionId)
  await fx.markBrowsed(fx.sessionId, options.remoteRoot ?? '/root')
  const info = {
    id: fx.sessionId,
    name: fx.record.name,
    host: fx.record.host,
    port: fx.record.port,
    username: fx.record.username,
    type: 'ssh',
    targetFingerprint: bookmarkTargetFingerprint(fx.record)
  }
  const manager = new SftpCompareManager({
    pool: fx.pool,
    connection: fx.connection,
    getSessionInfo: (id) => (id === fx.sessionId ? info : null),
    limits: options.limits
  })
  t.after(() => {
    manager.dispose()
    lease.release()
  })
  const input = (overrides = {}) => ({
    requestId: 'req-1',
    sessionId: fx.sessionId,
    localRoot: root,
    remoteRoot: '/root',
    recursive: false,
    targetFingerprint: info.targetFingerprint,
    ...overrides
  })
  return { root, fx, lease, manager, info, input }
}

function rowBy(rows, relPath) {
  const row = rows.find((r) => r.relativePath === relPath)
  assert.ok(row, `missing row ${relPath}: ${rows.map((r) => r.relativePath).join(', ')}`)
  return row
}

async function rejectsFatal(promise) {
  try {
    await promise
  } catch (err) {
    assert.ok(err instanceof SftpCompareFatalError, `expected fatal error, got ${err}`)
    return err
  }
  assert.fail('expected rejection')
}

test('compare succeeds on connected loopback SFTP without content reads or extra connections', async (t) => {
  const { fx, manager, input, lease } = await setup(t, {
    local: [
      { name: 'same.txt', kind: 'file', size: 0, mtime: 0 },
      { name: 'changed.txt', kind: 'file', size: 10, mtime: 1000 },
      { name: 'only-local.txt', kind: 'file', size: 3, mtime: 1000 },
      { name: 'sub', kind: 'directory', mtime: 50 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'same.txt', node: compareFile(0, 0) },
          { name: 'changed.txt', node: compareFile(11, 1000) },
          { name: 'only-remote.txt', node: compareFile(4, 1000) },
          { name: 'sub', node: compareDir([{ name: 'child.txt', node: compareFile(1, 1) }]) }
        ])
      }
    ]
  })
  const result = await manager.start(input(), 1)
  assert.equal(result.requestId, 'req-1')
  assert.equal(result.completed, true)
  assert.equal(result.partial, false)
  assert.deepEqual(result.scope, {
    sessionId: fx.sessionId,
    sessionName: fx.record.name,
    localRoot: input().localRoot,
    remoteRoot: '/root',
    userHostPort: `tester@127.0.0.1:${fx.record.port}`,
    recursive: false,
    targetFingerprint: input().targetFingerprint
  })
  assert.equal(result.rows.length, 5)
  assert.equal(rowBy(result.rows, 'same.txt').result, 'attributes-same')
  assert.deepEqual(rowBy(result.rows, 'same.txt').reasonCodes, ['content-not-checked'])
  assert.equal(rowBy(result.rows, 'changed.txt').result, 'attributes-different')
  assert.equal(rowBy(result.rows, 'only-local.txt').result, 'only-local')
  assert.equal(rowBy(result.rows, 'only-remote.txt').result, 'only-remote')
  assert.equal(rowBy(result.rows, 'sub').result, 'common-directory')
  assert.deepEqual(rowBy(result.rows, 'sub').reasonCodes, ['not-recursive'])
  assert.deepEqual(result.summary, {
    total: 5,
    differences: 3,
    uncompared: 0,
    same: 1,
    directories: 1
  })
  // No file contents, no link-following stat, no extra connections.
  assert.equal(fx.stats.open.length, 0)
  assert.equal(fx.stats.read.length, 0)
  assert.equal(fx.stats.stat.length, 0)
  assert.equal(fx.connections(), 1)
  assert.equal(fx.sftpChannels(), 1)
  assert.equal(fx.stats.handlesActive, 0)
  // The comparison released its borrowed SSH reference.
  assert.equal(fx.pool.status(fx.sessionId), 'connected')
  lease.release()
  assert.equal(fx.pool.activeCount(), 0)
})

test('recursive compare descends only common readable directories and never follows links', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      {
        name: 'public',
        kind: 'directory',
        children: [
          { name: 'index.html', kind: 'file', size: 100, mtime: 10 },
          { name: 'only-local', kind: 'file', size: 5, mtime: 10 }
        ]
      },
      { name: 'only-local-dir', kind: 'directory', children: [{ name: 'x', kind: 'file', size: 1, mtime: 1 }] },
      { name: 'loop', kind: 'symlink', target: '.', linkType: 'junction' }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          {
            name: 'public',
            node: compareDir([
              { name: 'index.html', node: compareFile(101, 10) },
              { name: 'only-remote', node: compareFile(7, 10) }
            ])
          },
          { name: 'only-remote-dir', node: compareDir([{ name: 'y', node: compareFile(2, 2) }]) },
          { name: 'loop', node: compareSymlink() }
        ])
      }
    ]
  })
  const result = await manager.start(input({ recursive: true }), 1)
  assert.equal(result.partial, false)
  assert.equal(result.completed, true)
  const rows = result.rows
  assert.equal(rowBy(rows, 'public').result, 'common-directory')
  assert.deepEqual(rowBy(rows, 'public').reasonCodes, [])
  assert.equal(rowBy(rows, 'public/index.html').result, 'attributes-different')
  assert.equal(rowBy(rows, 'public/only-local').result, 'only-local')
  assert.equal(rowBy(rows, 'public/only-remote').result, 'only-remote')
  assert.equal(rowBy(rows, 'only-local-dir').result, 'only-local')
  assert.equal(rowBy(rows, 'only-remote-dir').result, 'only-remote')
  assert.equal(rowBy(rows, 'loop').result, 'uncompared')
  assert.deepEqual(rowBy(rows, 'loop').reasonCodes, ['skipped-symlink'])
  // Single-side directories are not descended: their children never became rows.
  assert.ok(!rows.some((r) => r.relativePath.startsWith('only-local-dir/') || r.relativePath.startsWith('only-remote-dir/')))
  // Symlinks are never entered or followed.
  assert.ok(!fx.stats.opendir.includes('/root/loop'))
  assert.ok(!fx.stats.readdir.some((entry) => entry.startsWith('/root/loop')))
  assert.equal(fx.stats.stat.length, 0)
  assert.equal(fx.stats.open.length, 0)
  assert.equal(fx.stats.read.length, 0)
  assert.equal(fx.stats.handlesActive, 0)
})

test('precondition failures: no connection, unbrowsed root, target mismatch, root symlink, missing root', async (t) => {
  // Fresh fixture without connecting must not be connected by compare.
  const fresh = await createCompareFixture(t)
  const freshManager = new SftpCompareManager({
    pool: fresh.pool,
    connection: fresh.connection,
    getSessionInfo: () => ({
      id: fresh.sessionId,
      name: fresh.record.name,
      host: fresh.record.host,
      port: fresh.record.port,
      username: fresh.record.username,
      type: 'ssh',
      targetFingerprint: bookmarkTargetFingerprint(fresh.record)
    })
  })
  t.after(() => freshManager.dispose())
  const root = tempRoot(t)
  const freshErr = await rejectsFatal(
    freshManager.start(
      {
        requestId: 'fresh-1',
        sessionId: fresh.sessionId,
        localRoot: root,
        remoteRoot: '/root',
        recursive: false,
        targetFingerprint: bookmarkTargetFingerprint(fresh.record)
      },
      1
    )
  )
  assert.equal(freshErr.code, 'target-invalid')
  assert.equal(fresh.connections(), 0)
  assert.equal(fresh.sftpChannels(), 0)

  const { fx, manager, input } = await setup(t, {
    local: [],
    remoteEntries: [{ name: 'root', node: compareSymlink() }]
  })
  // target fingerprint mismatch
  const mismatch = await rejectsFatal(manager.start(input({ requestId: 'm1', targetFingerprint: 'other' }), 1))
  assert.equal(mismatch.code, 'target-invalid')
  // root path replaced by symlink after browsing
  fx.tree.entries = [{ name: 'root', node: compareSymlink() }]
  const symlinkRoot = await rejectsFatal(manager.start(input({ requestId: 'm2' }), 1))
  assert.equal(symlinkRoot.code, 'target-invalid')
  assert.equal(symlinkRoot.side, 'remote')
  assert.ok(!fx.stats.opendir.includes('/root'))

  // unbrowsed root
  fx.tree.entries = [
    { name: 'root', node: compareDir([]) },
    { name: 'other', node: compareDir([]) }
  ]
  const notBrowsed = await rejectsFatal(manager.start(input({ requestId: 'm3', remoteRoot: '/other' }), 1))
  assert.equal(notBrowsed.code, 'target-invalid')
})

test('local root symlink/junction and missing root are rejected without remote reads', async (t) => {
  const realRoot = tempRoot(t)
  buildLocalTree(realRoot, [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }])
  const junction = path.join(path.dirname(realRoot), 'junction-root')
  fs.symlinkSync(realRoot, junction, 'junction')
  const { fx, manager, input } = await setup(t, {
    local: [],
    remoteEntries: [{ name: 'root', node: compareDir([{ name: 'a.txt', node: compareFile(1, 1) }]) }]
  })
  const junctionErr = await rejectsFatal(manager.start(input({ requestId: 'j1', localRoot: junction }), 1))
  assert.equal(junctionErr.code, 'target-invalid')
  assert.equal(junctionErr.side, 'local')
  assert.equal(fx.stats.opendir.length, 0)

  const missingErr = await rejectsFatal(
    manager.start(input({ requestId: 'j2', localRoot: path.join(realRoot, 'missing') }), 1)
  )
  assert.equal(missingErr.code, 'root-unreadable')
  assert.equal(missingErr.side, 'local')
  assert.equal(fx.stats.opendir.length, 0)
})

test('unreadable remote root reports side/path and delivers no result; root truncation is fatal', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }],
    remoteEntries: [{ name: 'root', node: compareDir([{ name: 'a.txt', node: compareFile(1, 1) }]) }]
  })
  fx.fail.opendir.set('/root', 3)
  const err = await rejectsFatal(manager.start(input({ requestId: 'r1' }), 1))
  assert.equal(err.code, 'root-unreadable')
  assert.equal(err.side, 'remote')
  assert.equal(err.path, '/root')
  assert.equal(fx.stats.handlesActive, 0)
  fx.fail.opendir.clear()

  // Root listing truncated mid-batch must not deliver partial results.
  fx.tree.entries = [
    {
      name: 'root',
      node: compareDir([], {
        batches: [
          [{ filename: 'one.txt', attrs: { mode: 0o100644, size: 1, mtime: 1 } }],
          [{ filename: 'two.txt', attrs: { mode: 0o100644, size: 1, mtime: 1 } }]
        ]
      })
    }
  ]
  fx.fail.readdir.set('/root#1', 4)
  const truncated = await rejectsFatal(manager.start(input({ requestId: 'r2' }), 1))
  assert.equal(truncated.code, 'root-unreadable')
  assert.equal(truncated.side, 'remote')
  assert.ok(fx.stats.close.length >= 1)
  assert.equal(fx.stats.handlesActive, 0)
})

test('unreadable or truncated subdirectory becomes one uncompared row and blocks false missing entries', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      {
        name: 'locked',
        kind: 'directory',
        children: [
          { name: 'local-child.txt', kind: 'file', size: 1, mtime: 1 },
          { name: 'nested', kind: 'directory', children: [{ name: 'deep.txt', kind: 'file', size: 1, mtime: 1 }] }
        ]
      },
      { name: 'ok.txt', kind: 'file', size: 2, mtime: 2 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'locked', node: compareDir([]) },
          { name: 'ok.txt', node: compareFile(2, 2) }
        ])
      }
    ]
  })
  fx.fail.opendir.set('/root/locked', 3)
  const result = await manager.start(input({ requestId: 's1', recursive: true }), 1)
  assert.equal(result.completed, false)
  assert.equal(result.partial, true)
  assert.ok(result.partialReasons.includes('directory-unreadable'))
  const locked = rowBy(result.rows, 'locked')
  assert.equal(locked.result, 'uncompared')
  assert.ok(locked.reasonCodes.includes('directory-unreadable'))
  assert.ok(locked.remote.reasonCodes.includes('unreadable'))
  assert.ok(!result.rows.some((r) => r.relativePath.includes('local-child.txt')))
  assert.ok(!result.rows.some((r) => r.relativePath.includes('nested')))
  assert.equal(rowBy(result.rows, 'ok.txt').result, 'attributes-same')
  assert.equal(fx.stats.handlesActive, 0)

  // Truncated READDIR batch in a subdirectory also discards that directory's names.
  fx.fail.opendir.clear()
  fx.tree.entries = [
    {
      name: 'root',
      node: compareDir([
        {
          name: 'locked',
          node: compareDir([], {
            batches: [
              [{ filename: 'one.txt', attrs: { mode: 0o100644, size: 1, mtime: 1 } }],
              [{ filename: 'two.txt', attrs: { mode: 0o100644, size: 1, mtime: 1 } }]
            ]
          })
        }
      ])
    }
  ]
  fx.fail.readdir.set('/root/locked#1', 4)
  const truncated = await manager.start(input({ requestId: 's2', recursive: true }), 1)
  assert.equal(truncated.partial, true)
  const row = rowBy(truncated.rows, 'locked')
  assert.equal(row.result, 'uncompared')
  assert.ok(row.reasonCodes.includes('directory-unreadable'))
  assert.ok(!truncated.rows.some((r) => r.relativePath.includes('one.txt')))
  assert.equal(fx.stats.handlesActive, 0)
})

test('directory replaced by a symlink between listing and descent stops only that branch', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      { name: 'swap', kind: 'directory', children: [{ name: 'secret.txt', kind: 'file', size: 1, mtime: 1 }] },
      { name: 'fine', kind: 'directory', children: [{ name: 'ok.txt', kind: 'file', size: 1, mtime: 1 }] }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'swap', node: compareDir([]) },
          { name: 'fine', node: compareDir([{ name: 'ok.txt', node: compareFile(1, 1) }]) }
        ])
      }
    ]
  })
  fx.hooks.onReaddir = (dirPath, batchIndex, tree) => {
    if (dirPath === '/root' && batchIndex === 0) {
      const rootNode = tree.entries.find((e) => e.name === 'root').node
      const index = rootNode.entries.findIndex((e) => e.name === 'swap')
      rootNode.entries[index] = { name: 'swap', node: compareSymlink() }
    }
  }
  const result = await manager.start(input({ requestId: 'd1', recursive: true }), 1)
  const swap = rowBy(result.rows, 'swap')
  assert.equal(swap.result, 'uncompared')
  assert.ok(swap.reasonCodes.includes('directory-changed'))
  assert.ok(swap.remote.reasonCodes.includes('directory-changed'))
  assert.ok(!fx.stats.opendir.includes('/root/swap'))
  assert.equal(rowBy(result.rows, 'fine').result, 'common-directory')
  assert.equal(rowBy(result.rows, 'fine/ok.txt').result, 'attributes-same')
  assert.equal(result.partial, true)
  assert.ok(result.partialReasons.includes('directory-changed'))
})

test('local directory replaced by a junction before descent is marked uncompared without reading target', async (t) => {
  const root = tempRoot(t)
  const outside = path.join(path.dirname(root), 'outside')
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'synthetic')
  const sub = path.join(root, 'sub')
  const moved = path.join(path.dirname(root), 'sub-moved')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(sub, 'local.txt'), 'synthetic')
  const fx = await createCompareFixture(t, {
    entries: [
      {
        name: 'root',
        node: compareDir([
          {
            name: 'sub',
            node: compareDir([{ name: 'remote.txt', node: compareFile(1, 1) }])
          }
        ])
      }
    ]
  })
  const lease = await fx.pool.acquireLease(fx.sessionId)
  await fx.markBrowsed(fx.sessionId, '/root')
  const info = {
    id: fx.sessionId,
    name: fx.record.name,
    host: fx.record.host,
    port: fx.record.port,
    username: fx.record.username,
    type: 'ssh',
    targetFingerprint: bookmarkTargetFingerprint(fx.record)
  }
  const swapped = { done: false }
  const manager = new SftpCompareManager({
    pool: fx.pool,
    connection: fx.connection,
    getSessionInfo: (id) => (id === fx.sessionId ? info : null),
    adapters: {
      revalidateLocalDirectory: async (fullPath, identity, opts) => {
        if (!swapped.done && fullPath === sub) {
          swapped.done = true
          fs.renameSync(sub, moved)
          fs.symlinkSync(outside, sub, 'junction')
        }
        return revalidateLocalDirectory(fullPath, identity, opts)
      }
    }
  })
  t.after(() => {
    manager.dispose()
    lease.release()
  })
  const result = await manager.start(
    {
      requestId: 'local-swap',
      sessionId: fx.sessionId,
      localRoot: root,
      remoteRoot: '/root',
      recursive: true,
      targetFingerprint: info.targetFingerprint
    },
    1
  )
  const subRow = rowBy(result.rows, 'sub')
  assert.equal(subRow.result, 'uncompared')
  assert.ok(subRow.reasonCodes.includes('directory-changed'))
  assert.ok(subRow.local.reasonCodes.includes('directory-changed'))
  assert.ok(!result.rows.some((r) => r.relativePath.startsWith('sub/')))
  assert.equal(result.partial, true)
})

test('remote attribute supplement uses lstat only when needed and keeps missing values unknown', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      { name: 'filled.txt', kind: 'file', size: 5, mtime: 100 },
      { name: 'still-missing.txt', kind: 'file', size: 5, mtime: 100 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          {
            name: 'filled.txt',
            node: compareFile(5, 100, { readdirStrip: ['size', 'mtime'] })
          },
          {
            name: 'still-missing.txt',
            node: compareFile(5, 100, {
              readdirStrip: ['size', 'mtime'],
              lstatStrip: ['size', 'mtime']
            })
          }
        ])
      }
    ]
  })
  const result = await manager.start(input({ requestId: 'attr-1' }), 1)
  assert.ok(fx.stats.lstat.includes('/root/filled.txt'))
  assert.ok(fx.stats.lstat.includes('/root/still-missing.txt'))
  assert.equal(fx.stats.stat.length, 0)
  assert.equal(rowBy(result.rows, 'filled.txt').result, 'attributes-same')
  const missing = rowBy(result.rows, 'still-missing.txt')
  assert.equal(missing.result, 'uncompared')
  assert.ok(missing.reasonCodes.includes('unknown-attributes'))
  assert.equal(missing.remote.entries[0].size, null)
  assert.equal(missing.remote.entries[0].mtimeSec, null)
  assert.equal(missing.local.entries[0].size, 5)
})

test('invalid remote names, duplicates, reserved names and incomplete index never produce false missing rows', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      { name: 'only-local.txt', kind: 'file', size: 1, mtime: 1 },
      { name: '中文.txt', kind: 'file', size: 2, mtime: 2 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'bad\uFFFD', node: compareFile(1, 1) },
          { name: 'Dup', node: compareFile(1, 1) },
          { name: 'Dup', node: compareFile(2, 2) },
          { name: 'CON', node: compareFile(1, 1) },
          { name: 'trail.', node: compareFile(1, 1) },
          { name: '中文.txt', node: compareFile(2, 2) }
        ])
      }
    ]
  })
  const result = await manager.start(input({ requestId: 'inv-1' }), 1)
  const onlyLocal = rowBy(result.rows, 'only-local.txt')
  // The undecodable name blocks missing-side inference for the whole directory.
  assert.equal(onlyLocal.result, 'uncompared')
  assert.ok(onlyLocal.reasonCodes.includes('index-incomplete'))
  const bad = result.rows.find((r) => r.local.entries.length === 0 && r.remote.entries[0]?.name === 'bad\uFFFD')
  assert.ok(bad)
  assert.equal(bad.result, 'uncompared')
  assert.ok(bad.reasonCodes.includes('invalid-encoding'))
  const dup = rowBy(result.rows, 'Dup')
  assert.equal(dup.result, 'uncompared')
  assert.ok(dup.reasonCodes.includes('duplicate-name'))
  const reserved = rowBy(result.rows, 'CON')
  assert.equal(reserved.result, 'uncompared')
  assert.ok(reserved.reasonCodes.includes('windows-reserved-name'))
  assert.equal(rowBy(result.rows, 'trail.').result, 'uncompared')
  assert.equal(rowBy(result.rows, '中文.txt').result, 'attributes-same')
})

test('depth, raw-entry and result-size limits stop as partial or fatal without faking completeness', async (t) => {
  // Depth limit: maxDepth 3 opens root, /a and /a/b, and marks /a/b/c limit-depth.
  const depthSetup = await setup(t, {
    local: [
      {
        name: 'a',
        kind: 'directory',
        children: [
          {
            name: 'b',
            kind: 'directory',
            children: [
              {
                name: 'c',
                kind: 'directory',
                children: [{ name: 'deep.txt', kind: 'file', size: 1, mtime: 1 }]
              }
            ]
          }
        ]
      }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          {
            name: 'a',
            node: compareDir([
              {
                name: 'b',
                node: compareDir([
                  { name: 'c', node: compareDir([{ name: 'deep.txt', node: compareFile(1, 1) }]) }
                ])
              }
            ])
          }
        ])
      }
    ],
    limits: { maxDepth: 3 }
  })
  const depthResult = await depthSetup.manager.start(depthSetup.input({ requestId: 'lim-depth', recursive: true }), 1)
  assert.equal(depthResult.partial, true)
  assert.ok(depthResult.partialReasons.includes('limit-depth'))
  const cRow = rowBy(depthResult.rows, 'a/b/c')
  assert.equal(cRow.result, 'uncompared')
  assert.ok(cRow.reasonCodes.includes('limit-depth'))
  assert.ok(!depthResult.rows.some((r) => r.relativePath === 'a/b/c/deep.txt'))
  assert.ok(!depthSetup.fx.stats.opendir.includes('/root/a/b/c'))

  // Root raw-entry limit: root cannot be fully listed -> no result delivered.
  const rootLimit = await setup(t, {
    local: [
      { name: 'a', kind: 'file', size: 1, mtime: 1 },
      { name: 'b', kind: 'file', size: 1, mtime: 1 },
      { name: 'c', kind: 'file', size: 1, mtime: 1 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'a', node: compareFile(1, 1) },
          { name: 'b', node: compareFile(1, 1) }
        ])
      }
    ],
    limits: { maxRawEntries: 4 }
  })
  const rootLimitErr = await rejectsFatal(rootLimit.manager.start(rootLimit.input({ requestId: 'lim-root' }), 1))
  assert.equal(rootLimitErr.code, 'root-limit')
  assert.equal(rootLimit.fx.stats.handlesActive, 0)

  // Subdirectory raw-entry limit: root fits, subdir exceeds budget -> partial row.
  const subLimit = await setup(t, {
    local: [
      { name: 'keep.txt', kind: 'file', size: 1, mtime: 1 },
      {
        name: 'big',
        kind: 'directory',
        children: [
          { name: 'x.txt', kind: 'file', size: 1, mtime: 1 },
          { name: 'y.txt', kind: 'file', size: 1, mtime: 1 },
          { name: 'z.txt', kind: 'file', size: 1, mtime: 1 }
        ]
      }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'keep.txt', node: compareFile(1, 1) },
          {
            name: 'big',
            node: compareDir([
              { name: 'x.txt', node: compareFile(1, 1) },
              { name: 'y.txt', node: compareFile(1, 1) },
              { name: 'z.txt', node: compareFile(1, 1) }
            ])
          }
        ])
      }
    ],
    limits: { maxRawEntries: 8 }
  })
  const subResult = await subLimit.manager.start(subLimit.input({ requestId: 'lim-sub', recursive: true }), 1)
  assert.equal(subResult.partial, true)
  assert.ok(subResult.partialReasons.includes('limit-entries'))
  assert.equal(rowBy(subResult.rows, 'keep.txt').result, 'attributes-same')
  const bigRow = rowBy(subResult.rows, 'big')
  assert.equal(bigRow.result, 'uncompared')
  assert.ok(bigRow.reasonCodes.includes('limit-entries'))
  assert.ok(!subResult.rows.some((r) => r.relativePath.startsWith('big/')))
  assert.equal(subLimit.fx.stats.handlesActive, 0)

  // Result size limit: root row fits, a nested directory's rows exceed budget.
  const sizeLimit = await setup(t, {
    local: [
      { name: 'top.txt', kind: 'file', size: 1, mtime: 1 },
      {
        name: 'nested',
        kind: 'directory',
        children: Array.from({ length: 30 }, (_, i) => ({
          name: `file-${String(i).padStart(2, '0')}.txt`,
          kind: 'file',
          size: 1,
          mtime: 1
        }))
      }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'top.txt', node: compareFile(1, 1) },
          {
            name: 'nested',
            node: compareDir(
              Array.from({ length: 30 }, (_, i) => ({
                name: `file-${String(i).padStart(2, '0')}.txt`,
                node: compareFile(1, 1)
              }))
            )
          }
        ])
      }
    ],
    limits: { maxResultBytes: 2500 }
  })
  const sizeResult = await sizeLimit.manager.start(sizeLimit.input({ requestId: 'lim-bytes', recursive: true }), 1)
  assert.equal(sizeResult.partial, true)
  assert.ok(sizeResult.partialReasons.includes('limit-bytes'))
  const nestedRow = rowBy(sizeResult.rows, 'nested')
  assert.equal(nestedRow.result, 'uncompared')
  assert.ok(nestedRow.reasonCodes.includes('limit-bytes'))
  assert.ok(!sizeResult.rows.some((r) => r.relativePath.startsWith('nested/')))
  assert.equal(rowBy(sizeResult.rows, 'top.txt').result, 'attributes-same')
})

test('stalled remote request times out, closes its handle, marks the branch and allows a later compare', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [
      { name: 'a.txt', kind: 'file', size: 1, mtime: 1 },
      { name: 'stall', kind: 'directory', children: [{ name: 'x.txt', kind: 'file', size: 1, mtime: 1 }] },
      { name: 'z.txt', kind: 'file', size: 2, mtime: 2 }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'a.txt', node: compareFile(1, 1) },
          { name: 'stall', node: compareDir([{ name: 'x.txt', node: compareFile(1, 1) }]) },
          { name: 'z.txt', node: compareFile(2, 2) }
        ])
      }
    ],
    limits: { requestTimeoutMs: 60, totalTimeoutMs: 5000 }
  })
  const stalled = Promise.withResolvers()
  fx.gates.readdir.set('/root/stall#0', stalled.promise)
  const result = await manager.start(input({ requestId: 'timeout-1', recursive: true }), 1)
  assert.equal(result.partial, true)
  assert.ok(result.partialReasons.includes('timeout'))
  const stallRow = rowBy(result.rows, 'stall')
  assert.equal(stallRow.result, 'uncompared')
  assert.ok(stallRow.reasonCodes.includes('timeout'))
  assert.ok(!result.rows.some((r) => r.relativePath.startsWith('stall/')))
  assert.equal(rowBy(result.rows, 'a.txt').result, 'attributes-same')
  await waitFor(() => fx.stats.close.length > 0 && fx.stats.handlesActive === 0, 'stalled handle close')
  // Release the stalled server reply after timeout; no late result leaks.
  stalled.resolve()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(manager.activeCount(), 0)

  fx.gates.readdir.clear()
  const next = await manager.start(input({ requestId: 'timeout-2', recursive: true }), 1)
  assert.equal(next.partial, false)
  assert.equal(rowBy(next.rows, 'stall/x.txt').result, 'attributes-same')
  assert.equal(fx.stats.handlesActive, 0)
})

test('cancel is idempotent, owner-scoped and late server replies cannot change later results', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'a.txt', node: compareFile(1, 1) },
          { name: 'later.txt', node: compareFile(2, 2) }
        ])
      }
    ]
  })
  const gate = Promise.withResolvers()
  fx.gates.readdir.set('/root#0', gate.promise)
  const pending = manager.start(input({ requestId: 'cancel-1' }), 7)
  await waitFor(() => fx.stats.readdir.some((entry) => entry.startsWith('/root#')), 'readdir start')
  assert.equal(manager.cancel({ requestId: 'cancel-1' }, 8), false)
  assert.equal(manager.cancel({ requestId: 'other' }, 7), false)
  assert.equal(manager.cancel({ requestId: 'cancel-1' }, 7), true)
  assert.equal(manager.cancel({ requestId: 'cancel-1' }, 7), false)
  const err = await rejectsFatal(pending)
  assert.equal(err.code, 'cancelled')
  assert.equal(manager.activeCount(), 0)
  await waitFor(() => fx.stats.handlesActive === 0, 'handle close after cancel')
  // Duplicate request ID is rejected even for a new attempt.
  const dup = await rejectsFatal(manager.start(input({ requestId: 'cancel-1' }), 7))
  assert.equal(dup.code, 'duplicate-request')

  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 30))
  fx.gates.readdir.clear()
  const result = await manager.start(input({ requestId: 'cancel-2' }), 7)
  assert.equal(result.rows.length, 2)
  assert.equal(result.partial, false)
  assert.equal(manager.cancel({ requestId: 'cancel-2' }, 7), false)
})

test('one active compare per window; reload invalidation drops work and clears request ids', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }],
    remoteEntries: [{ name: 'root', node: compareDir([{ name: 'a.txt', node: compareFile(1, 1) }]) }]
  })
  const gate = Promise.withResolvers()
  fx.gates.readdir.set('/root#0', gate.promise)
  const first = manager.start(input({ requestId: 'owner-1' }), 3)
  await waitFor(() => fx.stats.readdir.length > 0, 'first readdir')
  const busy = await rejectsFatal(manager.start(input({ requestId: 'owner-2' }), 3))
  assert.equal(busy.code, 'already-running')
  const dupOther = await rejectsFatal(manager.start(input({ requestId: 'owner-1' }), 4))
  assert.equal(dupOther.code, 'duplicate-request')

  manager.invalidateSender(3)
  const invalidated = await rejectsFatal(first)
  assert.equal(invalidated.code, 'target-invalid')
  assert.equal(manager.activeCount(), 0)
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 30))
  fx.gates.readdir.clear()
  const second = await manager.start(input({ requestId: 'owner-1' }), 3)
  assert.equal(second.partial, false)
  assert.equal(second.rows.length, 1)
})

test('disconnect during compare cancels it; same-ID reconnect cannot accept stale state', async (t) => {
  const { fx, manager, input, info } = await setup(t, {
    local: [
      { name: 'a.txt', kind: 'file', size: 1, mtime: 1 },
      { name: 'b', kind: 'directory', children: [{ name: 'x.txt', kind: 'file', size: 1, mtime: 1 }] }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'a.txt', node: compareFile(1, 1) },
          { name: 'b', node: compareDir([{ name: 'x.txt', node: compareFile(1, 1) }]) }
        ])
      }
    ]
  })
  const gate = Promise.withResolvers()
  fx.gates.readdir.set('/root/b#0', gate.promise)
  const pending = manager.start(input({ requestId: 'reconn-1', recursive: true }), 5)
  await waitFor(() => fx.stats.readdir.some((entry) => entry.startsWith('/root/b#')), 'subdir readdir')
  fx.pool.disconnect(fx.sessionId)
  const err = await rejectsFatal(pending)
  assert.equal(err.code, 'target-invalid')
  assert.equal(manager.activeCount(), 0)
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 30))
  fx.gates.readdir.clear()

  // New connection with the same session ID requires fresh browsing.
  const lease2 = await fx.pool.acquireLease(fx.sessionId)
  t.after(() => lease2.release())
  const unbrowsed = await rejectsFatal(manager.start(input({ requestId: 'reconn-2', recursive: true }), 5))
  assert.equal(unbrowsed.code, 'target-invalid')
  await fx.markBrowsed(fx.sessionId, '/root')
  const ok = await manager.start(input({ requestId: 'reconn-3', recursive: true }), 5)
  assert.equal(ok.partial, false)
  assert.equal(rowBy(ok.rows, 'b/x.txt').result, 'attributes-same')
  assert.ok(fx.connections() >= 2)
  assert.equal(info.type, 'ssh')
})

test('attribute supplement concurrency stays within 4 requests', async (t) => {
  const localChildren = Array.from({ length: 8 }, (_, i) => ({
    name: `f${i}.txt`,
    kind: 'file',
    size: 1,
    mtime: 1
  }))
  const remoteChildren = Array.from({ length: 8 }, (_, i) => ({
    name: `f${i}.txt`,
    node: compareFile(1, 1, { readdirStrip: ['size'] })
  }))
  const { fx, manager, input } = await setup(t, {
    local: localChildren,
    remoteEntries: [{ name: 'root', node: compareDir(remoteChildren) }]
  })
  const gate = Promise.withResolvers()
  for (let i = 0; i < 8; i += 1) fx.gates.lstat.set(`/root/f${i}.txt`, gate.promise)
  let active = 0
  let maxActive = 0
  fx.hooks.onLstat = (dirPath) => {
    if (!dirPath.startsWith('/root/f')) return
    active += 1
    maxActive = Math.max(maxActive, active)
  }
  const pending = manager.start(input({ requestId: 'conc-1' }), 9)
  await waitFor(() => active >= 4, 'four concurrent lstat')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(maxActive, 4)
  gate.resolve()
  const result = await pending
  active = 0
  assert.equal(result.partial, false)
  assert.equal(result.rows.length, 8)
  assert.equal(result.summary.same, 8)
})

test('overall deadline treats a stalled root request as a fatal timeout', async (t) => {
  const { fx, manager, input } = await setup(t, {
    local: [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }],
    remoteEntries: [{ name: 'root', node: compareDir([{ name: 'a.txt', node: compareFile(1, 1) }]) }],
    limits: { requestTimeoutMs: 5000, totalTimeoutMs: 40 }
  })
  const gate = Promise.withResolvers()
  fx.gates.lstat.set('/root', gate.promise)
  const err = await rejectsFatal(manager.start(input({ requestId: 'deadline-1' }), 1))
  assert.equal(err.code, 'timeout')
  assert.equal(err.side, 'remote')
  assert.equal(err.path, '/root')
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(manager.activeCount(), 0)
  assert.equal(fx.stats.handlesActive, 0)
})

test('session target change during compare cancels the active request', async (t) => {
  const { fx, manager, input, info } = await setup(t, {
    local: [
      { name: 'a.txt', kind: 'file', size: 1, mtime: 1 },
      { name: 'b', kind: 'directory', children: [{ name: 'x.txt', kind: 'file', size: 1, mtime: 1 }] }
    ],
    remoteEntries: [
      {
        name: 'root',
        node: compareDir([
          { name: 'a.txt', node: compareFile(1, 1) },
          { name: 'b', node: compareDir([{ name: 'x.txt', node: compareFile(1, 1) }]) }
        ])
      }
    ]
  })
  const gate = Promise.withResolvers()
  fx.gates.readdir.set('/root/b#0', gate.promise)
  const pending = manager.start(input({ requestId: 'target-1', recursive: true }), 11)
  await waitFor(() => fx.stats.readdir.some((entry) => entry.startsWith('/root/b#')), 'subdir readdir')
  info.targetFingerprint = 'target-changed'
  gate.resolve()
  const err = await rejectsFatal(pending)
  assert.equal(err.code, 'target-invalid')
  assert.equal(manager.activeCount(), 0)
  fx.gates.readdir.clear()
  await waitFor(() => fx.stats.handlesActive === 0, 'handles closed after target change')
})

test('checkLocalRoot accepts real directories only', async (t) => {
  const root = tempRoot(t)
  buildLocalTree(root, [{ name: 'a.txt', kind: 'file', size: 1, mtime: 1 }])
  const options = {
    signal: new AbortController().signal,
    deadline: Date.now() + 5000,
    requestTimeoutMs: 1000
  }
  assert.equal(await checkLocalRoot(root, options), 'ok')
  const junction = path.join(path.dirname(root), 'link-root')
  fs.symlinkSync(root, junction, 'junction')
  assert.equal(await checkLocalRoot(junction, options), 'target-invalid')
  assert.equal(await checkLocalRoot('relative/path', options), 'target-invalid')
  assert.ok(DEFAULT_COMPARE_LIMITS.maxRawEntries >= 10000)
  assert.equal(DEFAULT_COMPARE_LIMITS.maxDepth, 16)
  assert.equal(DEFAULT_COMPARE_LIMITS.requestTimeoutMs, 15000)
  assert.equal(DEFAULT_COMPARE_LIMITS.totalTimeoutMs, 120000)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDirectoryRows,
  compareCollisionKey,
  sortCompareRows,
  summarizeCompareRows,
  validateCompareName
} from './compareClassify.ts'

function file(name, size, mtimeSec, extra = {}) {
  return { name, kind: 'file', size, mtimeSec, ...extra }
}
function dir(name, extra = {}) {
  return { name, kind: 'directory', size: 0, mtimeSec: 100, ...extra }
}
function link(name, extra = {}) {
  return { name, kind: 'symlink', size: 0, mtimeSec: 0, ...extra }
}

function build(local, remote, options = {}) {
  return buildDirectoryRows(local, remote, {
    parentRel: options.parentRel ?? '',
    localParentPath: options.localParentPath ?? 'C:\\root',
    remoteParentPath: options.remoteParentPath ?? '/root',
    recursive: options.recursive ?? false
  }).rows
}

function rowByName(rows, name) {
  const row = rows.find((r) => r.relativePaths.some((p) => p === name || p.endsWith(`/${name}`)))
  assert.ok(row, `row not found: ${name}`)
  return row
}

test('prototype current-level sample reproduces 9 rows and 6 + 1 + 2 counts', () => {
  const local = [
    file('settings.toml', 2496, 1001),
    file('manifest.json', 1350, 1002),
    file('release-notes.md', 3850, 1003),
    { name: 'cache', kind: 'directory', size: null, mtimeSec: null },
    file('Build.txt', 120, 1004),
    link('current'),
    dir('public', { mtimeSec: 200 }),
    file('README.md', 1258, 1005)
  ]
  const remote = [
    file('settings.toml', 2048, 900),
    file('manifest.json', 1350, 901),
    file('worker.log', 218480, 902),
    file('cache', 64, 903),
    file('build.txt', 120, 1004),
    link('current'),
    dir('public', { mtimeSec: 300 }),
    file('README.md', 1258, 1005)
  ]
  const rows = build(local, remote, { recursive: false })
  assert.equal(rows.length, 9)
  const summary = summarizeCompareRows(rows)
  assert.deepEqual(summary, {
    total: 9,
    differences: 6,
    uncompared: 1,
    same: 1,
    directories: 1
  })

  assert.equal(rowByName(rows, 'settings.toml').result, 'attributes-different')
  assert.deepEqual(rowByName(rows, 'settings.toml').reasonCodes.sort(), [
    'mtime-different',
    'size-different'
  ])
  const manifest = rowByName(rows, 'manifest.json')
  assert.equal(manifest.result, 'attributes-different')
  assert.deepEqual(manifest.reasonCodes, ['mtime-different'])
  assert.equal(rowByName(rows, 'release-notes.md').result, 'only-local')
  assert.equal(rowByName(rows, 'worker.log').result, 'only-remote')
  assert.equal(rowByName(rows, 'cache').result, 'type-conflict')
  const buildRow = rowByName(rows, 'Build.txt')
  assert.equal(buildRow.result, 'name-conflict')
  assert.ok(buildRow.reasonCodes.includes('name-case-collision'))
  assert.deepEqual(buildRow.relativePaths, ['Build.txt', 'build.txt'])
  assert.equal(buildRow.local.entries[0].name, 'Build.txt')
  assert.equal(buildRow.remote.entries[0].name, 'build.txt')
  const current = rowByName(rows, 'current')
  assert.equal(current.result, 'uncompared')
  assert.deepEqual(current.reasonCodes, ['skipped-symlink'])
  const publicRow = rowByName(rows, 'public')
  assert.equal(publicRow.result, 'common-directory')
  assert.deepEqual(publicRow.reasonCodes, ['not-recursive'])
  const readme = rowByName(rows, 'README.md')
  assert.equal(readme.result, 'attributes-same')
  assert.deepEqual(readme.reasonCodes, ['content-not-checked'])
})

test('prototype recursive sample adds common directory children for 12 rows and 8 + 1 + 3 counts', () => {
  const rootLocal = [
    file('settings.toml', 2496, 1001),
    file('manifest.json', 1350, 1002),
    file('release-notes.md', 3850, 1003),
    { name: 'cache', kind: 'directory', size: null, mtimeSec: null },
    file('Build.txt', 120, 1004),
    link('current'),
    dir('public', { mtimeSec: 200 }),
    file('README.md', 1258, 1005)
  ]
  const rootRemote = [
    file('settings.toml', 2048, 900),
    file('manifest.json', 1350, 901),
    file('worker.log', 218480, 902),
    file('cache', 64, 903),
    file('build.txt', 120, 1004),
    link('current'),
    dir('public', { mtimeSec: 300 }),
    file('README.md', 1258, 1005)
  ]
  const rootRows = build(rootLocal, rootRemote, { recursive: true })
  assert.equal(rootRows.length, 9)
  assert.equal(rowByName(rootRows, 'public').result, 'common-directory')
  assert.deepEqual(rowByName(rootRows, 'public').reasonCodes, [])
  const childRows = build(
    [
      file('index.html', 8408, 1200),
      file('logo.svg', 796, 1201),
      file('app.css', 9320, 1202)
    ],
    [
      file('index.html', 8108, 800),
      file('app.css', 9320, 1202)
    ],
    {
      parentRel: 'public',
      localParentPath: 'C:\\root\\public',
      remoteParentPath: '/root/public',
      recursive: true
    }
  )
  assert.equal(childRows.length, 3)
  const all = sortCompareRows([...rootRows, ...childRows])
  assert.equal(all.length, 12)
  const summary = summarizeCompareRows(all)
  assert.deepEqual(summary, {
    total: 12,
    differences: 8,
    uncompared: 1,
    same: 2,
    directories: 1
  })
  assert.equal(rowByName(all, 'public/app.css').result, 'attributes-same')
  assert.equal(rowByName(all, 'public/logo.svg').result, 'only-local')
  assert.equal(rowByName(all, 'public/index.html').result, 'attributes-different')
  // Prefix directory sorts before its children.
  const paths = all.map((row) => row.relativePath)
  assert.equal(paths.indexOf('public'), paths.indexOf('public/app.css') - 1)
})

test('attribute boundaries: size, time, same-second milliseconds, zero values and missing values', () => {
  const local = [
    file('size-only', 10, 1000),
    file('time-only', 10, 1000),
    file('ms-same', 10, 1000),
    file('one-second', 10, 1000),
    file('zero-epoch', 0, 0),
    file('missing-remote-size', 10, 1000),
    file('missing-remote-time', 10, 1000),
    file('missing-local-size', null, 1000),
    file('dir-mtime', 999, 1, { kind: 'directory' })
  ]
  const remote = [
    file('size-only', 11, 1000),
    file('time-only', 10, 1001),
    file('ms-same', 10, 1000),
    file('one-second', 10, 1001),
    file('zero-epoch', 0, 0),
    file('missing-remote-size', undefined, 1000),
    file('missing-remote-time', 10, undefined),
    file('missing-local-size', 10, 1000),
    file('dir-mtime', 0, 0, { kind: 'directory' })
  ]
  const rows = build(local, remote)
  assert.equal(rowByName(rows, 'size-only').result, 'attributes-different')
  assert.deepEqual(rowByName(rows, 'size-only').reasonCodes, ['size-different'])
  assert.equal(rowByName(rows, 'time-only').result, 'attributes-different')
  assert.deepEqual(rowByName(rows, 'time-only').reasonCodes, ['mtime-different'])
  assert.equal(rowByName(rows, 'ms-same').result, 'attributes-same')
  assert.equal(rowByName(rows, 'one-second').result, 'attributes-different')
  assert.deepEqual(rowByName(rows, 'one-second').reasonCodes, ['mtime-different'])
  const zero = rowByName(rows, 'zero-epoch')
  assert.equal(zero.result, 'attributes-same')
  assert.equal(zero.local.entries[0].size, 0)
  assert.equal(zero.local.entries[0].mtimeSec, 0)
  assert.equal(zero.remote.entries[0].size, 0)
  assert.equal(zero.remote.entries[0].mtimeSec, 0)

  const missingSize = rowByName(rows, 'missing-remote-size')
  assert.equal(missingSize.result, 'uncompared')
  assert.ok(missingSize.reasonCodes.includes('unknown-attributes'))
  assert.equal(missingSize.remote.entries[0].size, null)
  assert.equal(missingSize.remote.entries[0].mtimeSec, 1000)
  const missingTime = rowByName(rows, 'missing-remote-time')
  assert.equal(missingTime.result, 'uncompared')
  assert.equal(missingTime.remote.entries[0].mtimeSec, null)
  const missingLocal = rowByName(rows, 'missing-local-size')
  assert.equal(missingLocal.result, 'uncompared')
  assert.equal(missingLocal.local.entries[0].size, null)
  assert.equal(rowByName(rows, 'dir-mtime').result, 'common-directory')
})

test('case collisions, same-side variants, duplicate names and invalid names are never merged or guessed', () => {
  assert.equal(compareCollisionKey('Build.TXT'), compareCollisionKey('build.txt'))
  assert.equal(compareCollisionKey('name. '), compareCollisionKey('NAME'))
  assert.equal(validateCompareName('a/b').unindexable, true)
  assert.ok(validateCompareName('CON').reasons.includes('windows-reserved-name'))
  assert.ok(validateCompareName('trail.').reasons.includes('unrepresentable-name'))
  assert.ok(validateCompareName('bad?name').reasons.includes('unrepresentable-name'))
  assert.ok(validateCompareName('<b>x</b>').reasons.includes('invalid-name'))
  assert.ok(validateCompareName('bad\uFFFDname').reasons.includes('invalid-encoding'))

  const rows = build(
    [
      file('Name.txt', 1, 1),
      file('name.txt', 2, 2),
      file('Dup', 1, 1),
      file('Dup', 2, 2),
      file('CON', 1, 1),
      file('trail.', 1, 1),
      file('bad\uFFFD', 1, 1),
      file('only-local', 5, 5)
    ],
    [
      file('name.txt', 1, 1)
    ]
  )
  const names = rowByName(rows, 'Name.txt')
  assert.equal(names.result, 'name-conflict')
  assert.ok(names.reasonCodes.includes('name-case-collision'))
  assert.ok(names.reasonCodes.includes('same-side-collision'))
  assert.deepEqual(names.relativePaths, ['Name.txt', 'name.txt'])
  const dup = rowByName(rows, 'Dup')
  assert.equal(dup.result, 'uncompared')
  assert.ok(dup.reasonCodes.includes('duplicate-name'))
  const reserved = rowByName(rows, 'CON')
  assert.equal(reserved.result, 'uncompared')
  assert.ok(reserved.reasonCodes.includes('windows-reserved-name'))
  assert.equal(reserved.remote.status, 'unknown')
  assert.equal(rowByName(rows, 'trail.').result, 'uncompared')
  const bad = rowByName(rows, 'bad\uFFFD')
  assert.equal(bad.result, 'uncompared')
  assert.ok(bad.reasonCodes.includes('invalid-encoding'))
  assert.equal(bad.local.entries[0].path, null)
  // An undecodable name makes the directory index incomplete, so a
  // single-side sibling must not be reported as missing on the other side.
  const onlyLocal = rowByName(rows, 'only-local')
  assert.equal(onlyLocal.result, 'uncompared')
  assert.ok(onlyLocal.reasonCodes.includes('index-incomplete'))
  assert.equal(onlyLocal.remote.status, 'unknown')
})

test('same-side variants alone are a name conflict; exact pairs still compare attributes', () => {
  const rows = build(
    [file('A', 1, 1), file('a', 1, 1), file('same', 2, 2), file('same', 2, 2)],
    [file('same', 2, 2)]
  )
  const conflict = rowByName(rows, 'A')
  assert.equal(conflict.result, 'name-conflict')
  assert.ok(conflict.reasonCodes.includes('same-side-collision'))
  assert.equal(conflict.remote.status, 'missing')
  const dup = rowByName(rows, 'same')
  assert.equal(dup.result, 'uncompared')
  assert.ok(dup.reasonCodes.includes('duplicate-name'))
})

test('special types, unknown types and symlinks are uncompared on either side', () => {
  const rows = build(
    [
      { name: 'pipe', kind: 'special', size: 0, mtimeSec: 1 },
      { name: 'mystery', kind: 'unknown', size: null, mtimeSec: null },
      link('loop'),
      { name: 'broken', kind: 'unknown', size: null, mtimeSec: null, statError: 'unreadable' }
    ],
    [
      { name: 'pipe', kind: 'file', size: 0, mtimeSec: 1 },
      file('mystery', 1, 1),
      link('loop'),
      file('broken', 1, 1)
    ]
  )
  assert.equal(rowByName(rows, 'pipe').result, 'uncompared')
  assert.deepEqual(rowByName(rows, 'pipe').reasonCodes, ['special-type'])
  assert.equal(rowByName(rows, 'mystery').result, 'uncompared')
  assert.deepEqual(rowByName(rows, 'mystery').reasonCodes, ['unknown-type'])
  assert.equal(rowByName(rows, 'loop').result, 'uncompared')
  assert.deepEqual(rowByName(rows, 'loop').reasonCodes, ['skipped-symlink'])
  const broken = rowByName(rows, 'broken')
  assert.equal(broken.result, 'uncompared')
  assert.ok(broken.reasonCodes.includes('unreadable'))
  assert.ok(broken.reasonCodes.includes('unknown-type'))
})

test('single-side entries with missing attrs stay only-local but keep unknown values and reasons', () => {
  const rows = build(
    [file('partial', null, 1000)],
    [dir('other')]
  )
  const partial = rowByName(rows, 'partial')
  assert.equal(partial.result, 'only-local')
  assert.deepEqual(partial.reasonCodes.sort(), ['missing-remote', 'unknown-attributes'])
  assert.equal(partial.local.entries[0].size, null)
  assert.equal(partial.local.entries[0].mtimeSec, 1000)
  assert.equal(partial.remote.status, 'missing')
  assert.equal(rowByName(rows, 'other').result, 'only-remote')
})

test('dot segments are skipped, hidden names, Chinese names and marker characters stay text', () => {
  const rows = build(
    [file('.env', 1, 1), file('中文 文件.txt', 2, 2), file('<b>x<b>', 3, 3), { name: '.', kind: 'directory', size: null, mtimeSec: null }],
    [file('.env', 1, 1), file('中文 文件.txt', 2, 2), file('<b>x<b>', 3, 3), { name: '..', kind: 'directory', size: null, mtimeSec: null }]
  )
  assert.equal(rows.length, 3)
  assert.equal(rowByName(rows, '.env').result, 'attributes-same')
  assert.equal(rowByName(rows, '中文 文件.txt').result, 'attributes-same')
  // Marker characters remain ordinary names; rendering must escape them.
  assert.equal(rowByName(rows, '<b>x<b>').result, 'uncompared')
  assert.ok(rowByName(rows, '<b>x<b>').reasonCodes.includes('unrepresentable-name'))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareFilterCounts,
  compareRowDisplayName,
  compareRowLabelCode,
  compareRowTone,
  filterCompareRows,
  formatCompactCompareSize,
  formatCompareTime,
  matchesCompareFilter,
  matchesCompareSearch,
  orderCompareReasons,
  hasLimitOrTimeoutReason
} from './sftpCompareView.ts'

function side(name, kind = 'file', size = 1, mtimeSec = 1) {
  return {
    status: 'present',
    entries: [{ name, path: `/root/${name}`, relativePath: name, kind, size, mtimeSec }],
    reasonCodes: []
  }
}

function row(result, relativePath, extra = {}) {
  return {
    id: `row:${relativePath}`,
    result,
    relativePath,
    relativePaths: [relativePath],
    local: side(relativePath),
    remote: side(relativePath),
    reasonCodes: [],
    ...extra
  }
}

test('filter groups cover differences, conflicts, uncompared and matches with intersection and full counts', () => {
  const rows = [
    row('attributes-different', 'settings.toml', { reasonCodes: ['size-different', 'mtime-different'] }),
    row('only-local', 'release-notes.md'),
    row('only-remote', 'worker.log'),
    row('type-conflict', 'cache'),
    row('name-conflict', 'Build.txt', {
      relativePaths: ['Build.txt', 'build.txt'],
      local: side('Build.txt'),
      remote: side('build.txt'),
      reasonCodes: ['name-case-collision']
    }),
    row('uncompared', 'current', { reasonCodes: ['skipped-symlink'] }),
    row('attributes-same', 'README.md', { reasonCodes: ['content-not-checked'] }),
    row('common-directory', 'public', { reasonCodes: ['not-recursive'] })
  ]
  const counts = compareFilterCounts(rows)
  assert.deepEqual(counts, {
    focus: 6,
    all: 8,
    diff: 1,
    local: 1,
    remote: 1,
    conflict: 2,
    skip: 1,
    same: 2
  })
  assert.equal(matchesCompareFilter(rows[6], 'focus'), false)
  assert.equal(matchesCompareFilter(rows[7], 'focus'), false)

  assert.deepEqual(
    filterCompareRows(rows, 'conflict', '').map((r) => r.relativePath),
    ['cache', 'Build.txt']
  )
  // Search includes every original name in a conflict group, case-insensitively.
  assert.deepEqual(
    filterCompareRows(rows, 'all', 'BUILD.TXT').map((r) => r.relativePath),
    ['Build.txt']
  )
  // Filter and search intersect.
  assert.deepEqual(
    filterCompareRows(rows, 'same', 'build').map((r) => r.relativePath),
    []
  )
  assert.deepEqual(
    filterCompareRows(rows, 'focus', 'public').map((r) => r.relativePath),
    []
  )
  assert.match(matchesCompareSearch.toString(), /relativePaths/)
  assert.equal(matchesCompareSearch(rows[0], ''), true)
  assert.equal(matchesCompareSearch(rows[0], 'nomatch'), false)
})

test('display names keep all original names for conflict groups', () => {
  const conflict = row('name-conflict', 'Build.txt', {
    relativePaths: ['Build.txt', 'build.txt'],
    local: side('Build.txt'),
    remote: side('build.txt')
  })
  assert.equal(compareRowDisplayName(conflict), 'Build.txt ↔ build.txt')
  const sameSide = row('name-conflict', 'A', {
    relativePaths: ['A', 'a'],
    local: {
      status: 'present',
      entries: [
        { name: 'A', path: '/root/A', relativePath: 'A', kind: 'file', size: 1, mtimeSec: 1 },
        { name: 'a', path: '/root/a', relativePath: 'a', kind: 'file', size: 1, mtimeSec: 1 }
      ],
      reasonCodes: []
    },
    remote: { status: 'missing', entries: [], reasonCodes: [] }
  })
  assert.equal(compareRowDisplayName(sameSide), 'A / a')
  const same = row('attributes-same', 'README.md')
  assert.equal(compareRowDisplayName(same), 'README.md')
  const onlyRemote = row('only-remote', 'worker.log', {
    local: { status: 'missing', entries: [], reasonCodes: [] }
  })
  assert.equal(compareRowDisplayName(onlyRemote), 'worker.log')
})

test('labels, tones and reason ordering reflect primary classification', () => {
  assert.equal(compareRowLabelCode(row('attributes-different', 'a')), '属性不同')
  assert.equal(compareRowLabelCode(row('name-conflict', 'A')), '名称冲突')
  assert.equal(compareRowLabelCode(row('type-conflict', 'c')), '类型冲突')
  assert.equal(compareRowLabelCode(row('only-local', 'a')), '仅本地')
  assert.equal(compareRowLabelCode(row('only-remote', 'a')), '仅远端')
  assert.equal(compareRowLabelCode(row('attributes-same', 'a')), '属性相同')
  assert.equal(compareRowLabelCode(row('common-directory', 'd')), '共有目录')
  assert.equal(
    compareRowLabelCode(row('uncompared', 'a', { reasonCodes: ['unknown-attributes', 'skipped-symlink'] })),
    '跳过链接'
  )
  assert.equal(compareRowLabelCode(row('uncompared', 'a', { reasonCodes: ['limit-entries'] })), '达到限制')
  assert.equal(compareRowLabelCode(row('uncompared', 'a', { reasonCodes: ['directory-unreadable'] })), '无法读取')
  assert.equal(compareRowLabelCode(row('uncompared', 'a', { reasonCodes: ['invalid-encoding'] })), '名称无效')
  for (const [result, tone] of [
    ['name-conflict', 'conflict'],
    ['type-conflict', 'conflict'],
    ['attributes-different', 'diff'],
    ['only-local', 'local'],
    ['only-remote', 'far'],
    ['attributes-same', 'same'],
    ['common-directory', 'same'],
    ['uncompared', 'skip']
  ]) {
    assert.equal(compareRowTone(result), tone)
  }
  assert.deepEqual(
    orderCompareReasons(['invalid-encoding', 'missing-remote', 'size-different']),
    ['size-different', 'missing-remote', 'invalid-encoding']
  )
  assert.equal(hasLimitOrTimeoutReason(['limit-depth']), true)
  assert.equal(hasLimitOrTimeoutReason(['skipped-symlink']), false)
})

test('time and compact size formatting handle epoch zero, unknown values and second precision', () => {
  const compact = formatCompareTime(1000)
  assert.match(compact, /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  const detail = formatCompareTime(0, { detail: true })
  assert.match(detail, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC[+-]\d{2}:\d{2}$/)
  assert.equal(formatCompareTime(null), '')
  assert.equal(formatCompareTime(Number.NaN), '')
  assert.equal(formatCompareTime(0), formatCompareTime(0))
  assert.equal(formatCompactCompareSize(0), '0 B')
  assert.equal(formatCompactCompareSize(512), '512 B')
  assert.equal(formatCompactCompareSize(1024), '1.00 KiB')
  assert.equal(formatCompactCompareSize(1536), '1.50 KiB')
  assert.equal(formatCompactCompareSize(null), '')
})

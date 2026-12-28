import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  buildWritePreview,
  diffTextLines,
  evaluateWriteBaseline,
  sha256Hex
} from './writePreview.ts'

function baseInput(overrides = {}) {
  return {
    host: '10.0.0.5',
    sessionName: 'Prod',
    path: '/srv/app.txt',
    content: 'new\n',
    encodingRaw: 'utf8',
    createOnly: false,
    sensitivePath: false,
    inspection: { exists: false },
    ...overrides
  }
}

test('create preview shows proposed content, host, absolute path, encoding and eol', () => {
  const built = buildWritePreview(
    baseInput({
      path: '/srv/new.txt',
      content: 'hello\nworld\n',
      inspection: { exists: false }
    })
  )
  const p = built.preview
  assert.equal(p.kind, 'create')
  assert.equal(p.canOverwrite, true)
  assert.equal(p.host, '10.0.0.5')
  assert.equal(p.sessionName, 'Prod')
  assert.equal(p.path, '/srv/new.txt')
  assert.equal(p.encoding, 'utf8')
  assert.equal(p.eol, 'lf')
  assert.equal(p.proposedText, 'hello\nworld\n')
  assert.equal(p.additions, 2)
  assert.equal(p.deletions, 0)
  assert.deepEqual(built.baseline, { path: '/srv/new.txt', exists: false, size: 0, digest: '', mtime: 0 })
})

test('overwrite preview builds line-by-line diff and baseline from current bytes', () => {
  const existing = Buffer.from('alpha\nbeta\n', 'utf8')
  const built = buildWritePreview(
    baseInput({
      content: 'alpha\ngamma\n',
      inspection: { exists: true, isFile: true, size: existing.length, mtime: 123, bytes: existing }
    })
  )
  const p = built.preview
  assert.equal(p.kind, 'overwrite')
  assert.equal(p.canOverwrite, true)
  assert.equal(p.currentEncoding, 'utf8')
  assert.equal(p.currentEol, 'lf')
  assert.equal(p.additions, 1)
  assert.equal(p.deletions, 1)
  const removed = p.lines.filter((l) => l.type === 'remove').map((l) => l.text)
  const added = p.lines.filter((l) => l.type === 'add').map((l) => l.text)
  assert.deepEqual(removed, ['beta'])
  assert.deepEqual(added, ['gamma'])
  assert.ok(p.lines.some((l) => l.type === 'context' && l.text === 'alpha'))
  assert.equal(built.baseline.exists, true)
  assert.equal(built.baseline.size, existing.length)
  assert.equal(built.baseline.digest, sha256Hex(existing))
  assert.equal(built.baseline.path, '/srv/app.txt')
})

test('diff collapses long unchanged runs and detects trailing newline changes', () => {
  const oldLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n')
  const newLines = oldLines.replace('line-10', 'line-10 changed')
  const diff = diffTextLines(oldLines + '\n', newLines + '\n')
  assert.equal(diff.tooComplex, false)
  assert.equal(diff.additions, 1)
  assert.equal(diff.deletions, 1)
  const gaps = diff.lines.filter((l) => l.type === 'gap')
  assert.ok(gaps.length >= 1)
  assert.ok(gaps.some((g) => (g.skipped ?? 0) > 0))
  const noTrailing = diffTextLines('a\nb\n', 'a\nb')
  assert.equal(noTrailing.additions, 0)
  assert.equal(noTrailing.deletions, 1)
})

test('proposed content reflects final actual encoding (GBK round-trip)', () => {
  const built = buildWritePreview(
    baseInput({
      content: '中文😀\n',
      encodingRaw: 'gbk',
      inspection: { exists: false }
    })
  )
  assert.equal(built.preview.kind, 'create')
  assert.equal(built.preview.encoding, 'gbk')
  assert.equal(built.preview.eol, 'lf')
  assert.equal(built.preview.proposedText, '中文?\n')
})

test('overwrite detects current CRLF/GBK and shows encoded output changes', () => {
  const current = Buffer.from('line1\r\nline2\r\n', 'utf8')
  const built = buildWritePreview(
    baseInput({
      content: 'line1\nline2\nline3\n',
      inspection: { exists: true, isFile: true, size: current.length, mtime: 5, bytes: current }
    })
  )
  const p = built.preview
  assert.equal(p.kind, 'overwrite')
  assert.equal(p.currentEncoding, 'utf8')
  assert.equal(p.currentEol, 'crlf')
  assert.equal(p.encoding, 'utf8')
  assert.equal(p.eol, 'lf')
  assert.ok(p.additions >= 1)
})

test('sensitive overwrite is blocked without reading original content', () => {
  const secret = Buffer.from('TOP-SECRET-ORIGINAL\n', 'utf8')
  const built = buildWritePreview(
    baseInput({
      path: '/etc/passwd',
      content: 'replacement\n',
      sensitivePath: true,
      inspection: { exists: true, isFile: true, size: secret.length, mtime: 1 }
    })
  )
  const p = built.preview
  assert.equal(p.kind, 'blocked')
  assert.equal(p.blockedReason, 'sensitive')
  assert.equal(p.canOverwrite, false)
  assert.equal(built.baseline, null)
  assert.equal(p.lines.length, 0)
  assert.equal(p.proposedText, 'replacement\n')
  assert.equal(JSON.stringify(p).includes('TOP-SECRET-ORIGINAL'), false)
  // Even if a caller accidentally passed bytes, the blocked preview must not echo the original.
  const built2 = buildWritePreview(
    baseInput({
      path: '/etc/passwd',
      content: 'replacement\n',
      sensitivePath: true,
      inspection: { exists: true, isFile: true, size: secret.length, mtime: 1, bytes: secret }
    })
  )
  assert.equal(JSON.stringify(built2.preview).includes('TOP-SECRET-ORIGINAL'), false)
})

test('unreadable, too large, binary, symlink, not-file and create-only states block overwrite', () => {
  const cases = [
    ['too_large', { exists: true, isFile: true, size: 999999, error: 'too_large' }],
    ['unreadable', { exists: false, error: 'unreadable' }],
    ['symlink', { exists: true, isSymlink: true, isFile: false, size: 1 }],
    ['not_file', { exists: true, isFile: false, size: 0 }],
    ['binary', { exists: true, isFile: true, size: 4, bytes: Buffer.from([1, 0, 2, 3]) }],
    ['unreadable', { exists: true, isFile: true, size: 5 }]
  ]
  for (const [reason, inspection] of cases) {
    const built = buildWritePreview(baseInput({ inspection }))
    assert.equal(built.preview.kind, 'blocked')
    assert.equal(built.preview.blockedReason, reason)
    assert.equal(built.preview.canOverwrite, false)
    assert.equal(built.baseline, null)
  }
  const createOnly = buildWritePreview(
    baseInput({
      createOnly: true,
      inspection: { exists: true, isFile: true, size: 3, bytes: Buffer.from('old') }
    })
  )
  assert.equal(createOnly.preview.kind, 'blocked')
  assert.equal(createOnly.preview.blockedReason, 'create_only_exists')
  assert.equal(createOnly.preview.canOverwrite, false)
})

test('too complex diff and invalid inputs are blocked', () => {
  const hugeOld = Array.from({ length: 5000 }, (_, i) => `o-${i}`).join('\n')
  const hugeNew = Array.from({ length: 5000 }, (_, i) => `n-${i}`).join('\n')
  const complex = buildWritePreview(
    baseInput({
      content: hugeNew,
      inspection: {
        exists: true,
        isFile: true,
        size: Buffer.byteLength(hugeOld),
        bytes: Buffer.from(hugeOld, 'utf8')
      }
    })
  )
  assert.equal(complex.preview.kind, 'blocked')
  assert.equal(complex.preview.blockedReason, 'too_complex')
  assert.equal(complex.preview.canOverwrite, false)
  assert.equal(buildWritePreview(baseInput({ encodingRaw: 'latin1' })).preview.blockedReason, 'invalid_encoding')
  assert.equal(buildWritePreview(baseInput({ content: 123 })).preview.blockedReason, 'invalid_args')
})

test('baseline evaluation detects content, size, existence and path changes', () => {
  const existing = Buffer.from('alpha\nbeta\n', 'utf8')
  const baseline = {
    path: '/srv/app.txt',
    exists: true,
    size: existing.length,
    digest: createHash('sha256').update(existing).digest('hex'),
    mtime: 1
  }
  const same = { exists: true, isFile: true, size: existing.length, bytes: existing }
  assert.deepEqual(evaluateWriteBaseline(baseline, same, '/srv/app.txt'), { ok: true })
  const changed = { exists: true, isFile: true, size: existing.length, bytes: Buffer.from('alpha\ngamm', 'utf8') }
  const r1 = evaluateWriteBaseline(baseline, changed, '/srv/app.txt')
  assert.equal(r1.ok, false)
  assert.match(r1.reason, /提交前已变化/)
  const sizeChanged = { exists: true, isFile: true, size: 3, bytes: Buffer.from('abc', 'utf8') }
  assert.match(evaluateWriteBaseline(baseline, sizeChanged, '/srv/app.txt').reason, /提交前已变化/)
  const deleted = { exists: false }
  assert.match(evaluateWriteBaseline(baseline, deleted, '/srv/app.txt').reason, /已被删除/)
  assert.match(evaluateWriteBaseline(baseline, same, '/srv/other.txt').reason, /目标已变化/)
  const unreadable = { exists: false, error: 'unreadable' }
  assert.match(evaluateWriteBaseline(baseline, unreadable, '/srv/app.txt').reason, /无法确认/)
  const createBaseline = { path: '/srv/new.txt', exists: false, size: 0, digest: '', mtime: 0 }
  assert.deepEqual(evaluateWriteBaseline(createBaseline, { exists: false }, '/srv/new.txt'), { ok: true })
  const appeared = { exists: true, isFile: true, size: 3, bytes: Buffer.from('abc', 'utf8') }
  assert.match(evaluateWriteBaseline(createBaseline, appeared, '/srv/new.txt').reason, /已出现/)
})

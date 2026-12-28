import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SEND_PREVIEW_BYTES,
  analyzeSendText,
  canRemoveTrailingNewline,
  normalizePasteNewlines,
  shouldPreviewSend,
  stripOneTrailingNewline,
  summarizeSendTargets
} from './sendGuard.ts'

test('analyzeSendText distinguishes CR, LF and CRLF and trailing newlines', () => {
  assert.equal(analyzeSendText('echo hi').hasNewline, false)
  assert.equal(analyzeSendText('echo hi').trailingNewline, false)
  assert.equal(analyzeSendText('echo hi\n').trailingNewline, true)
  assert.equal(analyzeSendText('echo hi\r').trailingNewline, true)
  assert.equal(analyzeSendText('echo hi\r\n').trailingNewline, true)
  assert.equal(analyzeSendText('a\nb').hasNewline, true)
  assert.equal(analyzeSendText('a\rb').hasNewline, true)
  assert.equal(analyzeSendText('a\r\nb').hasNewline, true)
  assert.equal(analyzeSendText('a\r\nb').trailingNewline, false)
  assert.equal(analyzeSendText('').lines, 0)
  assert.equal(analyzeSendText('one').lines, 1)
  assert.equal(analyzeSendText('one\n').lines, 1)
  assert.equal(analyzeSendText('one\ntwo\n').lines, 2)
  assert.equal(analyzeSendText('one\r\ntwo\r\nthree').lines, 3)
})

test('analyzeSendText measures UTF-8 bytes and flags oversized and control input', () => {
  const exact = 'a'.repeat(SEND_PREVIEW_BYTES)
  assert.equal(analyzeSendText(exact).bytes, SEND_PREVIEW_BYTES)
  assert.equal(analyzeSendText(exact).oversized, false)
  const over = 'a'.repeat(SEND_PREVIEW_BYTES + 1)
  assert.equal(analyzeSendText(over).oversized, true)
  // Chinese characters are 3 bytes each in UTF-8.
  assert.equal(analyzeSendText('中').bytes, 3)
  assert.equal(analyzeSendText('\t').hasAbnormalControls, false)
  assert.equal(analyzeSendText('\x03').hasAbnormalControls, true)
  assert.equal(analyzeSendText('\x1b[31m').hasAbnormalControls, true)
  assert.equal(analyzeSendText('line1\nline2').hasAbnormalControls, false)
})

test('analyzeSendText detects likely sensitive content for default collapse', () => {
  assert.equal(analyzeSendText('password=abc').sensitive, true)
  assert.equal(analyzeSendText('Authorization: Bearer xyz').sensitive, true)
  assert.equal(analyzeSendText('-----BEGIN OPENSSH PRIVATE KEY-----').sensitive, true)
  assert.equal(analyzeSendText('数据库密码: 123').sensitive, true)
  assert.equal(analyzeSendText('ls -la /tmp').sensitive, false)
})

test('shouldPreviewSend keeps plain short single-target sends direct', () => {
  assert.equal(shouldPreviewSend({ text: 'ls -la', targetCount: 1 }), false)
  assert.equal(shouldPreviewSend({ text: 'ls -la', targetCount: 1, execute: true }), false)
  assert.equal(shouldPreviewSend({ text: 'ls -la', targetCount: 2 }), true)
  assert.equal(shouldPreviewSend({ text: 'ls -la\n', targetCount: 1 }), true)
  assert.equal(shouldPreviewSend({ text: 'ls -la\r', targetCount: 1 }), true)
  assert.equal(shouldPreviewSend({ text: 'ls -la\r\n', targetCount: 1 }), true)
  assert.equal(shouldPreviewSend({ text: 'a\x03b', targetCount: 1 }), true)
  assert.equal(shouldPreviewSend({ text: 'a'.repeat(SEND_PREVIEW_BYTES + 1), targetCount: 1 }), true)
  assert.equal(shouldPreviewSend({ text: 'ls', targetCount: 1, forcePreview: true }), true)
})

test('trailing newline helpers and paste normalization', () => {
  assert.equal(stripOneTrailingNewline('a\n'), 'a')
  assert.equal(stripOneTrailingNewline('a\r'), 'a')
  assert.equal(stripOneTrailingNewline('a\r\n'), 'a')
  assert.equal(stripOneTrailingNewline('a\nb\n'), 'a\nb')
  assert.equal(stripOneTrailingNewline('a'), 'a')
  assert.equal(canRemoveTrailingNewline('echo hi', true), true)
  assert.equal(canRemoveTrailingNewline('echo hi', false), false)
  assert.equal(canRemoveTrailingNewline('echo hi\n', false), true)
  assert.equal(canRemoveTrailingNewline('echo hi\r\n', true), true)
  assert.equal(canRemoveTrailingNewline('one\ntwo\n', false), false)
  assert.equal(normalizePasteNewlines('a\r\nb\nc\rd'), 'a\rb\rc\rd')
})

test('summarizeSendTargets counts terminals and hosts separately', () => {
  const sameHost = summarizeSendTargets([
    { paneId: 'p1', sessionId: 's1' },
    { paneId: 'p2', sessionId: 's1' }
  ])
  assert.equal(sameHost.targetCount, 2)
  assert.equal(sameHost.hostCount, 1)
  assert.deepEqual(sameHost.paneIds, ['p1', 'p2'])
  const mixed = summarizeSendTargets([
    { paneId: 'p1', sessionId: 's1' },
    { paneId: 'p2', sessionId: 's2' },
    { paneId: 'p3', sessionId: 's2' },
    { paneId: 'p1', sessionId: 's1' }
  ])
  assert.equal(mixed.targetCount, 3)
  assert.equal(mixed.hostCount, 2)
})

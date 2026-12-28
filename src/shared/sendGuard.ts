/**
 * Pure helpers for the pre-send confirmation flow.
 * Kept dependency-free so both renderer and Node tests can import it.
 */

export const SEND_PREVIEW_BYTES = 5 * 1024

export interface SendAnalysis {
  /** UTF-8 byte length. */
  bytes: number
  /** Logical line count (one trailing newline is not counted as an extra line). */
  lines: number
  hasNewline: boolean
  trailingNewline: boolean
  hasAbnormalControls: boolean
  oversized: boolean
  sensitive: boolean
  /** True when stripping one trailing newline leaves a single line without newlines. */
  singleLineTrailingNewline: boolean
}

export interface SendTargetLike {
  paneId: string
  sessionId: string
}

export interface SendTargetSummary {
  targetCount: number
  hostCount: number
  paneIds: string[]
  sessionIds: string[]
}

export interface SendTargetSnapshot {
  paneId: string
  sessionId: string
  sessionName: string
  tabId: string
  tabTitle: string
  paneNumber: number
  terminalId: string
  status: string
}

/** Immutable target/connection snapshot captured when a send is initiated. */
export interface SendSnapshot {
  sourcePaneId: string
  sourceTerminalId: string | null
  targets: SendTargetSnapshot[]
  syncEnabled: boolean
  syncMode: 'tab' | 'custom'
  capturedAt: number
}

export interface ShouldPreviewInput {
  text: string
  targetCount: number
  execute?: boolean
  forcePreview?: boolean
}

const ABNORMAL_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const SENSITIVE_RE =
  /(password|passwd|pwd\s*[:=]|secret|token|api[_-]?key|authorization|bearer|private key|密码|口令|令牌|密钥|验证码)/i
const TRAILING_NEWLINE_RE = /(\r\n|\r|\n)$/

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return text.length
}

/** Removes exactly one trailing CR, LF or CRLF. */
export function stripOneTrailingNewline(text: string): string {
  return text.replace(/(\r\n|\r|\n)$/, '')
}

/** Mirrors xterm.js paste normalization: CRLF and lone LF become CR, lone CR is kept. */
export function normalizePasteNewlines(text: string): string {
  return text.replace(/\r\n|\n/g, '\r')
}

export function isSensitiveSendText(text: string): boolean {
  return SENSITIVE_RE.test(text)
}

export function analyzeSendText(text: string): SendAnalysis {
  const value = typeof text === 'string' ? text : ''
  const bytes = utf8ByteLength(value)
  const hasNewline = /[\r\n]/.test(value)
  const trailingNewline = TRAILING_NEWLINE_RE.test(value)
  const stripped = trailingNewline ? stripOneTrailingNewline(value) : value
  const lines =
    value.length === 0
      ? 0
      : stripped.length === 0
        ? 1
        : stripped.split(/\r\n|\r|\n/).length
  const singleLineTrailingNewline =
    trailingNewline && !/[\r\n]/.test(stripped)
  return {
    bytes,
    lines,
    hasNewline,
    trailingNewline,
    hasAbnormalControls: ABNORMAL_CONTROL_RE.test(value),
    oversized: bytes > SEND_PREVIEW_BYTES,
    sensitive: isSensitiveSendText(value),
    singleLineTrailingNewline
  }
}

/**
 * Preview is required when the text itself is risky (newline/trailing enter,
 * abnormal control characters, oversized paste) or when more than one terminal
 * would actually receive the content.
 */
export function shouldPreviewSend(input: ShouldPreviewInput): boolean {
  if (input.forcePreview) return true
  if (input.targetCount > 1) return true
  const analysis = analyzeSendText(input.text)
  if (analysis.hasNewline || analysis.hasAbnormalControls || analysis.oversized) return true
  return false
}

/** True when the UI should offer "remove trailing newline" for this staged send. */
export function canRemoveTrailingNewline(
  text: string,
  execute: boolean
): boolean {
  const analysis = analyzeSendText(text)
  if (execute && !analysis.hasNewline) return true
  return analysis.singleLineTrailingNewline
}

export function summarizeSendTargets(targets: readonly SendTargetLike[]): SendTargetSummary {
  const paneIds: string[] = []
  const sessionIds: string[] = []
  for (const target of targets) {
    if (!target || typeof target.paneId !== 'string') continue
    if (!paneIds.includes(target.paneId)) paneIds.push(target.paneId)
    if (
      typeof target.sessionId === 'string' &&
      target.sessionId &&
      !sessionIds.includes(target.sessionId)
    ) {
      sessionIds.push(target.sessionId)
    }
  }
  return {
    targetCount: paneIds.length,
    hostCount: sessionIds.length,
    paneIds,
    sessionIds
  }
}

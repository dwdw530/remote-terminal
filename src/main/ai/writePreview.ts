import { createHash } from 'crypto'
import type {
  AiWritePreview,
  AiWritePreviewLine,
  RemoteTextEncoding,
  RemoteTextEol
} from '@shared/types'
import { decodeTextBuffer, encodeText } from '../sftp/text.ts'

/** Upper bound for reading the current remote file into local memory for comparison. */
export const MAX_WRITE_PREVIEW_BYTES = 512 * 1024
const MAX_DIFF_TOTAL_LINES = 8000
const MAX_MYERS_D = 2000
const CONTEXT_LINES = 3

export interface WriteTargetInspection {
  exists: boolean
  isFile?: boolean
  isSymlink?: boolean
  size?: number
  mtime?: number
  bytes?: Buffer
  error?: 'too_large' | 'unreadable'
}

export interface WritePreviewBaseline {
  path: string
  exists: boolean
  size: number
  digest: string
  mtime: number
}

export interface BuildWritePreviewInput {
  host: string
  sessionName?: string
  path: string
  content: unknown
  encodingRaw?: unknown
  createOnly: boolean
  sensitivePath: boolean
  inspection: WriteTargetInspection
}

export interface BuildWritePreviewResult {
  preview: AiWritePreview
  baseline: WritePreviewBaseline | null
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function splitLines(text: string): string[] {
  return text === '' ? [] : text.split('\n')
}

function countLines(text: string): number {
  if (text === '') return 0
  const lines = text.split('\n')
  return text.endsWith('\n') ? lines.length - 1 : lines.length
}

interface EditOp {
  type: 'equal' | 'delete' | 'insert'
  text: string
}

/** Myers O(ND) line diff; returns null when the edit distance exceeds maxD. */
function myers(a: string[], b: string[], maxD: number): EditOp[] | null {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, maxD)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3).fill(-1)
  v[offset + 1] = 0
  const trace: Int32Array[] = []
  let found = false
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
    if (found) break
  }
  if (!found) return null
  const ops: EditOp[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const vd = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && vd[offset + k - 1] < vd[offset + k + 1])) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = vd[offset + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x -= 1
      y -= 1
      ops.push({ type: 'equal', text: a[x] })
    }
    if (d > 0) {
      if (x === prevX) {
        y -= 1
        ops.push({ type: 'insert', text: b[y] })
      } else {
        x -= 1
        ops.push({ type: 'delete', text: a[x] })
      }
    }
  }
  ops.reverse()
  return ops
}

function renderDiffLines(ops: EditOp[], context: number): AiWritePreviewLine[] {
  const seq: AiWritePreviewLine[] = []
  let oldNo = 1
  let newNo = 1
  for (const op of ops) {
    if (op.type === 'equal') {
      seq.push({ type: 'context', oldLine: oldNo++, newLine: newNo++, text: op.text })
    } else if (op.type === 'delete') {
      seq.push({ type: 'remove', oldLine: oldNo++, text: op.text })
    } else {
      seq.push({ type: 'add', newLine: newNo++, text: op.text })
    }
  }
  const out: AiWritePreviewLine[] = []
  let i = 0
  while (i < seq.length) {
    if (seq[i].type !== 'context') {
      out.push(seq[i])
      i += 1
      continue
    }
    let j = i
    while (j < seq.length && seq[j].type === 'context') j += 1
    const runLen = j - i
    if (runLen > context * 2 + 1) {
      for (let k = i; k < i + context; k++) out.push(seq[k])
      out.push({ type: 'gap', text: '', skipped: runLen - context * 2 })
      for (let k = j - context; k < j; k++) out.push(seq[k])
    } else {
      for (let k = i; k < j; k++) out.push(seq[k])
    }
    i = j
  }
  return out
}

export function diffTextLines(
  oldText: string,
  newText: string
): { lines: AiWritePreviewLine[]; additions: number; deletions: number; tooComplex: boolean } {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (a.length + b.length > MAX_DIFF_TOTAL_LINES) {
    return { lines: [], additions: 0, deletions: 0, tooComplex: true }
  }
  const ops = myers(a, b, MAX_MYERS_D)
  if (!ops) return { lines: [], additions: 0, deletions: 0, tooComplex: true }
  let additions = 0
  let deletions = 0
  for (const op of ops) {
    if (op.type === 'insert') additions += 1
    else if (op.type === 'delete') deletions += 1
  }
  return { lines: renderDiffLines(ops, CONTEXT_LINES), additions, deletions, tooComplex: false }
}

/**
 * Compares the current remote state against the baseline captured at preview
 * time. Used for both post-approval invalidation and the pre-submit re-check.
 */
export function evaluateWriteBaseline(
  baseline: WritePreviewBaseline,
  inspection: WriteTargetInspection,
  path?: string
): { ok: boolean; reason?: string } {
  if (path !== undefined && baseline.path !== path) {
    return { ok: false, reason: '远端写入目标已变化，已取消写入' }
  }
  if (inspection.error) {
    return { ok: false, reason: '远端文件状态无法确认，已取消写入' }
  }
  if (inspection.exists !== baseline.exists) {
    return {
      ok: false,
      reason: baseline.exists
        ? '远端文件在提交前已被删除，已取消写入'
        : '远端文件在提交前已出现，已取消写入'
    }
  }
  if (!baseline.exists) return { ok: true }
  if (inspection.isSymlink || inspection.isFile === false) {
    return { ok: false, reason: '远端写入目标已变化，已取消写入' }
  }
  const bytes = inspection.bytes
  if (!bytes) return { ok: false, reason: '远端文件状态无法确认，已取消写入' }
  if (bytes.length !== baseline.size) {
    return { ok: false, reason: '远端文件在提交前已变化，已取消写入' }
  }
  if (sha256Hex(bytes) !== baseline.digest) {
    return { ok: false, reason: '远端文件在提交前已变化，已取消写入' }
  }
  return { ok: true }
}

/**
 * Builds the local write review: metadata, final-encoded content, line diff and
 * the baseline used to invalidate the approval when the remote file changes.
 */
export function buildWritePreview(input: BuildWritePreviewInput): BuildWritePreviewResult {
  const baseMeta = {
    host: input.host,
    sessionName: input.sessionName,
    path: input.path
  }
  const blocked = (
    blockedReason: string,
    extra?: Partial<AiWritePreview>
  ): BuildWritePreviewResult => ({
    preview: {
      kind: 'blocked',
      blockedReason,
      ...baseMeta,
      encoding: 'utf8',
      eol: 'lf',
      bom: false,
      lines: [],
      additions: 0,
      deletions: 0,
      canOverwrite: false,
      ...extra
    },
    baseline: null
  })

  const encodingValid =
    input.encodingRaw === undefined ||
    input.encodingRaw === null ||
    input.encodingRaw === 'utf8' ||
    input.encodingRaw === 'gbk'
  if (!encodingValid) return blocked('invalid_encoding')
  if (typeof input.content !== 'string') return blocked('invalid_args')

  const encoding: RemoteTextEncoding = input.encodingRaw === 'gbk' ? 'gbk' : 'utf8'
  const normalized = input.content.replace(/\r\n/g, '\n')
  const finalBytes =
    encoding === 'gbk'
      ? encodeText(normalized, 'gbk', 'lf', false)
      : Buffer.from(normalized, 'utf8')
  // Decode the final bytes back so the review reflects the actual encoded output.
  const proposedText = decodeTextBuffer(finalBytes, encoding).content
  const base = {
    ...baseMeta,
    encoding,
    eol: 'lf' as RemoteTextEol,
    bom: false,
    sensitive: input.sensitivePath || undefined
  }

  const inspection = input.inspection
  if (inspection.error) {
    return blocked(inspection.error === 'too_large' ? 'too_large' : 'unreadable', {
      ...base,
      proposedText
    })
  }
  if (inspection.isSymlink) return blocked('symlink', { ...base, proposedText })
  if (inspection.exists && inspection.isFile === false) {
    return blocked('not_file', { ...base, proposedText })
  }

  if (!inspection.exists) {
    return {
      preview: {
        kind: 'create',
        ...base,
        proposedText,
        lines: [],
        additions: countLines(proposedText),
        deletions: 0,
        canOverwrite: true
      },
      baseline: { path: input.path, exists: false, size: 0, digest: '', mtime: 0 }
    }
  }

  // Never auto-read sensitive paths for preview; keep read authorization independent.
  if (input.sensitivePath) return blocked('sensitive', { ...base, proposedText })
  if (input.createOnly) return blocked('create_only_exists', { ...base, proposedText })

  const bytes = inspection.bytes
  if (!bytes) return blocked('unreadable', { ...base, proposedText })
  if (bytes.includes(0)) return blocked('binary', { ...base, proposedText })

  const current = decodeTextBuffer(bytes)
  const currentMeta = {
    currentEncoding: current.encoding,
    currentEol: current.eol,
    currentBom: current.bom
  }
  const diff = diffTextLines(current.content, proposedText)
  if (diff.tooComplex) {
    return blocked('too_complex', { ...base, ...currentMeta, proposedText })
  }
  return {
    preview: {
      kind: 'overwrite',
      ...base,
      ...currentMeta,
      lines: diff.lines,
      additions: diff.additions,
      deletions: diff.deletions,
      canOverwrite: true
    },
    baseline: {
      path: input.path,
      exists: true,
      size: bytes.length,
      digest: sha256Hex(bytes),
      mtime: inspection.mtime ?? 0
    }
  }
}

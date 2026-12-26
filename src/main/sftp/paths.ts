import path from 'path'
import type { SftpEntry } from '@shared/types'

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Normalizes a user-supplied remote POSIX path to an absolute canonical form. */
export function normalizeRemotePath(input: string): string {
  if (typeof input !== 'string' || input.includes('\0')) throw new Error('无效的远端路径')
  let raw = input.trim()
  if (!raw) raw = '/'
  if (!raw.startsWith('/')) raw = `/${raw}`
  const normalized = path.posix.normalize(raw)
  if (normalized.length > 1 && normalized.endsWith('/')) return normalized.slice(0, -1)
  return normalized
}

export function isUnderRoot(candidate: string, root: string): boolean {
  const c = normalizeRemotePath(candidate)
  const r = normalizeRemotePath(root)
  if (r === '/') return c.startsWith('/')
  return c === r || c.startsWith(`${r}/`)
}

/**
 * Resolves a relative path against a root directory and rejects any attempt to
 * escape that root through `..` segments or absolute paths.
 */
export function resolveRemoteUnder(rootInput: string, relative: string): string {
  if (typeof relative !== 'string' || relative.includes('\0')) throw new Error('无效的远端相对路径')
  if (relative.startsWith('/')) throw new Error('不允许使用绝对相对路径')
  const root = normalizeRemotePath(rootInput)
  let cur = root
  for (const seg of relative.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') throw new Error('远端路径越出目标根目录')
    cur = path.posix.join(cur, seg)
    if (!isUnderRoot(cur, root)) throw new Error('远端路径越出目标根目录')
  }
  return cur
}

/** Joins a single file/directory name under a directory, rejecting separators and dot segments. */
export function joinRemoteName(dir: string, name: string): string {
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\0')
  ) {
    throw new Error('无效的远端文件名')
  }
  return resolveRemoteUnder(dir, name)
}

export function remoteBasename(p: string): string {
  return path.posix.basename(normalizeRemotePath(p))
}

export function remoteDirname(p: string): string {
  return path.posix.dirname(normalizeRemotePath(p))
}

/** Appends " (n)" before the file extension. */
export function appendCounter(name: string, n: number): string {
  const ext = path.extname(name)
  if (ext && ext !== name) {
    return `${name.slice(0, -ext.length)} (${n})${ext}`
  }
  return `${name} (${n})`
}

/** Produces a filename segment that is safe to create on Windows. */
export function sanitizeLocalSegment(name: string): string {
  let safe = name.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/[ .]+$/g, '')
  if (!safe) safe = '_'
  if (WINDOWS_RESERVED.test(safe)) safe = `_${safe}`
  return safe
}

/** Maps a remote file name to a local target path inside `dir`. */
export function localTargetPath(dir: string, remoteName: string): string {
  const safe = sanitizeLocalSegment(remoteName)
  const base = path.resolve(dir)
  const target = path.resolve(base, safe)
  if (path.dirname(target) !== base) throw new Error('本地目标路径越出目标目录')
  return target
}

export function compareEntries(a: SftpEntry, b: SftpEntry): number {
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

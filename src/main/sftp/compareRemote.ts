import type { FileEntryWithStats, SFTPWrapper } from 'ssh2'
import type { RawCompareEntry } from './compareClassify.ts'
import { normalizeCompareMtime, normalizeCompareSize, validateCompareName } from './compareClassify.ts'
import { normalizeRemotePath } from './paths.ts'
import {
  CompareAbortedError,
  CompareTimeoutError,
  mapWithConcurrency,
  throwIfCompareAborted,
  withCompareLimit,
  type CompareReadOptions,
  type DirReadOutcome
} from './compareRuntime.ts'

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
const S_IFIFO = 0o010000
const S_IFCHR = 0o020000
const S_IFBLK = 0o060000
const S_IFSOCK = 0o140000
const SFTP_EOF = 1
const SFTP_NO_SUCH_FILE = 2
const SFTP_PERMISSION_DENIED = 3

interface RemoteAttrsShape {
  mode?: unknown
  size?: unknown
  mtime?: unknown
}

function attrValue(attrs: unknown, key: keyof RemoteAttrsShape): unknown {
  if (attrs && typeof attrs === 'object' && key in attrs) {
    const value = Reflect.get(attrs, key)
    if (typeof value === 'number' || typeof value === 'string') return value
  }
  return undefined
}

export function kindFromSftpMode(mode: unknown): RawCompareEntry['kind'] {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return 'unknown'
  const type = mode & S_IFMT
  if (type === S_IFDIR) return 'directory'
  if (type === S_IFREG) return 'file'
  if (type === S_IFLNK) return 'symlink'
  if (type === S_IFIFO || type === S_IFCHR || type === S_IFBLK || type === S_IFSOCK) {
    return 'special'
  }
  return 'unknown'
}

function rawEntryFromAttrs(name: string, attrs: unknown): RawCompareEntry {
  return {
    name,
    kind: kindFromSftpMode(attrValue(attrs, 'mode')),
    size: normalizeCompareSize(attrValue(attrs, 'size')),
    mtimeSec: normalizeCompareMtime(attrValue(attrs, 'mtime'))
  }
}

function sftpErrorCode(err: unknown): number | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = err.code
    if (typeof code === 'number') return code
  }
  return null
}

function isMissingSftpError(err: unknown): boolean {
  if (sftpErrorCode(err) === SFTP_NO_SUCH_FILE) return true
  const message = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase()
  return message.includes('no such file') || message.includes('not found')
}

function isPermissionSftpError(err: unknown): boolean {
  if (sftpErrorCode(err) === SFTP_PERMISSION_DENIED) return true
  const message = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase()
  return message.includes('permission denied')
}

function openRemoteDir(sftp: SFTPWrapper, dirPath: string): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  sftp.opendir(dirPath, (err, handle) => {
    if (err) reject(err)
    else resolve(handle)
  })
  return promise
}

function readRemoteDirBatch(
  sftp: SFTPWrapper,
  handle: Buffer
): Promise<{ eof: boolean; list: FileEntryWithStats[] }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    eof: boolean
    list: FileEntryWithStats[]
  }>()
  sftp.readdir(handle, (err, list) => {
    if (err) {
      if (sftpErrorCode(err) === SFTP_EOF) resolve({ eof: true, list: [] })
      else reject(err)
      return
    }
    resolve({ eof: false, list: Array.isArray(list) ? list : [] })
  })
  return promise
}

function closeRemoteDir(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  try {
    sftp.close(handle, () => resolve())
  } catch {
    resolve()
  }
  return promise
}

function closeRemoteDirQuietly(sftp: SFTPWrapper, handle: Buffer): void {
  try {
    sftp.close(handle, () => undefined)
  } catch {
    // Ignore close errors during abort/limit cleanup.
  }
}

async function closeRemoteDirWithLimit(
  sftp: SFTPWrapper,
  handle: Buffer,
  signal: AbortSignal
): Promise<void> {
  try {
    await withCompareLimit(closeRemoteDir(sftp, handle), {
      signal,
      requestTimeoutMs: 2000,
      deadline: Date.now() + 2000
    })
  } catch {
    // Closing a finished handle is best-effort; never block the result.
  }
}

function lstatRaw(
  sftp: SFTPWrapper,
  target: string
): Promise<{ kind: RawCompareEntry['kind']; size: number | null; mtimeSec: number | null }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    kind: RawCompareEntry['kind']
    size: number | null
    mtimeSec: number | null
  }>()
  sftp.lstat(target, (err, attrs) => {
    if (err) {
      reject(err)
      return
    }
    resolve({
      kind: kindFromSftpMode(attrValue(attrs, 'mode')),
      size: normalizeCompareSize(attrValue(attrs, 'size')),
      mtimeSec: normalizeCompareMtime(attrValue(attrs, 'mtime'))
    })
  })
  return promise
}

function realpathRaw(sftp: SFTPWrapper, target: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  sftp.realpath(target, (err, resolved) => {
    if (err) reject(err)
    else resolve(resolved)
  })
  return promise
}

export type RemoteRootCheck = 'ok' | 'target-invalid' | 'unreadable' | 'timeout' | 'changed'

function joinRemote(dirPath: string, name: string): string {
  if (dirPath === '/') return `/${name}`
  return `${dirPath}/${name}`
}

/**
 * Verifies the remote root and each path component are real directories, not
 * symlinks or junctions, and that realpath resolves to the same absolute path.
 */
export async function checkRemoteRoot(
  sftp: SFTPWrapper,
  root: string,
  options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
): Promise<RemoteRootCheck> {
  const limitOptions = { ...options }
  if (typeof root !== 'string' || !root.startsWith('/') || root.includes('\0')) {
    return 'target-invalid'
  }
  const segments = root.split('/').filter(Boolean)
  const targets: string[] = ['/']
  let current = ''
  for (const segment of segments) {
    current += `/${segment}`
    targets.push(current)
  }
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]
    const isFinal = i === targets.length - 1
    let stat: { kind: RawCompareEntry['kind'] }
    try {
      stat = await withCompareLimit(lstatRaw(sftp, target), limitOptions)
    } catch (err) {
      if (err instanceof CompareAbortedError) throw err
      if (err instanceof CompareTimeoutError) return 'timeout'
      if (isFinal && (isPermissionSftpError(err) || isMissingSftpError(err))) return 'unreadable'
      return 'target-invalid'
    }
    if (stat.kind !== 'directory') return 'target-invalid'
  }
  try {
    const real = await withCompareLimit(realpathRaw(sftp, root), limitOptions)
    if (normalizeRemotePath(real) !== normalizeRemotePath(root)) return 'target-invalid'
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionSftpError(err)) return 'unreadable'
    return 'target-invalid'
  }
  return 'ok'
}

/** Re-checks a subdirectory before descending (type, realpath, no links). */
export async function revalidateRemoteDirectory(
  sftp: SFTPWrapper,
  fullPath: string,
  options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
): Promise<RemoteRootCheck> {
  const limitOptions = { ...options }
  let stat: { kind: RawCompareEntry['kind'] }
  try {
    stat = await withCompareLimit(lstatRaw(sftp, fullPath), limitOptions)
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isMissingSftpError(err)) return 'changed'
    if (isPermissionSftpError(err)) return 'unreadable'
    return 'unreadable'
  }
  if (stat.kind !== 'directory') return 'changed'
  try {
    const real = await withCompareLimit(realpathRaw(sftp, fullPath), limitOptions)
    if (normalizeRemotePath(real) !== normalizeRemotePath(fullPath)) return 'changed'
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionSftpError(err)) return 'unreadable'
    return 'changed'
  }
  return 'ok'
}

function needsAttributeSupplement(entry: RawCompareEntry): boolean {
  if (entry.kind === 'unknown') return true
  return entry.kind === 'file' && (entry.size === null || entry.mtimeSec === null)
}

/**
 * Reads a remote directory through its own handle, streaming READDIR batches
 * under the shared raw-entry budget. Missing attributes are only supplemented
 * with lstat (never stat, so links are never followed).
 */
export async function readRemoteCompareDirectory(
  sftp: SFTPWrapper,
  dirPath: string,
  options: CompareReadOptions
): Promise<DirReadOutcome> {
  const { signal, deadline, requestTimeoutMs, budget } = options
  const limitOptions = { signal, deadline, requestTimeoutMs }

  const openPromise = openRemoteDir(sftp, dirPath)
  let openRejected = false
  const limitedOpen = withCompareLimit(openPromise, limitOptions)
  limitedOpen.catch(() => {
    openRejected = true
  })
  let handle: Buffer
  try {
    handle = await limitedOpen
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return { complete: false, entries: [], reason: 'timeout' }
    if (isMissingSftpError(err)) return { complete: false, entries: [], reason: 'changed' }
    return { complete: false, entries: [], reason: 'unreadable' }
  }
  // If the open promise resolves after the wrapper already timed out/aborted,
  // close the late handle so no server-side directory handle is leaked.
  openPromise.then(
    (lateHandle) => {
      if (openRejected) closeRemoteDirQuietly(sftp, lateHandle)
    },
    () => undefined
  )

  const entries: RawCompareEntry[] = []
  let failure: DirReadOutcome['reason']
  let completed = false
  try {
    while (true) {
      throwIfCompareAborted(signal)
      const batch = await withCompareLimit(readRemoteDirBatch(sftp, handle), limitOptions)
      if (batch.eof) {
        completed = true
        break
      }
      let overLimit = false
      for (const item of batch.list) {
        const name = typeof item.filename === 'string' ? item.filename : String(item.filename ?? '')
        if (name === '.' || name === '..') continue
        if (budget.rawEntries >= budget.maxRawEntries) {
          overLimit = true
          break
        }
        budget.rawEntries += 1
        entries.push(rawEntryFromAttrs(name, item.attrs))
      }
      if (overLimit) {
        failure = 'limit-entries'
        break
      }
    }
  } catch (err) {
    if (err instanceof CompareAbortedError) {
      closeRemoteDirQuietly(sftp, handle)
      throw err
    }
    if (err instanceof CompareTimeoutError) failure = 'timeout'
    else if (isMissingSftpError(err)) failure = 'changed'
    else failure = 'unreadable'
  }

  await closeRemoteDirWithLimit(sftp, handle, signal)

  if (!completed) return { complete: false, entries: [], reason: failure ?? 'unreadable' }

  const supplement = entries.filter(needsAttributeSupplement)
  if (supplement.length > 0) {
    try {
      await mapWithConcurrency(supplement, 4, signal, async (entry) => {
        const validation = validateCompareName(entry.name)
        if (validation.unindexable) return
        const target = joinRemote(dirPath, entry.name)
        try {
          const stat = await withCompareLimit(lstatRaw(sftp, target), limitOptions)
          if (stat.kind !== 'unknown') entry.kind = stat.kind
          if (entry.size === null && stat.size !== null) entry.size = stat.size
          if (entry.mtimeSec === null && stat.mtimeSec !== null) entry.mtimeSec = stat.mtimeSec
          delete entry.statError
        } catch (err) {
          if (err instanceof CompareAbortedError) throw err
          if (err instanceof CompareTimeoutError) {
            if (Date.now() >= deadline) throw err
            entry.statError = 'timeout'
            return
          }
          entry.statError = 'unreadable'
        }
      })
    } catch (err) {
      if (err instanceof CompareAbortedError) throw err
      if (err instanceof CompareTimeoutError) {
        return { complete: false, entries: [], reason: 'timeout' }
      }
      return { complete: false, entries: [], reason: 'unreadable' }
    }
  }

  return { complete: true, entries }
}

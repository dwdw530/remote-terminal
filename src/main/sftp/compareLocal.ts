import fs from 'node:fs'
import path from 'node:path'
import type { RawCompareEntry } from './compareClassify.ts'
import { normalizeCompareMtime, normalizeCompareSize } from './compareClassify.ts'
import {
  CompareAbortedError,
  CompareTimeoutError,
  mapWithConcurrency,
  throwIfCompareAborted,
  withCompareLimit,
  type CompareReadOptions,
  type DirReadOutcome
} from './compareRuntime.ts'

function normalizeLocalPathForCompare(value: string): string {
  let out = value
  const root = path.parse(out).root
  while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1)
  return process.platform === 'win32' ? out.toLowerCase() : out
}

export function isSameLocalPath(a: string, b: string): boolean {
  return normalizeLocalPathForCompare(a) === normalizeLocalPathForCompare(b)
}

export function isInsideLocalRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  if (!rel) return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) return String(err.code)
  return ''
}

function isPermissionError(err: unknown): boolean {
  const code = errorCode(err)
  return code === 'EACCES' || code === 'EPERM'
}

function isMissingError(err: unknown): boolean {
  const code = errorCode(err)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

export type LocalRootCheck = 'ok' | 'target-invalid' | 'unreadable' | 'timeout'

/** Verifies the local root is a real directory without symlink/junction ancestors. */
export async function checkLocalRoot(
  root: string,
  options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
): Promise<LocalRootCheck> {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !path.isAbsolute(root)) {
    return 'target-invalid'
  }
  const resolved = path.resolve(root)
  if (!isSameLocalPath(resolved, root)) return 'target-invalid'
  let stat: fs.Stats
  try {
    stat = await withCompareLimit(fs.promises.lstat(resolved), options)
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionError(err) || isMissingError(err)) return 'unreadable'
    return 'unreadable'
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'target-invalid'
  try {
    const real = await withCompareLimit(fs.promises.realpath(resolved), options)
    if (!isSameLocalPath(real, resolved)) return 'target-invalid'
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionError(err) || isMissingError(err)) return 'unreadable'
    return 'target-invalid'
  }
  return 'ok'
}

export interface LocalDirIdentity {
  dev: number | null
  ino: number | null
}

export type LocalDirRecheck = 'ok' | 'changed' | 'unreadable' | 'timeout'

/** Re-checks a subdirectory before descending; a replaced link/type stops the branch. */
export async function revalidateLocalDirectory(
  fullPath: string,
  identity: LocalDirIdentity,
  options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
): Promise<LocalDirRecheck> {
  let stat: fs.Stats
  try {
    stat = await withCompareLimit(fs.promises.lstat(fullPath), options)
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionError(err)) return 'unreadable'
    return 'changed'
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'changed'
  if (identity.dev !== null && typeof stat.dev === 'number' && stat.dev !== identity.dev) {
    return 'changed'
  }
  if (identity.ino !== null && typeof stat.ino === 'number' && stat.ino !== identity.ino) {
    return 'changed'
  }
  try {
    const real = await withCompareLimit(fs.promises.realpath(fullPath), options)
    if (!isSameLocalPath(real, fullPath)) return 'changed'
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return 'timeout'
    if (isPermissionError(err)) return 'unreadable'
    return 'changed'
  }
  return 'ok'
}

function localStatToRaw(name: string, stat: fs.Stats): RawCompareEntry {
  const kind: RawCompareEntry['kind'] = stat.isSymbolicLink()
    ? 'symlink'
    : stat.isDirectory()
      ? 'directory'
      : stat.isFile()
        ? 'file'
        : 'special'
  const mtimeSec = Number.isFinite(stat.mtimeMs) ? Math.floor(stat.mtimeMs / 1000) : null
  return {
    name,
    kind,
    size: normalizeCompareSize(stat.size),
    mtimeSec: normalizeCompareMtime(mtimeSec),
    dev: typeof stat.dev === 'number' ? stat.dev : null,
    ino: typeof stat.ino === 'number' ? stat.ino : null
  }
}

/**
 * Reads local entry names with a streaming directory handle, then lstat's each
 * name with up to 4 concurrent requests. Missing attributes stay unknown and
 * failed attribute lookups remain as uncompared entries.
 */
export async function readLocalCompareDirectory(
  dirPath: string,
  options: CompareReadOptions
): Promise<DirReadOutcome> {
  const { signal, deadline, requestTimeoutMs, budget } = options
  const limitOptions = { signal, deadline, requestTimeoutMs }
  let dir: fs.Dir
  try {
    dir = await withCompareLimit(fs.promises.opendir(dirPath), limitOptions)
  } catch (err) {
    throwIfCompareAborted(signal)
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) return { complete: false, entries: [], reason: 'timeout' }
    if (isPermissionError(err)) return { complete: false, entries: [], reason: 'unreadable' }
    if (isMissingError(err)) return { complete: false, entries: [], reason: 'changed' }
    return { complete: false, entries: [], reason: 'unreadable' }
  }

  const names: string[] = []
  let readFailure: DirReadOutcome['reason']
  let overLimit = false
  try {
    while (true) {
      throwIfCompareAborted(signal)
      const next = await withCompareLimit(dir.read() as Promise<fs.Dirent | null>, limitOptions)
      if (!next) break
      if (budget.rawEntries >= budget.maxRawEntries) {
        overLimit = true
        break
      }
      budget.rawEntries += 1
      names.push(next.name)
    }
  } catch (err) {
    if (err instanceof CompareAbortedError) {
      void dir.close().catch(() => undefined)
      throw err
    }
    readFailure = err instanceof CompareTimeoutError ? 'timeout' : 'unreadable'
  } finally {
    try {
      await dir.close()
    } catch {
      // Closing the directory handle is best-effort cleanup.
    }
  }

  if (overLimit) return { complete: false, entries: [], reason: 'limit-entries' }
  if (readFailure) return { complete: false, entries: [], reason: readFailure }

  const entries: RawCompareEntry[] = names.map((name) => ({
    name,
    kind: 'unknown',
    size: null,
    mtimeSec: null
  }))
  try {
    await mapWithConcurrency(names, 4, signal, async (name, index) => {
      try {
        const stat = await withCompareLimit(
          fs.promises.lstat(path.join(dirPath, name)),
          limitOptions
        )
        entries[index] = localStatToRaw(name, stat)
      } catch (err) {
        if (err instanceof CompareAbortedError) throw err
        if (err instanceof CompareTimeoutError) {
          if (Date.now() >= deadline) throw err
          entries[index] = {
            name,
            kind: 'unknown',
            size: null,
            mtimeSec: null,
            statError: 'timeout'
          }
          return
        }
        entries[index] = {
          name,
          kind: 'unknown',
          size: null,
          mtimeSec: null,
          statError: 'unreadable'
        }
      }
    })
  } catch (err) {
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) {
      return { complete: false, entries: [], reason: 'timeout' }
    }
    return { complete: false, entries: [], reason: 'unreadable' }
  }

  return { complete: true, entries }
}

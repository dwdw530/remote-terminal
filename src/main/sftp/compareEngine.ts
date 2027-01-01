import path from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import type {
  SftpCompareErrorCode,
  SftpCompareReasonCode,
  SftpCompareResult,
  SftpCompareRow,
  SftpCompareScope
} from '@shared/types'
import {
  buildDirectoryRows,
  sortCompareRows,
  summarizeCompareRows,
  type RawCompareEntry
} from './compareClassify.ts'
import {
  checkLocalRoot,
  isInsideLocalRoot,
  readLocalCompareDirectory,
  revalidateLocalDirectory,
  type LocalDirIdentity,
  type LocalDirRecheck,
  type LocalRootCheck
} from './compareLocal.ts'
import {
  checkRemoteRoot,
  readRemoteCompareDirectory,
  revalidateRemoteDirectory,
  type RemoteRootCheck
} from './compareRemote.ts'
import { resolveRemoteUnder } from './paths.ts'
import {
  CompareAbortedError,
  CompareTimeoutError,
  type CompareEntryBudget,
  type CompareReadOptions,
  type DirReadOutcome
} from './compareRuntime.ts'

export interface CompareLimits {
  maxDepth: number
  maxRawEntries: number
  maxResultBytes: number
  requestTimeoutMs: number
  totalTimeoutMs: number
}

export const DEFAULT_COMPARE_LIMITS: CompareLimits = {
  maxDepth: 16,
  maxRawEntries: 10_000,
  maxResultBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 15_000,
  totalTimeoutMs: 120_000
}

export class SftpCompareFatalError extends Error {
  readonly code: SftpCompareErrorCode
  readonly side?: 'local' | 'remote'
  readonly path?: string

  constructor(
    code: SftpCompareErrorCode,
    message: string,
    details?: { side?: 'local' | 'remote'; path?: string }
  ) {
    super(message)
    this.name = 'SftpCompareFatalError'
    this.code = code
    this.side = details?.side
    this.path = details?.path
  }
}

export interface CompareEngineAdapters {
  checkLocalRoot: (root: string, options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>) => Promise<LocalRootCheck>
  revalidateLocalDirectory: (
    fullPath: string,
    identity: LocalDirIdentity,
    options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
  ) => Promise<LocalDirRecheck>
  readLocalDirectory: (dirPath: string, options: CompareReadOptions) => Promise<DirReadOutcome>
  checkRemoteRoot: (
    sftp: SFTPWrapper,
    root: string,
    options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
  ) => Promise<RemoteRootCheck>
  revalidateRemoteDirectory: (
    sftp: SFTPWrapper,
    fullPath: string,
    options: Pick<CompareReadOptions, 'signal' | 'deadline' | 'requestTimeoutMs'>
  ) => Promise<RemoteRootCheck>
  readRemoteDirectory: (
    sftp: SFTPWrapper,
    dirPath: string,
    options: CompareReadOptions
  ) => Promise<DirReadOutcome>
}

const DEFAULT_ADAPTERS: CompareEngineAdapters = {
  checkLocalRoot,
  revalidateLocalDirectory,
  readLocalDirectory: readLocalCompareDirectory,
  checkRemoteRoot,
  revalidateRemoteDirectory,
  readRemoteDirectory: readRemoteCompareDirectory
}

export interface CompareEngineInput {
  requestId: string
  scope: SftpCompareScope
  signal: AbortSignal
  sftp: SFTPWrapper
  /** Verifies that the connection generation, session target and browsed root are still current. */
  verifyTarget: () => void
  limits?: Partial<CompareLimits>
  adapters?: Partial<CompareEngineAdapters>
  now?: () => number
}

function addUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) list.push(value)
}

function rootFailureForOutcome(
  side: 'local' | 'remote',
  pathValue: string,
  reason: DirReadOutcome['reason']
): SftpCompareFatalError {
  if (reason === 'limit-entries') {
    return new SftpCompareFatalError('root-limit', '根目录条目或结果过大，请缩小范围后重试', {
      side,
      path: pathValue
    })
  }
  if (reason === 'timeout') {
    return new SftpCompareFatalError('timeout', '读取超时，请缩小范围后重试', {
      side,
      path: pathValue
    })
  }
  return new SftpCompareFatalError('root-unreadable', '无法读取根目录，请检查权限后重试', {
    side,
    path: pathValue
  })
}

function rootFailureForCheck(
  side: 'local' | 'remote',
  pathValue: string,
  result: LocalRootCheck | RemoteRootCheck
): SftpCompareFatalError | null {
  if (result === 'ok') return null
  if (result === 'target-invalid' || result === 'changed') {
    return new SftpCompareFatalError('target-invalid', '目录目标已失效，请重新选择实际目录', {
      side,
      path: pathValue
    })
  }
  if (result === 'timeout') {
    return new SftpCompareFatalError('timeout', '读取超时，请缩小范围后重试', {
      side,
      path: pathValue
    })
  }
  return new SftpCompareFatalError('root-unreadable', '无法读取根目录，请检查权限后重试', {
    side,
    path: pathValue
  })
}

interface DirTask {
  /** Row in the parent directory for this common directory; null for the root task. */
  row: SftpCompareRow | null
  rel: string
  localPath: string
  remotePath: string
  depth: number
  localIdentity: LocalDirIdentity
}

function appendRowUncompared(
  row: SftpCompareRow,
  rowReasons: SftpCompareReasonCode[],
  side?: 'local' | 'remote',
  sideReasons?: SftpCompareReasonCode[]
): void {
  row.result = 'uncompared'
  for (const code of rowReasons) addUnique(row.reasonCodes, code)
  if (side && sideReasons) {
    const target = side === 'local' ? row.local.reasonCodes : row.remote.reasonCodes
    for (const code of sideReasons) addUnique(target, code)
  }
}

function incompleteReasonsForSide(
  reason: DirReadOutcome['reason']
): { rowReasons: SftpCompareReasonCode[]; sideReasons: SftpCompareReasonCode[] } {
  if (reason === 'timeout') {
    return { rowReasons: ['timeout'], sideReasons: ['timeout'] }
  }
  if (reason === 'limit-entries') {
    return { rowReasons: ['limit-entries'], sideReasons: ['limit-entries'] }
  }
  if (reason === 'changed') {
    return { rowReasons: ['directory-changed'], sideReasons: ['directory-changed'] }
  }
  return { rowReasons: ['directory-unreadable'], sideReasons: ['unreadable'] }
}

function validChildPath(
  side: 'local' | 'remote',
  root: string,
  rel: string,
  expectedPath: string | null
): string | null {
  if (!expectedPath) return null
  if (side === 'local') {
    return isInsideLocalRoot(root, expectedPath) ? expectedPath : null
  }
  try {
    const resolved = resolveRemoteUnder(root, rel)
    return resolved === expectedPath ? expectedPath : null
  } catch {
    return null
  }
}

export async function runDirectoryCompare(input: CompareEngineInput): Promise<SftpCompareResult> {
  const limits: CompareLimits = { ...DEFAULT_COMPARE_LIMITS, ...(input.limits ?? {}) }
  const adapters: CompareEngineAdapters = { ...DEFAULT_ADAPTERS, ...(input.adapters ?? {}) }
  const now = input.now ?? Date.now
  const startedAt = now()
  const deadline = startedAt + limits.totalTimeoutMs
  const budget: CompareEntryBudget = { rawEntries: 0, maxRawEntries: limits.maxRawEntries }
  const limitOptions = {
    signal: input.signal,
    deadline,
    requestTimeoutMs: limits.requestTimeoutMs
  }
  const readOptions: CompareReadOptions = { ...limitOptions, budget }
  const { scope, sftp } = input

  const verifyTarget = (): void => input.verifyTarget()
  verifyTarget()

  const localRootCheck = await adapters.checkLocalRoot(scope.localRoot, limitOptions)
  const localRootError = rootFailureForCheck('local', scope.localRoot, localRootCheck)
  if (localRootError) throw localRootError
  const remoteRootCheck = await adapters.checkRemoteRoot(sftp, scope.remoteRoot, limitOptions)
  const remoteRootError = rootFailureForCheck('remote', scope.remoteRoot, remoteRootCheck)
  if (remoteRootError) throw remoteRootError
  verifyTarget()

  const baseResult = {
    requestId: input.requestId,
    scope,
    completed: false,
    partial: false,
    partialReasons: [] as SftpCompareReasonCode[],
    rows: [] as SftpCompareRow[],
    summary: { total: 0, differences: 0, uncompared: 0, same: 0, directories: 0 }
  }
  let usedBytes = Buffer.byteLength(JSON.stringify(baseResult)) + 256
  const rows: SftpCompareRow[] = []
  const partialReasons: SftpCompareReasonCode[] = []
  const queue: DirTask[] = [
    {
      row: null,
      rel: '',
      localPath: scope.localRoot,
      remotePath: scope.remoteRoot,
      depth: 0,
      localIdentity: { dev: null, ino: null }
    }
  ]

  let stopReason: SftpCompareReasonCode | null = null

  const stopWithPending = (reason: SftpCompareReasonCode): void => {
    stopReason = reason
    addUnique(partialReasons, reason)
    for (const pending of queue) {
      if (pending.row && pending.row.result === 'common-directory') {
        appendRowUncompared(pending.row, [reason])
      }
    }
  }

  try {
    while (queue.length > 0 && !stopReason) {
      const task = queue.shift()!
      verifyTarget()
      if (now() >= deadline) {
        if (!task.row) {
          throw new SftpCompareFatalError('timeout', '读取超时，请缩小范围后重试', {
            side: 'local',
            path: scope.localRoot
          })
        }
        appendRowUncompared(task.row, ['timeout'])
        partAdd(partialReasons, 'timeout')
        stopWithPending('timeout')
        break
      }

      if (task.row) {
        const localRecheck = await adapters.revalidateLocalDirectory(
          task.localPath,
          task.localIdentity,
          limitOptions
        )
        if (localRecheck !== 'ok') {
          if (now() >= deadline) {
            appendRowUncompared(task.row, ['timeout'], 'local', ['timeout'])
            partAdd(partialReasons, 'timeout')
            stopWithPending('timeout')
            break
          }
          if (localRecheck === 'timeout') {
            appendRowUncompared(task.row, ['timeout'], 'local', ['timeout'])
            partAdd(partialReasons, 'timeout')
          } else if (localRecheck === 'changed') {
            appendRowUncompared(task.row, ['directory-changed'], 'local', ['directory-changed'])
            partAdd(partialReasons, 'directory-changed')
          } else {
            appendRowUncompared(task.row, ['directory-unreadable'], 'local', ['unreadable'])
            partAdd(partialReasons, 'directory-unreadable')
          }
          continue
        }
        const remoteRecheck = await adapters.revalidateRemoteDirectory(
          sftp,
          task.remotePath,
          limitOptions
        )
        if (remoteRecheck !== 'ok') {
          if (now() >= deadline) {
            appendRowUncompared(task.row, ['timeout'], 'remote', ['timeout'])
            partAdd(partialReasons, 'timeout')
            stopWithPending('timeout')
            break
          }
          if (remoteRecheck === 'timeout') {
            appendRowUncompared(task.row, ['timeout'], 'remote', ['timeout'])
            partAdd(partialReasons, 'timeout')
          } else if (remoteRecheck === 'changed') {
            appendRowUncompared(task.row, ['directory-changed'], 'remote', ['directory-changed'])
            partAdd(partialReasons, 'directory-changed')
          } else {
            appendRowUncompared(task.row, ['directory-unreadable'], 'remote', ['unreadable'])
            partAdd(partialReasons, 'directory-unreadable')
          }
          continue
        }
        verifyTarget()
      }

      const settled = await Promise.allSettled([
        adapters.readLocalDirectory(task.localPath, readOptions),
        adapters.readRemoteDirectory(sftp, task.remotePath, readOptions)
      ])
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          if (outcome.reason instanceof CompareAbortedError) throw outcome.reason
          if (outcome.reason instanceof CompareTimeoutError) {
            if (!task.row) {
              throw rootFailureForOutcome('local', task.localPath, 'timeout')
            }
            appendRowUncompared(task.row, ['timeout'])
            partAdd(partialReasons, 'timeout')
            stopWithPending('timeout')
            break
          }
          throw outcome.reason
        }
      }
      if (stopReason) break
      const localOutcome = settled[0].status === 'fulfilled' ? settled[0].value : null
      const remoteOutcome = settled[1].status === 'fulfilled' ? settled[1].value : null
      if (!localOutcome || !remoteOutcome) {
        throw new SftpCompareFatalError('unknown', '目录比较失败，请重试')
      }
      verifyTarget()

      if (!task.row) {
        if (!localOutcome.complete) {
          throw rootFailureForOutcome('local', task.localPath, localOutcome.reason)
        }
        if (!remoteOutcome.complete) {
          throw rootFailureForOutcome('remote', task.remotePath, remoteOutcome.reason)
        }
      } else if (!localOutcome.complete || !remoteOutcome.complete) {
        if (!localOutcome.complete) {
          const mapped = incompleteReasonsForSide(localOutcome.reason)
          appendRowUncompared(task.row, mapped.rowReasons, 'local', mapped.sideReasons)
          for (const code of mapped.rowReasons) partAdd(partialReasons, code)
        }
        if (!remoteOutcome.complete) {
          const mapped = incompleteReasonsForSide(remoteOutcome.reason)
          appendRowUncompared(task.row, mapped.rowReasons, 'remote', mapped.sideReasons)
          for (const code of mapped.rowReasons) partAdd(partialReasons, code)
        }
        if (
          localOutcome.reason === 'limit-entries' ||
          remoteOutcome.reason === 'limit-entries'
        ) {
          stopWithPending('limit-entries')
        } else if (now() >= deadline) {
          stopWithPending('timeout')
        }
        continue
      }

      const built = buildDirectoryRows(localOutcome.entries, remoteOutcome.entries, {
        parentRel: task.rel,
        localParentPath: task.localPath,
        remoteParentPath: task.remotePath,
        recursive: scope.recursive
      })
      const batchBytes = built.rows.reduce(
        (total, row) => total + Buffer.byteLength(JSON.stringify(row)) + 1,
        0
      )
      if (usedBytes + batchBytes > limits.maxResultBytes) {
        if (!task.row) {
          throw new SftpCompareFatalError(
            'root-limit',
            '根目录条目或结果过大，请缩小范围后重试',
            { side: 'remote', path: scope.remoteRoot }
          )
        }
        appendRowUncompared(task.row, ['limit-bytes'])
        partAdd(partialReasons, 'limit-bytes')
        stopWithPending('limit-bytes')
        break
      }
      usedBytes += batchBytes
      rows.push(...built.rows)

      if (!scope.recursive) continue
      const localRawByName = new Map<string, RawCompareEntry>()
      for (const entry of localOutcome.entries) {
        if (!localRawByName.has(entry.name)) localRawByName.set(entry.name, entry)
      }
      const remoteRawByName = new Map<string, RawCompareEntry>()
      for (const entry of remoteOutcome.entries) {
        if (!remoteRawByName.has(entry.name)) remoteRawByName.set(entry.name, entry)
      }

      for (const row of built.rows) {
        if (row.result !== 'common-directory') continue
        const localEntry = row.local.entries[0]
        const remoteEntry = row.remote.entries[0]
        const childDepth = task.depth + 1
        if (childDepth >= limits.maxDepth) {
          appendRowUncompared(row, ['limit-depth'])
          partAdd(partialReasons, 'limit-depth')
          continue
        }
        const childRel = row.relativePath
        const localPath = validChildPath('local', scope.localRoot, childRel, localEntry?.path ?? null)
        const remotePath = validChildPath('remote', scope.remoteRoot, childRel, remoteEntry?.path ?? null)
        if (!localPath || !remotePath) {
          appendRowUncompared(row, ['directory-changed'], 'local', ['directory-changed'])
          partAdd(partialReasons, 'directory-changed')
          continue
        }
        if (path.dirname(localPath) !== task.localPath) {
          appendRowUncompared(row, ['directory-changed'], 'local', ['directory-changed'])
          partAdd(partialReasons, 'directory-changed')
          continue
        }
        const localRaw = localRawByName.get(localEntry.name)
        const remoteRaw = remoteRawByName.get(remoteEntry.name)
        if (!localRaw || !remoteRaw) {
          appendRowUncompared(row, ['directory-changed'])
          partAdd(partialReasons, 'directory-changed')
          continue
        }
        queue.push({
          row,
          rel: childRel,
          localPath,
          remotePath,
          depth: childDepth,
          localIdentity: {
            dev: localRaw.dev ?? null,
            ino: localRaw.ino ?? null
          }
        })
      }
    }
  } catch (err) {
    if (err instanceof SftpCompareFatalError) throw err
    if (err instanceof CompareAbortedError) throw err
    if (err instanceof CompareTimeoutError) {
      throw new SftpCompareFatalError('timeout', '读取超时，请缩小范围后重试')
    }
    throw err
  }

  verifyTarget()
  if (!stopReason) {
    const localRootAgain = await adapters.checkLocalRoot(scope.localRoot, limitOptions)
    const localAgainError = rootFailureForCheck('local', scope.localRoot, localRootAgain)
    if (localAgainError) throw localAgainError
    const remoteRootAgain = await adapters.checkRemoteRoot(sftp, scope.remoteRoot, limitOptions)
    const remoteAgainError = rootFailureForCheck('remote', scope.remoteRoot, remoteRootAgain)
    if (remoteAgainError) throw remoteAgainError
    verifyTarget()
  }

  const sorted = sortCompareRows(rows)
  const result: SftpCompareResult = {
    requestId: input.requestId,
    scope,
    completed: partialReasons.length === 0,
    partial: partialReasons.length > 0,
    partialReasons,
    rows: sorted,
    summary: summarizeCompareRows(sorted)
  }
  if (Buffer.byteLength(JSON.stringify(result)) > limits.maxResultBytes) {
    throw new SftpCompareFatalError(
      'root-limit',
      '根目录条目或结果过大，请缩小范围后重试',
      { side: 'remote', path: scope.remoteRoot }
    )
  }
  return result
}

function partAdd(list: SftpCompareReasonCode[], code: SftpCompareReasonCode): void {
  addUnique(list, code)
}

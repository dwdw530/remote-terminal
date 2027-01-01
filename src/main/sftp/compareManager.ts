import type { SFTPWrapper } from 'ssh2'
import type {
  SftpCompareInput,
  SftpCompareResult,
  SftpCompareScope
} from '@shared/types'
import type { SshPool } from '../ssh/pool.ts'
import type { SftpConnectionManager } from './connection.ts'
import {
  runDirectoryCompare,
  SftpCompareFatalError,
  type CompareEngineAdapters,
  type CompareLimits
} from './compareEngine.ts'
import {
  CompareAbortedError,
  abortErrorFor
} from './compareRuntime.ts'

export interface CompareSessionInfo {
  id: string
  name: string
  host: string
  port: number
  username: string
  type: string
  targetFingerprint: string
}

export interface SftpCompareManagerDeps {
  pool: SshPool
  connection: SftpConnectionManager
  getSessionInfo: (sessionId: string) => CompareSessionInfo | null
  limits?: Partial<CompareLimits>
  adapters?: Partial<CompareEngineAdapters>
  /** Test seam: defaults to the real engine. */
  runCompare?: typeof runDirectoryCompare
  now?: () => number
}

interface ActiveCompare {
  ownerId: number
  requestId: string
  sessionId: string
  connectionId: number
  targetFingerprint: string
  remoteRoot: string
  controller: AbortController
  abortReason: 'cancelled' | 'target-invalid' | null
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_USED_IDS_PER_OWNER = 200

function invalid(details?: { side?: 'local' | 'remote'; path?: string }): SftpCompareFatalError {
  return new SftpCompareFatalError('invalid-request', '无效的目录比较参数', details)
}

function parseCompareInput(payload: unknown): SftpCompareInput {
  if (!payload || typeof payload !== 'object') throw invalid()
  const fields: Record<string, unknown> = {}
  for (const key of [
    'requestId',
    'sessionId',
    'localRoot',
    'remoteRoot',
    'recursive',
    'targetFingerprint'
  ]) {
    if (key in payload) fields[key] = Reflect.get(payload, key)
  }
  const { requestId, sessionId, localRoot, remoteRoot, recursive, targetFingerprint } = fields
  if (
    typeof requestId !== 'string' ||
    !REQUEST_ID_PATTERN.test(requestId) ||
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    sessionId.length > 128 ||
    typeof localRoot !== 'string' ||
    !localRoot.trim() ||
    localRoot.length > 4096 ||
    localRoot.includes('\0') ||
    typeof remoteRoot !== 'string' ||
    !remoteRoot.trim() ||
    remoteRoot.length > 4096 ||
    remoteRoot.includes('\0') ||
    typeof recursive !== 'boolean' ||
    typeof targetFingerprint !== 'string' ||
    !targetFingerprint ||
    targetFingerprint.length > 2048
  ) {
    throw invalid()
  }
  return {
    requestId,
    sessionId: sessionId.trim(),
    localRoot,
    remoteRoot,
    recursive,
    targetFingerprint
  }
}

function parseCancelRequestId(payload: unknown): string | null {
  if (typeof payload === 'string') {
    const trimmed = payload.trim()
    return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : null
  }
  if (payload && typeof payload === 'object' && 'requestId' in payload) {
    const value = payload.requestId
    if (typeof value === 'string') {
      const trimmed = value.trim()
      return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : null
    }
  }
  return null
}

/**
 * Owns active read-only directory compares. Each request is bound to the
 * requesting renderer, session target, connection generation and request ID.
 * Results are returned only to the caller; nothing is broadcast or persisted.
 */
export class SftpCompareManager {
  private readonly deps: SftpCompareManagerDeps
  private readonly activeByOwner = new Map<number, ActiveCompare>()
  private readonly usedIdsByOwner = new Map<number, Set<string>>()
  private readonly onPoolState = (sessionId: string, state: string): void => {
    if (state === 'connected') return
    for (const active of this.activeByOwner.values()) {
      if (active.sessionId === sessionId) this.abortActive(active, 'target-invalid')
    }
  }

  constructor(deps: SftpCompareManagerDeps) {
    this.deps = deps
    deps.pool.on('state', this.onPoolState)
  }

  dispose(): void {
    this.deps.pool.off('state', this.onPoolState)
    this.cancelAll()
  }

  private abortActive(active: ActiveCompare, reason: 'cancelled' | 'target-invalid'): void {
    if (active.controller.signal.aborted) return
    active.abortReason = reason
    active.controller.abort(reason)
  }

  private recordUsedId(ownerId: number, requestId: string): void {
    let ids = this.usedIdsByOwner.get(ownerId)
    if (!ids) {
      ids = new Set<string>()
      this.usedIdsByOwner.set(ownerId, ids)
    }
    ids.add(requestId)
    while (ids.size > MAX_USED_IDS_PER_OWNER) {
      const oldest = ids.values().next().value
      if (oldest === undefined) break
      ids.delete(oldest)
    }
  }

  private targetInvalid(message = '目录目标已失效，请重新选择实际目录'): SftpCompareFatalError {
    return new SftpCompareFatalError('target-invalid', message)
  }

  async start(payload: unknown, ownerId: number): Promise<SftpCompareResult> {
    const input = parseCompareInput(payload)
    const { requestId, sessionId, targetFingerprint } = input

    for (const active of this.activeByOwner.values()) {
      if (active.requestId === requestId) {
        throw new SftpCompareFatalError('duplicate-request', '重复的比较请求 ID')
      }
    }
    if (this.usedIdsByOwner.get(ownerId)?.has(requestId)) {
      throw new SftpCompareFatalError('duplicate-request', '重复的比较请求 ID')
    }
    if (this.activeByOwner.has(ownerId)) {
      throw new SftpCompareFatalError('already-running', '已有目录比较正在进行，请先停止当前比较')
    }

    const info = this.deps.getSessionInfo(sessionId)
    if (!info || info.type !== 'ssh') throw this.targetInvalid()
    if (info.targetFingerprint !== targetFingerprint) throw this.targetInvalid()
    const status = this.deps.pool.status(sessionId)
    const connectionId = this.deps.pool.connectionId(sessionId)
    if (status !== 'connected' || connectionId === null) {
      throw this.targetInvalid('连接已断开或已重连，请重新连接并核对两侧目录')
    }
    if (!this.deps.connection.hasBrowsed(sessionId, input.remoteRoot)) {
      throw this.targetInvalid()
    }

    this.recordUsedId(ownerId, requestId)
    const controller = new AbortController()
    const active: ActiveCompare = {
      ownerId,
      requestId,
      sessionId,
      connectionId,
      targetFingerprint,
      remoteRoot: input.remoteRoot,
      controller,
      abortReason: null
    }
    this.activeByOwner.set(ownerId, active)

    const scope: SftpCompareScope = {
      sessionId,
      sessionName: info.name,
      localRoot: input.localRoot,
      remoteRoot: input.remoteRoot,
      userHostPort: `${info.username}@${info.host}:${info.port}`,
      recursive: input.recursive,
      targetFingerprint
    }

    const verifyTarget = (): void => {
      if (controller.signal.aborted) throw abortErrorFor(controller.signal)
      if (active.abortReason) throw abortErrorFor(controller.signal)
      const currentInfo = this.deps.getSessionInfo(sessionId)
      const currentConnectionId = this.deps.pool.connectionId(sessionId)
      if (
        this.deps.pool.status(sessionId) !== 'connected' ||
        currentConnectionId !== connectionId ||
        !currentInfo ||
        currentInfo.type !== 'ssh' ||
        currentInfo.targetFingerprint !== targetFingerprint ||
        !this.deps.connection.hasBrowsed(sessionId, input.remoteRoot)
      ) {
        this.abortActive(active, 'target-invalid')
        throw new CompareAbortedError('target-invalid')
      }
    }

    const runCompare = this.deps.runCompare ?? runDirectoryCompare
    try {
      const result = await this.deps.connection.withExistingChannel(
        sessionId,
        async (sftp: SFTPWrapper) => {
          verifyTarget()
          return runCompare({
            requestId,
            scope,
            signal: controller.signal,
            sftp,
            verifyTarget,
            limits: this.deps.limits,
            adapters: this.deps.adapters,
            now: this.deps.now
          })
        },
        controller.signal
      )
      if (controller.signal.aborted || active.abortReason) {
        throw new CompareAbortedError(active.abortReason ?? 'target-invalid')
      }
      return result
    } catch (err) {
      if (err instanceof SftpCompareFatalError) throw err
      if (err instanceof CompareAbortedError) {
        if (err.reason === 'cancelled' || active.abortReason === 'cancelled') {
          throw new SftpCompareFatalError('cancelled', '比较已取消')
        }
        throw new SftpCompareFatalError(
          'target-invalid',
          '连接已断开或已重连，请重新连接并核对两侧目录'
        )
      }
      throw new SftpCompareFatalError('unknown', '目录比较失败，请重试')
    } finally {
      if (this.activeByOwner.get(ownerId) === active) this.activeByOwner.delete(ownerId)
    }
  }

  /** Cancels a live request; idempotent and only the owning window may cancel it. */
  cancel(payload: unknown, ownerId: number): boolean {
    const requestId = parseCancelRequestId(payload)
    if (!requestId) return false
    const active = this.activeByOwner.get(ownerId)
    if (!active || active.requestId !== requestId) return false
    if (active.abortReason !== null || active.controller.signal.aborted) return false
    this.abortActive(active, 'cancelled')
    return true
  }

  /** A reloaded/destroyed renderer can no longer receive or start work. */
  invalidateSender(ownerId: number): void {
    const active = this.activeByOwner.get(ownerId)
    if (active) {
      this.abortActive(active, 'target-invalid')
      this.activeByOwner.delete(ownerId)
    }
    this.usedIdsByOwner.delete(ownerId)
  }

  cancelAll(): void {
    for (const active of this.activeByOwner.values()) {
      this.abortActive(active, 'target-invalid')
    }
    this.activeByOwner.clear()
    this.usedIdsByOwner.clear()
  }

  activeCount(): number {
    return this.activeByOwner.size
  }
}

import { randomUUID } from 'node:crypto'
import { collectExitRisks, type ExitRiskGuard, type ExitRiskItem } from '../shared/exitRisk.ts'
import type { ExitDialogRiskItem, UpdateInstallDecision } from '../shared/types.ts'

export interface UpdateInstallCoordinatorDeps {
  /** Reads the current app risk state. Throwing aborts the install request. */
  getGuard: () => ExitRiskGuard
  /** Returns the version currently eligible for install, or null. */
  getInstallCandidateVersion: () => string | null
  /** Starts the installer and enters the installing state (may throw synchronously). */
  install: () => void
  /** Optional clock/TTL overrides for tests. */
  now?: () => number
  confirmationTtlMs?: number
  createRequestId?: () => string
}

interface PendingConfirmation {
  requestId: string
  ownerId: number
  version: string
  risks: ExitDialogRiskItem[]
  expiresAt: number
}

const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000

function normalizeRisks(risks: ExitRiskItem[]): ExitDialogRiskItem[] {
  return risks.map((item) =>
    typeof item.count === 'number'
      ? { key: item.key, count: item.count }
      : { key: item.key }
  )
}

function sameRisks(a: ExitDialogRiskItem[], b: ExitDialogRiskItem[]): boolean {
  return JSON.stringify(normalizeRisks(a)) === JSON.stringify(normalizeRisks(b))
}

/**
 * Main-process update install gate. The renderer can request an install or
 * confirm a one-time request, but only this coordinator decides whether the
 * installer is invoked. All pending state is bound to the requesting renderer,
 * the downloaded version and the risk snapshot shown to the user.
 */
export class UpdateInstallCoordinator {
  private readonly deps: UpdateInstallCoordinatorDeps
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly nextId: () => string
  private pending: PendingConfirmation | null = null

  constructor(deps: UpdateInstallCoordinatorDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.ttlMs = deps.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS
    this.nextId = deps.createRequestId ?? randomUUID
  }

  /** Drops a pending confirmation when its window, page or reload lifecycle ends. */
  invalidateSender(ownerId: number): void {
    if (this.pending && this.pending.ownerId === ownerId) this.pending = null
  }

  invalidateAll(): void {
    this.pending = null
  }

  private readGuard(dirtyRemoteEditor: boolean): ExitRiskGuard {
    const guard = this.deps.getGuard()
    if (typeof guard !== 'object' || guard === null) throw new Error('无法确认安装风险，请稍后重试')
    const safeCount = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
    return {
      activeSshCount: safeCount(guard.activeSshCount),
      activeSftpTransferCount: safeCount(guard.activeSftpTransferCount),
      activeAiRunCount: safeCount(guard.activeAiRunCount),
      activeExecCount: safeCount(guard.activeExecCount),
      activePortForwardCount: safeCount(guard.activePortForwardCount),
      pendingApprovalCount: safeCount(guard.pendingApprovalCount),
      dirtyRemoteEditor: guard.dirtyRemoteEditor === true || dirtyRemoteEditor
    }
  }

  private currentCandidateVersion(): string | null {
    const version = this.deps.getInstallCandidateVersion()
    return typeof version === 'string' && version.trim() ? version.trim() : null
  }

  private beginInstall(version: string): UpdateInstallDecision {
    this.deps.install()
    return { status: 'installing', version }
  }

  /**
   * Request step: no risks -> install immediately; any risk -> return a
   * one-time confirmation request carrying the snapshot of risks shown.
   */
  request(payload: unknown, ownerId: number): UpdateInstallDecision {
    const dirty =
      typeof payload === 'object' &&
      payload !== null &&
      'dirtyRemoteEditor' in payload &&
      payload.dirtyRemoteEditor === true
    const version = this.currentCandidateVersion()
    if (!version) throw new Error('只能安装已下载完成的更新')
    const guard = this.readGuard(dirty)
    const risks = collectExitRisks(guard)
    if (risks.length === 0) {
      this.pending = null
      return this.beginInstall(version)
    }
    // A new request replaces any older unanswered confirmation.
    const requestId = this.nextId()
    this.pending = {
      requestId,
      ownerId,
      version,
      risks,
      expiresAt: this.now() + this.ttlMs
    }
    return {
      status: 'confirmation-required',
      requestId,
      version,
      risks: normalizeRisks(risks)
    }
  }

  /**
   * Confirm step: consume the pending request synchronously, revalidate the
   * candidate and recompute risks. Changed risks produce a fresh confirmation;
   * any validation failure returns stale and never calls the installer.
   */
  confirm(payload: unknown, ownerId: number): UpdateInstallDecision {
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('requestId' in payload) ||
      typeof payload.requestId !== 'string' ||
      !payload.requestId.trim()
    ) {
      throw new Error('无效的安装确认请求')
    }
    const requestId = payload.requestId.trim()
    const dirty = 'dirtyRemoteEditor' in payload && payload.dirtyRemoteEditor === true
    const pending = this.pending
    if (!pending || pending.requestId !== requestId || pending.ownerId !== ownerId) {
      return { status: 'stale' }
    }
    // Consume before any checks or installer call so duplicate/old responses fail.
    this.pending = null
    if (this.now() > pending.expiresAt) return { status: 'stale' }
    const version = this.currentCandidateVersion()
    if (!version || version !== pending.version) return { status: 'stale' }
    const guard = this.readGuard(dirty)
    const risks = collectExitRisks(guard)
    if (risks.length === 0) return this.beginInstall(version)
    if (sameRisks(risks, pending.risks)) return this.beginInstall(version)
    // The user confirmed a different set of risks; show the refreshed snapshot.
    const nextRequestId = this.nextId()
    this.pending = {
      requestId: nextRequestId,
      ownerId,
      version,
      risks,
      expiresAt: this.now() + this.ttlMs
    }
    return {
      status: 'confirmation-required',
      requestId: nextRequestId,
      version,
      risks: normalizeRisks(risks)
    }
  }

  /** Cancel step: only the owner can cancel its live request. */
  cancel(payload: unknown, ownerId: number): boolean {
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('requestId' in payload) ||
      typeof payload.requestId !== 'string' ||
      !payload.requestId.trim()
    ) {
      return false
    }
    const requestId = payload.requestId.trim()
    if (!this.pending || this.pending.requestId !== requestId || this.pending.ownerId !== ownerId) {
      return false
    }
    this.pending = null
    return true
  }
}

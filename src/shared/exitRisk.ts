/** Pure risk aggregation for exit/update confirmation dialogs. */

export interface ExitRiskGuard {
  activeSshCount: number
  activeSftpTransferCount: number
  activeAiRunCount: number
  activeExecCount: number
  activePortForwardCount: number
  pendingApprovalCount: number
  dirtyRemoteEditor: boolean
}

export type ExitRiskKey =
  | 'ssh'
  | 'sftp'
  | 'ai'
  | 'exec'
  | 'portForward'
  | 'pendingApproval'
  | 'dirtyEditor'

export type ContinuingRiskKey = 'sftp' | 'ai' | 'exec' | 'portForward' | 'pendingApproval'

export interface ExitRiskItem {
  key: ExitRiskKey
  count?: number
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

/** Lists only the resources that would actually be interrupted, in display order. */
export function collectExitRisks(
  guard: Partial<ExitRiskGuard> | null | undefined
): ExitRiskItem[] {
  const g = guard ?? {}
  const items: ExitRiskItem[] = []
  const ssh = safeCount(g.activeSshCount)
  if (ssh > 0) items.push({ key: 'ssh', count: ssh })
  const sftp = safeCount(g.activeSftpTransferCount)
  if (sftp > 0) items.push({ key: 'sftp', count: sftp })
  const exec = safeCount(g.activeExecCount)
  if (exec > 0) items.push({ key: 'exec', count: exec })
  const pf = safeCount(g.activePortForwardCount)
  if (pf > 0) items.push({ key: 'portForward', count: pf })
  const ai = safeCount(g.activeAiRunCount)
  if (ai > 0) items.push({ key: 'ai', count: ai })
  const approvals = safeCount(g.pendingApprovalCount)
  if (approvals > 0) items.push({ key: 'pendingApproval', count: approvals })
  if (g.dirtyRemoteEditor === true) items.push({ key: 'dirtyEditor' })
  return items
}

export function hasExitRisk(guard: Partial<ExitRiskGuard> | null | undefined): boolean {
  return collectExitRisks(guard).length > 0
}

/** Tasks that keep running after closing a terminal pane/tab. */
export function collectContinuingRisks(
  impact: Partial<ExitRiskGuard> | null | undefined
): ExitRiskItem[] {
  const items = collectExitRisks(impact).filter(
    (item) => item.key !== 'ssh' && item.key !== 'dirtyEditor'
  )
  return items
}

export interface ExecutionCallLike {
  name: string
  status: string
  outcome?: string
  risk?: string
  exitCode?: number | null
  timedOut?: boolean
  truncated?: boolean
  resultUnknown?: boolean
}

const ACTION_LABELS: Record<string, string> = {
  exec_command: '执行命令',
  read_file: '读取文件',
  write_file: '保存文件',
  list_dir: '列出目录',
  read_terminal_output: '读取终端输出',
  read_output: '读取分页输出',
  update_plan: '更新计划',
  ask_user: '询问用户',
  create_port_forward: '创建端口转发',
  delete_port_forward: '删除端口转发',
  sftp_upload: '上传文件',
  sftp_download: '下载文件',
  delete_file: '删除文件'
}

/** Short human label for a tool call; unknown tools still show their raw name. */
export function callActionLabel(name: string): string {
  return ACTION_LABELS[name] ?? name
}

/** Matches the existing definition of a change-type call used by results and approvals. */
export function isModificationCall(call: Pick<ExecutionCallLike, 'name' | 'risk'>): boolean {
  return call.name === 'write_file' || (call.name === 'exec_command' && call.risk !== 'low')
}

const APPLIED_OUTCOMES = new Set([
  'written',
  'success',
  'non_zero_exit',
  'timeout',
  'unknown',
  'connection_lost'
])

export function countAppliedChanges(calls: ReadonlyArray<ExecutionCallLike>): number {
  return calls.filter((call) => {
    if (!isModificationCall(call)) return false
    return Boolean(call.outcome && APPLIED_OUTCOMES.has(call.outcome))
  }).length
}

const ATTENTION_OUTCOMES = new Set(['timeout', 'unknown', 'connection_lost', 'error'])

/** True for failures, timeouts, disconnects and unknown results that must stay visible. */
export function callNeedsAttention(call: ExecutionCallLike): boolean {
  if (call.resultUnknown || call.timedOut) return true
  if (call.status === 'failed') return true
  return Boolean(call.outcome && ATTENTION_OUTCOMES.has(call.outcome))
}

export interface ExecutionSummary<T extends ExecutionCallLike = ExecutionCallLike> {
  total: number
  checks: number
  modifications: number
  attention: T[]
}

export function summarizeExecution<T extends ExecutionCallLike>(
  calls: ReadonlyArray<T>
): ExecutionSummary<T> {
  const modifications = countAppliedChanges(calls)
  const checks = calls.filter((call) => !isModificationCall(call)).length
  const attention = calls.filter(callNeedsAttention)
  return { total: calls.length, checks, modifications, attention }
}

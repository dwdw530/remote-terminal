import type { AiToolOutcomeKind, ExecResult } from '@shared/types'

export interface ExecOutcomeClassification {
  kind: AiToolOutcomeKind
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  resultUnknown: boolean
  stdout: string
  stderr: string
}

/**
 * Pure mapping from the SSH executor's structured ExecResult to the agent
 * outcome. Exit code 0 with non-empty stderr is still a normal exit; non-zero
 * exit is reported as non_zero_exit (never automatically mapped to a business
 * failure); missing exit code means the result is unknown.
 */
export function classifyExecResult(result: ExecResult): ExecOutcomeClassification {
  const exitCode = result.exitCode ?? null
  const timedOut = result.timedOut === true
  const cancelled = result.cancelled === true
  const truncated = result.truncated === true
  let kind: AiToolOutcomeKind
  let resultUnknown = false
  if (cancelled) {
    kind = 'cancelled'
  } else if (timedOut) {
    kind = 'timeout'
  } else if (exitCode === 0) {
    kind = 'success'
  } else if (exitCode === null) {
    kind = 'unknown'
    resultUnknown = true
  } else {
    kind = 'non_zero_exit'
  }
  return {
    kind,
    exitCode,
    timedOut,
    cancelled,
    truncated,
    resultUnknown,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  }
}

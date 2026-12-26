import type { SessionType } from '@shared/types'

export const MAX_JUMP_HOPS = 5

export interface JumpChainNode {
  id: string
  name: string
  type: SessionType
  jumpSessionId: string | null
}

/**
 * Resolves the full connection chain for a session.
 * Returns `[outermostHop, ..., targetSessionId]`.
 *
 * Rejects cycles, chains deeper than MAX_JUMP_HOPS and non-SSH hops.
 */
export function resolveJumpChain(
  sessionId: string,
  lookup: (id: string) => JumpChainNode | undefined
): string[] {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('跳板机必须为已存在的 SSH 会话')
  }
  const visited = new Set<string>()
  const reversed: string[] = []
  let current: string | null = sessionId

  while (current) {
    if (visited.has(current)) {
      throw new Error('跳板机配置存在循环引用')
    }
    visited.add(current)
    const node = lookup(current)
    if (!node || node.type !== 'ssh') {
      throw new Error('跳板机必须为已存在的 SSH 会话')
    }
    reversed.push(current)
    current = node.jumpSessionId && node.jumpSessionId.trim() ? node.jumpSessionId.trim() : null
  }

  const hops = reversed.length - 1
  if (hops > MAX_JUMP_HOPS) {
    throw new Error('跳板链层级不能超过 5 级')
  }

  return reversed.reverse()
}

/** Returns the jump chain names (including the target session itself). */
export function resolveJumpChainNames(
  sessionId: string,
  lookup: (id: string) => JumpChainNode | undefined
): string[] {
  const chain = resolveJumpChain(sessionId, lookup)
  return chain.map((id) => lookup(id)?.name ?? id)
}

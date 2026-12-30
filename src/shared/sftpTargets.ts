import type { SessionRecord } from './types'

type BookmarkTarget = Pick<SessionRecord, 'type' | 'host' | 'port' | 'username' | 'jumpSessionId'>

/** Keep the stored bookmark format stable across renderer and main process. */
export function bookmarkTargetFingerprint(session: BookmarkTarget): string {
  return JSON.stringify([
    session.type,
    session.host,
    session.port,
    session.username,
    session.jumpSessionId ?? null
  ])
}

/** A saved view depends on every hop, even if the immediate jump ID stays the same. */
export function changedSftpTargets(
  previous: readonly SessionRecord[],
  current: readonly SessionRecord[]
): Set<string> {
  const targets = new Map(current.map((s) => [s.id, s]))
  const changed = new Set<string>()
  const dependents = new Map<string, string[]>()
  for (const session of previous) {
    const next = targets.get(session.id)
    if (!next || bookmarkTargetFingerprint(session) !== bookmarkTargetFingerprint(next)) {
      changed.add(session.id)
    }
    if (session.jumpSessionId) {
      const children = dependents.get(session.jumpSessionId) ?? []
      children.push(session.id)
      dependents.set(session.jumpSessionId, children)
    }
  }
  // Set iteration visits newly added dependents once, including multi-hop chains.
  for (const id of changed) {
    for (const child of dependents.get(id) ?? []) changed.add(child)
  }
  return changed
}

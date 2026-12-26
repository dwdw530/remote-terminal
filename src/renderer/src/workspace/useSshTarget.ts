import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { resolveSshTarget } from '@shared/sessionOrg'
import type { SessionRecord } from '@shared/types'

export function useSshTarget(
  sessions: SessionRecord[],
  preferredSessionId: string | null,
  busy: boolean
) {
  const sshSessions = useMemo(() => sessions.filter((s) => s.type === 'ssh'), [sessions])
  const [target, setTarget] = useState(() => resolveSshTarget(sshSessions, null, preferredSessionId))
  const lastPreferred = useRef(preferredSessionId)

  useLayoutEffect(() => {
    // A pane switch during a run must not redirect the result or the next command.
    const changed = lastPreferred.current !== preferredSessionId
    lastPreferred.current = preferredSessionId
    if (busy) return
    const activated = changed ? preferredSessionId : null
    setTarget((current) => resolveSshTarget(sshSessions, current, activated))
  }, [preferredSessionId, sshSessions, busy])

  return { sshSessions, targetId: target ?? '', setTarget }
}

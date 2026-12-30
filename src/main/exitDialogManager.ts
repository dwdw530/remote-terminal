import { randomUUID } from 'crypto'
import type {
  ExitDialogAction,
  ExitDialogRequest,
  ExitDialogResponse
} from '@shared/types'

export type ExitDialogKind = ExitDialogRequest['kind']

export interface OpenedExitDialog {
  requestId: string
  kind: ExitDialogKind
  promise: Promise<ExitDialogResponse | null>
}

interface PendingEntry {
  requestId: string
  kind: ExitDialogKind
  delivered: boolean
  resolve: (response: ExitDialogResponse | null) => void
}

const ALLOWED_ACTIONS: Record<ExitDialogKind, ExitDialogAction[]> = {
  'exit-risk': ['cancel', 'handle', 'quit'],
  'close-action': ['cancel', 'tray', 'exit']
}

/**
 * Single in-app exit/close dialog slot. Pure state machine (no Electron
 * dependency) so reload, renderer-gone, timeout and late-response paths are
 * deterministic and testable.
 */
export class ExitDialogManager {
  private pending: PendingEntry | null = null

  get hasPending(): boolean {
    return this.pending !== null
  }

  get pendingKind(): ExitDialogKind | null {
    return this.pending?.kind ?? null
  }

  open(kind: ExitDialogKind): OpenedExitDialog | null {
    if (this.pending) return null
    const requestId = randomUUID()
    const { promise, resolve } = Promise.withResolvers<ExitDialogResponse | null>()
    this.pending = { requestId, kind, delivered: false, resolve }
    return { requestId, kind, promise }
  }

  /** Only an undelivered prompt can time out. Reading a visible prompt has no deadline. */
  acknowledge(requestId: unknown): boolean {
    if (!this.pending || this.pending.requestId !== requestId) return false
    this.pending.delivered = true
    return true
  }

  expireUndelivered(requestId: string): boolean {
    if (!this.pending || this.pending.requestId !== requestId || this.pending.delivered) return false
    return this.cancelPending()
  }

  /** Validates and settles the currently pending dialog. Late ids are ignored. */
  respond(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('无效的退出确认响应')
    }
    const o = payload as Record<string, unknown>
    if (typeof o.requestId !== 'string' || !o.requestId.trim()) {
      throw new Error('无效的退出确认响应')
    }
    if (!this.pending || this.pending.requestId !== o.requestId.trim()) return false
    const kind = this.pending.kind
    const action = typeof o.action === 'string' ? o.action : ''
    if (!ALLOWED_ACTIONS[kind].includes(action as ExitDialogAction)) {
      throw new Error('无效的退出确认操作')
    }
    const response: ExitDialogResponse = {
      requestId: this.pending.requestId,
      action: action as ExitDialogAction,
      remember: kind === 'close-action' && o.remember === true
    }
    const pending = this.pending
    this.pending = null
    pending.resolve(response)
    return true
  }

  /** Renderer reloaded or timed out: finish the old prompt as a safe cancel. */
  cancelPending(): boolean {
    if (!this.pending) return false
    const pending = this.pending
    this.pending = null
    pending.resolve({ requestId: pending.requestId, action: 'cancel', remember: false })
    return true
  }

  /** Window/webContents/renderer is gone: resolve null so callers can fall back. */
  disappear(): boolean {
    if (!this.pending) return false
    const pending = this.pending
    this.pending = null
    pending.resolve(null)
    return true
  }
}

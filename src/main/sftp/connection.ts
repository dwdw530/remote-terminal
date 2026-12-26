import { EventEmitter } from 'events'
import type { SFTPWrapper } from 'ssh2'
import { sshPool } from '../ssh/pool'

/**
 * Shares one SFTP channel per SSH session, keeping a matching reference on the
 * shared ssh2 connection until the channel closes or the session drops.
 */
export class SftpConnectionManager extends EventEmitter {
  private channels = new Map<string, Promise<SFTPWrapper>>()
  private releases = new WeakMap<SFTPWrapper, () => void>()
  private active = new Set<SFTPWrapper>()

  constructor() {
    super()
    sshPool.on('state', (sessionId: string, state: string) => {
      if (state === 'disconnected') this.handleDisconnected(sessionId)
    })
  }

  async getChannel(sessionId: string): Promise<SFTPWrapper> {
    const existing = this.channels.get(sessionId)
    if (existing) {
      try {
        return await existing
      } catch {
        this.channels.delete(sessionId)
      }
    }
    const promise = this.openChannel(sessionId)
    this.channels.set(sessionId, promise)
    try {
      return await promise
    } catch (err) {
      if (this.channels.get(sessionId) === promise) this.channels.delete(sessionId)
      throw err
    }
  }

  /** Returns the already-open channel for a session without triggering a reconnect. */
  async peekChannel(sessionId: string): Promise<SFTPWrapper | null> {
    const pending = this.channels.get(sessionId)
    if (!pending) return null
    try {
      return await pending
    } catch {
      return null
    }
  }

  private async openChannel(sessionId: string): Promise<SFTPWrapper> {
    const client = await sshPool.acquire(sessionId)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      sshPool.release(sessionId)
    }
    try {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, wrapper) => {
          if (err) reject(err)
          else resolve(wrapper)
        })
      })
      this.releases.set(sftp, release)
      this.active.add(sftp)
      const drop = (): void => this.forget(sessionId, sftp)
      sftp.on('error', drop)
      sftp.on('close', drop)
      sftp.on('end', drop)
      return sftp
    } catch (err) {
      release()
      throw err
    }
  }

  private forget(sessionId: string, sftp: SFTPWrapper): void {
    if (!this.active.has(sftp)) return
    this.active.delete(sftp)
    const pending = this.channels.get(sessionId)
    if (pending) {
      this.channels.delete(sessionId)
      void pending.then(
        (ch) => {
          if (ch === sftp) this.releaseChannel(ch)
        },
        () => undefined
      )
    } else {
      this.releaseChannel(sftp)
    }
    this.emit('channelClosed', sessionId)
  }

  private releaseChannel(sftp: SFTPWrapper): void {
    const release = this.releases.get(sftp)
    if (!release) return
    this.releases.delete(sftp)
    release()
  }

  private handleDisconnected(sessionId: string): void {
    const pending = this.channels.get(sessionId)
    if (!pending) return
    this.channels.delete(sessionId)
    void pending.then(
      (sftp) => {
        this.active.delete(sftp)
        this.releaseChannel(sftp)
      },
      () => undefined
    )
  }

  closeSession(sessionId: string): void {
    const pending = this.channels.get(sessionId)
    if (!pending) return
    this.channels.delete(sessionId)
    void pending.then(
      (sftp) => {
        if (!this.active.has(sftp)) return
        this.active.delete(sftp)
        try {
          sftp.end()
        } catch {
          // Ignore teardown errors.
        }
        this.releaseChannel(sftp)
      },
      () => undefined
    )
  }

  closeAll(): void {
    for (const sessionId of [...this.channels.keys()]) this.closeSession(sessionId)
  }
}

export const sftpConnection = new SftpConnectionManager()

import { EventEmitter } from 'events'
import type { Client, SFTPWrapper } from 'ssh2'
import type { SftpListing } from '@shared/types'
import { sshPool, type SshPool } from '../ssh/pool.ts'

/** Shares a cached SFTP channel, but holds SSH only while an operation is using it. */
export class SftpConnectionManager extends EventEmitter {
  private channels = new Map<string, Promise<SFTPWrapper>>()
  private active = new Set<SFTPWrapper>()
  private readonly browsed = new WeakMap<Client, Set<string>>()
  private readonly pool: SshPool

  constructor(pool: SshPool = sshPool) {
    super()
    this.pool = pool
    pool.on('state', (sessionId: string, state: string) => {
      if (state === 'disconnected') this.closeSession(sessionId)
    })
  }

  async withChannel<T>(
    sessionId: string,
    operation: (sftp: SFTPWrapper) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.acquire(sessionId)
    const connectionId = this.pool.connectionId(sessionId)
    try {
      return await operation(await this.getChannel(sessionId, client))
    } finally {
      // An old operation must not release a reference on a reconnected session.
      if (this.pool.connectionId(sessionId) === connectionId) this.pool.release(sessionId)
    }
  }

  /**
   * Runs a read-only operation on an already-connected session without ever
   * opening or reconnecting it. Fails when the session is not connected.
   */
  async withExistingChannel<T>(
    sessionId: string,
    operation: (sftp: SFTPWrapper) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted()
    const release = this.pool.retainConnected(sessionId)
    if (!release) throw new Error('会话尚未连接，无法读取目录')
    // The pool's release function is idempotent and tied to this connection.
    // A stalled read must not keep SSH alive beyond the navigation deadline.
    signal?.addEventListener('abort', release, { once: true })
    const client = this.pool.getConnectedClient(sessionId)
    try {
      if (!client) throw new Error('会话尚未连接，无法读取目录')
      const channel = await this.getChannel(sessionId, client)
      signal?.throwIfAborted()
      return await operation(channel)
    } finally {
      signal?.removeEventListener('abort', release)
      release()
    }
  }

  /** Only explicit browsing may connect. Refreshes and bookmarks must borrow a live client. */
  async listDirectory(
    sessionId: string,
    allowConnect: boolean,
    read: (sftp: SFTPWrapper) => Promise<SftpListing>,
    signal?: AbortSignal
  ): Promise<SftpListing> {
    const client = this.pool.getConnectedClient(sessionId)
    if (!client && allowConnect) return this.withChannel(sessionId, read)
    if (!client) throw new Error('会话尚未连接，无法读取目录')
    const listing = await this.withExistingChannel(sessionId, read, signal)
    signal?.throwIfAborted()
    if (client !== this.pool.getConnectedClient(sessionId)) {
      throw new Error('连接已断开，未切换目录。重新连接后请再次打开书签')
    }
    // Keep only recent successful paths, never directory contents. A new SSH
    // client for the same session cannot inherit the previous client's paths.
    const paths = this.browsed.get(client) ?? new Set<string>()
    paths.delete(listing.path)
    paths.add(listing.path)
    if (paths.size > 50) paths.delete(paths.values().next().value!)
    this.browsed.set(client, paths)
    return listing
  }

  hasBrowsed(sessionId: string, path: string): boolean {
    const client = this.pool.getConnectedClient(sessionId)
    return !!client && this.browsed.get(client)?.has(path) === true
  }

  private async getChannel(sessionId: string, client: Client): Promise<SFTPWrapper> {
    const existing = this.channels.get(sessionId)
    if (existing) return existing
    const promise = this.openChannel(sessionId, client)
    this.channels.set(sessionId, promise)
    try {
      return await promise
    } catch (err) {
      if (this.channels.get(sessionId) === promise) this.channels.delete(sessionId)
      throw err
    }
  }

  /** Returns the already-open channel for cleanup without triggering a reconnect. */
  async peekChannel(sessionId: string): Promise<SFTPWrapper | null> {
    const pending = this.channels.get(sessionId)
    if (!pending) return null
    try {
      return await pending
    } catch {
      return null
    }
  }

  private async openChannel(sessionId: string, client: Client): Promise<SFTPWrapper> {
    const { promise, resolve, reject } = Promise.withResolvers<SFTPWrapper>()
    client.sftp((err, wrapper) => {
      if (err) reject(err)
      else resolve(wrapper)
    })
    const sftp = await promise
    this.active.add(sftp)
    const drop = (): void => this.forget(sessionId, sftp)
    sftp.on('error', drop)
    sftp.on('close', drop)
    sftp.on('end', drop)
    return sftp
  }

  private forget(sessionId: string, sftp: SFTPWrapper): void {
    if (!this.active.delete(sftp)) return
    const pending = this.channels.get(sessionId)
    if (pending) {
      void pending.then((ch) => {
        if (ch === sftp && this.channels.get(sessionId) === pending) {
          this.channels.delete(sessionId)
          this.emit('channelClosed', sessionId)
        }
      }, () => undefined)
    }
  }

  closeSession(sessionId: string): void {
    const pending = this.channels.get(sessionId)
    if (!pending) return
    this.channels.delete(sessionId)
    this.emit('channelClosed', sessionId)
    void pending.then(
      (sftp) => {
        if (!this.active.delete(sftp)) return
        try {
          sftp.end()
        } catch {
          // Ignore teardown errors.
        }
      },
      () => undefined
    )
  }

  closeAll(): void {
    for (const sessionId of [...this.channels.keys()]) this.closeSession(sessionId)
  }
}

export const sftpConnection = new SftpConnectionManager()

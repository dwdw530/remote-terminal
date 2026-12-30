import type { SftpBookmarkOpenInput, SftpBookmarkOpenResult, SftpListing } from '@shared/types'
import {
  assertLocalListingMatches,
  assertRemoteListingMatches,
  requireOpenableBookmark
} from '../store/bookmarks.ts'

interface BookmarkReaders {
  connectionId: (sessionId: string) => number | null
  remote: (sessionId: string, path: string, signal: AbortSignal) => Promise<SftpListing>
  local: (path: string) => Promise<SftpListing>
}

export class BookmarkDirectoryError extends Error {
  readonly side: 'local' | 'remote'
  readonly path: string

  constructor(side: 'local' | 'remote', path: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.side = side
    this.path = path
  }
}

async function readDirectory(
  side: 'local' | 'remote',
  path: string,
  read: (path: string, signal: AbortSignal) => Promise<SftpListing>,
  timeoutMs: number
): Promise<SftpListing> {
  // Expire this navigation only. Other transfers may share the same SSH channel.
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const reason = new Error('读取目录超时')
        controller.abort(reason)
        reject(reason)
      }, timeoutMs)
    })
    const listing = await Promise.race([read(path, controller.signal), timeout])
    if (side === 'local') assertLocalListingMatches(listing, path)
    else assertRemoteListingMatches(listing, path)
    return listing
  } catch (err) {
    throw new BookmarkDirectoryError(side, path, err)
  } finally {
    clearTimeout(timer)
  }
}

export async function openSftpBookmark(
  input: SftpBookmarkOpenInput,
  readers: BookmarkReaders,
  timeoutMs = 30_000
): Promise<SftpBookmarkOpenResult> {
  const { bookmark, session } = requireOpenableBookmark(input)
  const sessionId = session.id
  const connection = readers.connectionId(sessionId)
  const disconnected = '连接已断开，未切换目录。重新连接后请再次打开书签'
  if (connection === null) throw new Error(disconnected)
  const [remote, local] = await Promise.allSettled([
    readDirectory('remote', bookmark.remotePath, (path, signal) => readers.remote(sessionId, path, signal), timeoutMs),
    input.includeLocal === true && bookmark.localPath
      ? readDirectory('local', bookmark.localPath, readers.local, timeoutMs)
      : null
  ])
  if (readers.connectionId(sessionId) !== connection) throw new Error(disconnected)
  // Recheck the database after both reads, even if only the local side was delayed.
  const current = requireOpenableBookmark(input)
  if (current.session.id !== sessionId) throw new Error('会话目标已变化，未切换目录')
  if (remote.status === 'rejected') throw remote.reason
  if (local.status === 'rejected') throw local.reason
  return {
    bookmark: { ...current.bookmark, stale: false },
    sessionId,
    remote: remote.value,
    local: local.value
  }
}

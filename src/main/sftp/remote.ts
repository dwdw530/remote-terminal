import type { FileEntryWithStats, OpenMode, SFTPWrapper } from 'ssh2'

export interface RemoteStat {
  size: number
  mtime: number
  isDirectory: boolean
  isFile: boolean
  isSymlink: boolean
}

interface RawAttrs {
  mode?: number
  size?: number
  mtime?: number
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

/** Normalizes ssh2's SFTP stats object into a typed plain record. */
export function toRemoteStat(attrs: RawAttrs): RemoteStat {
  const kind = (attrs.mode ?? 0) & S_IFMT
  return {
    size: typeof attrs.size === 'number' ? attrs.size : 0,
    mtime: typeof attrs.mtime === 'number' ? attrs.mtime : 0,
    isDirectory: kind === S_IFDIR,
    isFile: kind === S_IFREG,
    isSymlink: kind === S_IFLNK
  }
}

export interface RemoteEntryInfo {
  filename: string
  attrs: RemoteStat
}

/** SFTP status code 2 is NO_SUCH_FILE; some servers surface "no such file" with generic code 4. */
export function isSftpMissing(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err && err.code === 2) return true
  const message = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase()
  return message.includes('no such file') || message.includes('not found')
}

export function openRemote(sftp: SFTPWrapper, path: string, flags: OpenMode): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  sftp.open(path, flags, (err, handle) => {
    if (err) reject(err)
    else resolve(handle)
  })
  return promise
}

/** Closes a remote handle, swallowing close errors so cleanup paths stay simple. */
export function closeRemote(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  try {
    sftp.close(handle, () => resolve())
  } catch {
    resolve()
  }
  return promise
}

export function writeRemote(
  sftp: SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  position: number,
  length: number
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  sftp.write(handle, buffer, 0, length, position, (err) => {
    if (err) reject(err)
    else resolve()
  })
  return promise
}

export function readRemote(
  sftp: SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number
): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  sftp.read(handle, buffer, offset, length, position, (err, bytesRead) => {
    if (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 1) resolve(0)
      else reject(err)
    } else {
      resolve(typeof bytesRead === 'number' ? bytesRead : 0)
    }
  })
  return promise
}

export function statRemote(sftp: SFTPWrapper, path: string): Promise<RemoteStat> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteStat>()
  sftp.stat(path, (err, attrs) => {
    if (err) reject(err)
    else resolve(toRemoteStat(attrs))
  })
  return promise
}

export function lstatRemote(sftp: SFTPWrapper, path: string): Promise<RemoteStat> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteStat>()
  sftp.lstat(path, (err, attrs) => {
    if (err) reject(err)
    else resolve(toRemoteStat(attrs))
  })
  return promise
}

export async function statRemoteOptional(
  sftp: SFTPWrapper,
  path: string
): Promise<RemoteStat | null> {
  try {
    return await statRemote(sftp, path)
  } catch (err) {
    if (isSftpMissing(err)) return null
    throw err
  }
}

export async function lstatRemoteOptional(
  sftp: SFTPWrapper,
  path: string
): Promise<RemoteStat | null> {
  try {
    return await lstatRemote(sftp, path)
  } catch (err) {
    if (isSftpMissing(err)) return null
    throw err
  }
}

export function readdirRemote(sftp: SFTPWrapper, path: string): Promise<RemoteEntryInfo[]> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteEntryInfo[]>()
  sftp.readdir(path, (err, list: FileEntryWithStats[]) => {
    if (err) {
      reject(err)
      return
    }
    const entries: RemoteEntryInfo[] = list.map((item) => ({
      filename: item.filename,
      attrs: toRemoteStat(item.attrs)
    }))
    resolve(entries)
  })
  return promise
}

export function mkdirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  sftp.mkdir(path, (err) => {
    if (err) reject(err)
    else resolve()
  })
  return promise
}

export function renameRemote(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  sftp.rename(from, to, (err) => {
    if (err) reject(err)
    else resolve()
  })
  return promise
}

export function unlinkRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  sftp.unlink(path, (err) => {
    if (err) reject(err)
    else resolve()
  })
  return promise
}

export function realpathRemote(sftp: SFTPWrapper, path: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  sftp.realpath(path, (err, absPath) => {
    if (err) reject(err)
    else resolve(absPath)
  })
  return promise
}

/** Creates every missing directory along `path`; existing directories are accepted. */
export async function mkdirpRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  if (path === '/' || !path) return
  const segments = path.split('/').filter(Boolean)
  let cur = ''
  for (const seg of segments) {
    cur += `/${seg}`
    try {
      await mkdirRemote(sftp, cur)
    } catch (err) {
      const existing = await statRemoteOptional(sftp, cur)
      if (!existing || !existing.isDirectory) throw err
    }
  }
}

/** Renames over an existing destination, falling back to unlink + rename for servers that refuse overwrite. */
export async function renameReplaceRemote(
  sftp: SFTPWrapper,
  from: string,
  to: string
): Promise<void> {
  try {
    await renameRemote(sftp, from, to)
  } catch (firstErr) {
    try {
      await unlinkRemote(sftp, to)
    } catch {
      // Target may not exist; the retry below surfaces the real error.
    }
    try {
      await renameRemote(sftp, from, to)
    } catch {
      throw firstErr
    }
  }
}

export function rmdirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  sftp.rmdir(path, (err) => {
    if (err) reject(err)
    else resolve()
  })
  return promise
}

/** Reads an entire remote file into a buffer, enforcing an upper size limit. */
export async function readRemoteFile(
  sftp: SFTPWrapper,
  path: string,
  maxBytes: number
): Promise<Buffer> {
  const stat = await statRemote(sftp, path)
  if (!stat.isFile) throw new Error('只能读取普通文件')
  if (stat.size > maxBytes) throw new Error(`文件超过 ${Math.floor(maxBytes / 1024)} KB，无法在编辑器中打开`)
  const handle = await openRemote(sftp, path, 'r')
  try {
    const out = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const want = Math.min(64 * 1024, stat.size - offset)
      const got = await readRemote(sftp, handle, out, offset, want, offset)
      if (got === 0) break
      offset += got
    }
    return offset === stat.size ? out : out.subarray(0, offset)
  } finally {
    await closeRemote(sftp, handle)
  }
}

/** Writes a buffer to a remote path in 32 KB chunks, creating or truncating the file. */
export async function writeRemoteFile(
  sftp: SFTPWrapper,
  path: string,
  data: Buffer
): Promise<void> {
  const handle = await openRemote(sftp, path, 'w')
  try {
    const chunkSize = 32 * 1024
    for (let pos = 0; pos < data.length; pos += chunkSize) {
      const len = Math.min(chunkSize, data.length - pos)
      await writeRemote(sftp, handle, data.subarray(pos, pos + len), pos, len)
    }
  } finally {
    await closeRemote(sftp, handle)
  }
}

import fs from 'fs'
import type { SFTPWrapper } from 'ssh2'
import { closeRemote, openRemote, readRemote, writeRemote } from './remote'

/** Per-file chunk pipeline settings: 32 KB chunks with up to 4 in-flight requests. */
export const CHUNK_BYTES = 32 * 1024
export const PIPELINE_DEPTH = 4

export class TransferAbortError extends Error {
  constructor() {
    super('传输已取消')
    this.name = 'TransferAbortError'
  }
}

export interface ProgressContext {
  signal: AbortSignal
  onBytes: (bytes: number) => void
}

interface PipelineOptions {
  size: number
  signal: AbortSignal
  onBytes: (bytes: number) => void
  /** Performs one chunk and resolves with the number of bytes actually transferred. */
  step: (position: number, length: number, buffer: Buffer) => Promise<number>
}

function runPipeline(options: PipelineOptions): Promise<void> {
  const { size, signal, onBytes, step } = options
  const { promise, resolve, reject } = Promise.withResolvers<void>()

  const free: Buffer[] = []
  for (let i = 0; i < PIPELINE_DEPTH; i++) free.push(Buffer.allocUnsafe(CHUNK_BYTES))

  let nextPos = 0
  let inFlight = 0
  let settled = false
  let aborted = false
  let failure: unknown
  let hasFailure = false

  const finish = (): void => {
    if (settled) return
    settled = true
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted || aborted) reject(new TransferAbortError())
    else if (hasFailure) reject(failure)
    else resolve()
  }

  const schedule = (): void => {
    if (settled) return
    if (signal.aborted) aborted = true
    if (aborted || hasFailure) {
      if (inFlight === 0) finish()
      return
    }
    while (inFlight < PIPELINE_DEPTH && nextPos < size) {
      const position = nextPos
      const length = Math.min(CHUNK_BYTES, size - position)
      const buffer = free.pop()
      if (!buffer) break
      nextPos += length
      inFlight += 1
      step(position, length, buffer).then(
        (transferred) => {
          free.push(buffer)
          inFlight -= 1
          onBytes(transferred)
          schedule()
        },
        (err: unknown) => {
          free.push(buffer)
          inFlight -= 1
          if (!hasFailure) {
            hasFailure = true
            failure = err
          }
          schedule()
        }
      )
    }
    if (nextPos >= size && inFlight === 0 && !aborted && !hasFailure) finish()
  }

  const onAbort = (): void => {
    if (!aborted) {
      aborted = true
      schedule()
    }
  }

  if (signal.aborted) {
    reject(new TransferAbortError())
    return promise
  }
  signal.addEventListener('abort', onAbort, { once: true })
  if (size === 0) {
    settled = true
    signal.removeEventListener('abort', onAbort)
    resolve()
    return promise
  }
  schedule()
  return promise
}

export interface UploadFileOptions {
  localPath: string
  /** Remote temporary path that will be renamed to the final name after completion. */
  remoteTempPath: string
  size: number
  signal: AbortSignal
  onBytes: (bytes: number) => void
}

export async function uploadFileToTemp(
  sftp: SFTPWrapper,
  options: UploadFileOptions
): Promise<void> {
  const { localPath, remoteTempPath, size, signal, onBytes } = options
  const localHandle = await fs.promises.open(localPath, 'r')
  let remoteHandle: Buffer | null = null
  try {
    remoteHandle = await openRemote(sftp, remoteTempPath, 'w')
    const handle = remoteHandle
    await runPipeline({
      size,
      signal,
      onBytes,
      step: async (position, length, buffer) => {
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await localHandle.read(
            buffer,
            filled,
            length - filled,
            position + filled
          )
          if (bytesRead === 0) break
          filled += bytesRead
        }
        if (filled < length) throw new Error('本地文件在传输期间被截断')
        await writeRemote(sftp, handle, buffer, position, filled)
        return filled
      }
    })
  } finally {
    if (remoteHandle) await closeRemote(sftp, remoteHandle)
    await localHandle.close().catch(() => undefined)
  }
}

export interface DownloadFileOptions {
  remotePath: string
  localTempPath: string
  size: number
  signal: AbortSignal
  onBytes: (bytes: number) => void
}

export async function downloadFileToTemp(
  sftp: SFTPWrapper,
  options: DownloadFileOptions
): Promise<void> {
  const { remotePath, localTempPath, size, signal, onBytes } = options
  const remoteHandle = await openRemote(sftp, remotePath, 'r')
  let localHandle: fs.promises.FileHandle | null = null
  try {
    localHandle = await fs.promises.open(localTempPath, 'w')
    const handle = localHandle
    await runPipeline({
      size,
      signal,
      onBytes,
      step: async (position, length, buffer) => {
        let filled = 0
        while (filled < length) {
          const bytesRead = await readRemote(
            sftp,
            remoteHandle,
            buffer,
            filled,
            length - filled,
            position + filled
          )
          if (bytesRead === 0) break
          filled += bytesRead
        }
        if (filled < length) throw new Error('远端文件在传输期间被截断')
        await handle.write(buffer, 0, filled, position)
        return filled
      }
    })
  } finally {
    if (localHandle) await localHandle.close().catch(() => undefined)
    await closeRemote(sftp, remoteHandle)
  }
}

import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import type { SFTPWrapper } from 'ssh2'
import type {
  ConflictPolicy,
  ConflictRequest,
  SftpConflictEvent,
  SftpDownloadInput,
  SftpEntry,
  SftpListing,
  SftpReadFileInput,
  SftpReadFileResult,
  SftpSaveFileInput,
  SftpSaveFileResult,
  SftpStateSnapshot,
  SftpUploadInput,
  TransferItem
} from '@shared/types'
import {
  appendCounter,
  compareEntries,
  joinRemoteName,
  localTargetPath,
  normalizeRemotePath,
  remoteBasename,
  remoteDirname,
  sanitizeLocalSegment
} from './paths'
import {
  isSftpMissing,
  lstatRemoteOptional,
  mkdirpRemote,
  readRemoteFile,
  readdirRemote,
  realpathRemote,
  renameReplaceRemote,
  rmdirRemote,
  statRemote,
  statRemoteOptional,
  unlinkRemote,
  writeRemoteFile
} from './remote'
import { downloadFileToTemp, TransferAbortError, uploadFileToTemp } from './engine'
import { decodeTextBuffer, encodeText } from './text'
import { sftpConnection } from './connection'
import { sshPool } from '../ssh/pool'

const MAX_CONCURRENT_TRANSFERS = 2
const PROGRESS_INTERVAL_MS = 100
const MAX_RETAINED_FINISHED = 200

type ConflictChoice = 'overwrite' | 'skip' | 'rename' | 'cancel'

interface BatchState {
  id: string
  sessionId: string
  policy: ConflictPolicy
  applyAll: ConflictChoice | null
}

interface WorkingTransfer {
  item: TransferItem
  batchId: string
  controller: AbortController
  tempLocalPath?: string
  tempRemotePath?: string
  disconnectReason?: string
}

interface PendingConflict {
  request: ConflictRequest
  batchId: string
  resolve: (action: ConflictChoice) => void
}

export class SftpManager extends EventEmitter {
  private readonly homeCache = new WeakMap<SFTPWrapper, string>()
  private transfers = new Map<string, WorkingTransfer>()
  private queue: string[] = []
  private running = 0
  private batches = new Map<string, BatchState>()
  private conflicts = new Map<string, PendingConflict>()
  private conflictQueue: ConflictRequest[] = []

  constructor() {
    super()
    sshPool.on('state', (sessionId: string, state: string, message?: string) => {
      if (state === 'disconnected') {
        this.handleSessionDisconnected(sessionId, message || 'SSH 连接已断开')
      }
    })
  }

  async listRemote(
    sessionId: string,
    target?: string,
    allowConnect = false,
    signal?: AbortSignal
  ): Promise<SftpListing> {
    if (!sessionId) throw new Error('缺少会话 ID')
    return sftpConnection.listDirectory(sessionId, allowConnect, async (sftp) => {
      const dir = target?.trim()
        ? await realpathRemote(sftp, normalizeRemotePath(target))
        : await this.homeDirectory(sftp)
      signal?.throwIfAborted()
      return this.readRemoteDirectory(sftp, dir)
    }, signal)
  }

  private async readRemoteDirectory(sftp: SFTPWrapper, dir: string): Promise<SftpListing> {
    const raw = await readdirRemote(sftp, dir)
    const entries: SftpEntry[] = []
    for (const item of raw) {
      if (!item.filename || item.filename === '.' || item.filename === '..') continue
      const full = path.posix.join(dir, item.filename)
      let isDirectory = item.attrs.isDirectory
      if (item.attrs.isSymlink) {
        try {
          isDirectory = (await statRemote(sftp, full)).isDirectory
        } catch {
          isDirectory = false
        }
      }
      entries.push({
        name: item.filename,
        path: full,
        isDirectory,
        isSymlink: item.attrs.isSymlink,
        size: isDirectory ? 0 : item.attrs.size,
        mtime: item.attrs.mtime ? item.attrs.mtime * 1000 : null
      })
    }
    entries.sort(compareEntries)
    return {
      path: dir,
      parent: dir === '/' ? null : path.posix.dirname(dir),
      entries
    }
  }

  private async homeDirectory(sftp: SFTPWrapper): Promise<string> {
    const cached = this.homeCache.get(sftp)
    if (cached) return cached
    const real = normalizeRemotePath(await realpathRemote(sftp, '.'))
    const home = real || '/'
    this.homeCache.set(sftp, home)
    return home
  }

  async upload(input: SftpUploadInput): Promise<string[]> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    if (!Array.isArray(input.localPaths) || input.localPaths.length === 0) {
      throw new Error('请选择要上传的本地文件或目录')
    }
    const remoteDir = normalizeRemotePath(input.remoteDir)
    return sftpConnection.withChannel(input.sessionId, async (sftp) => {
      const dirStat = await statRemote(sftp, remoteDir)
      if (!dirStat.isDirectory) throw new Error('远端目标不是目录')

      const batch = this.startBatch(input.sessionId, input.conflictPolicy || 'ask')
      const ids: string[] = []
      for (const localPath of input.localPaths) {
        const absLocal = path.resolve(localPath)
        const stat = await fs.promises.stat(absLocal)
        const name = path.basename(absLocal)
        const item = this.createItem(
          input.sessionId,
          'upload',
          stat.isDirectory() ? 'directory' : 'file',
          name,
          absLocal,
          path.posix.join(remoteDir, name),
          stat.isDirectory() ? 0 : stat.size
        )
        this.enqueue({ item, batchId: batch.id, controller: new AbortController() })
        ids.push(item.id)
      }
      return ids
    })
  }

  async download(input: SftpDownloadInput): Promise<string[]> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    if (!Array.isArray(input.remotePaths) || input.remotePaths.length === 0) {
      throw new Error('请选择要下载的远端文件或目录')
    }
    if (!input.localDir) throw new Error('缺少本地目标目录')
    const localDir = path.resolve(input.localDir)
    const localStat = await fs.promises.stat(localDir).catch(() => null)
    if (!localStat || !localStat.isDirectory) throw new Error('本地目标不是目录')
    return sftpConnection.withChannel(input.sessionId, async (sftp) => {
      const batch = this.startBatch(input.sessionId, input.conflictPolicy || 'ask')
      const ids: string[] = []

      for (const rawRemote of input.remotePaths) {
        let remotePath = rawRemote.trim()
        if (!remotePath) continue
        if (!remotePath.startsWith('/')) {
          const home = await this.homeDirectory(sftp)
          remotePath = path.posix.join(home, remotePath)
        }
        remotePath = normalizeRemotePath(remotePath)
        const stat = await statRemote(sftp, remotePath)
        const name = remoteBasename(remotePath)
        const item = this.createItem(
          input.sessionId,
          'download',
          stat.isDirectory ? 'directory' : 'file',
          name,
          path.join(localDir, name),
          remotePath,
          stat.isDirectory ? 0 : stat.size
        )
        this.enqueue({ item, batchId: batch.id, controller: new AbortController() })
        ids.push(item.id)
      }
      return ids
    })
  }

  async createDirectory(sessionId: string, dir: string, name: string): Promise<string> {
    if (!sessionId) throw new Error('缺少会话 ID')
    const parent = normalizeRemotePath(dir)
    const target = joinRemoteName(parent, name.trim())
    return sftpConnection.withChannel(sessionId, async (sftp) => {
      const existing = await statRemoteOptional(sftp, target)
      if (existing) throw new Error('同名文件或目录已存在')
      await mkdirpRemote(sftp, target)
      return target
    })
  }

  async renameEntry(sessionId: string, sourcePath: string, newName: string): Promise<string> {
    if (!sessionId) throw new Error('缺少会话 ID')
    const from = normalizeRemotePath(sourcePath)
    const parent = remoteDirname(from)
    const to = joinRemoteName(parent, newName.trim())
    if (to === from) return to
    return sftpConnection.withChannel(sessionId, async (sftp) => {
      const source = await lstatRemoteOptional(sftp, from)
      if (!source) throw new Error('源文件或目录不存在')
      const existing = await lstatRemoteOptional(sftp, to)
      if (existing) throw new Error('目标名称已存在')
      await renameReplaceRemote(sftp, from, to)
      return to
    })
  }

  async deleteEntries(sessionId: string, paths: string[]): Promise<number> {
    if (!sessionId) throw new Error('缺少会话 ID')
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('请选择要删除的文件或目录')
    return sftpConnection.withChannel(sessionId, async (sftp) => {
      let removed = 0
      for (const rawPath of paths) {
        const target = normalizeRemotePath(rawPath)
        if (target === '/') throw new Error('不允许删除根目录')
        const stat = await lstatRemoteOptional(sftp, target)
        if (!stat) continue
        if (stat.isDirectory && !stat.isSymlink) {
          await this.removeRemoteTree(sftp, target)
        } else {
          await unlinkRemote(sftp, target)
        }
        removed += 1
      }
      return removed
    })
  }

  private async removeRemoteTree(sftp: SFTPWrapper, dir: string): Promise<void> {
    const entries = await readdirRemote(sftp, dir)
    for (const entry of entries) {
      if (!entry.filename || entry.filename === '.' || entry.filename === '..') continue
      const child = path.posix.join(dir, entry.filename)
      if (entry.attrs.isDirectory && !entry.attrs.isSymlink) {
        await this.removeRemoteTree(sftp, child)
      } else {
        await unlinkRemote(sftp, child)
      }
    }
    await rmdirRemote(sftp, dir)
  }

  async readFile(input: SftpReadFileInput): Promise<SftpReadFileResult> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    const target = normalizeRemotePath(input.path)
    return sftpConnection.withChannel(input.sessionId, async (sftp) => {
      const stat = await statRemote(sftp, target)
      if (!stat.isFile) throw new Error('只能编辑普通文件')
      const buf = await readRemoteFile(sftp, target, 2 * 1024 * 1024)
      const decoded = decodeTextBuffer(buf)
      return {
        path: target,
        content: decoded.content,
        encoding: decoded.encoding,
        eol: decoded.eol,
        bom: decoded.bom,
        size: stat.size,
        mtime: stat.mtime * 1000
      }
    })
  }

  async saveFile(input: SftpSaveFileInput): Promise<SftpSaveFileResult> {
    if (!input.sessionId) throw new Error('缺少会话 ID')
    const target = normalizeRemotePath(input.path)
    return sftpConnection.withChannel<SftpSaveFileResult>(input.sessionId, async (sftp) => {
      const stat = await statRemoteOptional(sftp, target)
      const remoteMtime = stat ? stat.mtime * 1000 : 0
      const expectedMtime = Number.isFinite(input.expectedMtime) ? Math.floor(input.expectedMtime / 1000) * 1000 : 0
      const unchanged =
        stat !== null &&
        stat.isFile &&
        stat.size === input.expectedSize &&
        Math.abs(remoteMtime - expectedMtime) < 1000
      if (!input.force && !unchanged) {
        return {
          status: 'conflict',
          remoteExists: stat !== null,
          remoteSize: stat ? stat.size : 0,
          remoteMtime
        }
      }
      const data = encodeText(input.content, input.encoding, input.eol, input.bom)
      const tempPath = `${target}.${randomUUID()}.part`
      try {
        await writeRemoteFile(sftp, tempPath, data)
        await renameReplaceRemote(sftp, tempPath, target)
      } catch (err) {
        const peek = await sftpConnection.peekChannel(input.sessionId).catch(() => null)
        if (peek) {
          try {
            await unlinkRemote(peek, tempPath)
          } catch {
            // Temporary file may not have been created.
          }
        }
        throw err
      }
      const saved = await statRemote(sftp, target)
      return { status: 'saved', size: saved.size, mtime: saved.mtime * 1000 }
    })
  }

  private startBatch(sessionId: string, policy: ConflictPolicy): BatchState {
    const batch: BatchState = { id: randomUUID(), sessionId, policy, applyAll: null }
    this.batches.set(batch.id, batch)
    return batch
  }

  private getBatch(id: string): BatchState {
    return this.batches.get(id) ?? { id, sessionId: '', policy: 'ask', applyAll: null }
  }

  private createItem(
    sessionId: string,
    direction: TransferItem['direction'],
    kind: 'file' | 'directory',
    name: string,
    localPath: string,
    remotePath: string,
    size: number
  ): TransferItem {
    const now = Date.now()
    return {
      id: randomUUID(),
      sessionId,
      direction,
      kind,
      name,
      localPath,
      remotePath,
      size,
      transferred: 0,
      state: 'queued',
      speedBps: 0,
      etaSeconds: null,
      createdAt: now,
      updatedAt: now
    }
  }

  private enqueue(transfer: WorkingTransfer): void {
    this.transfers.set(transfer.item.id, transfer)
    this.queue.push(transfer.item.id)
    this.emitTransfer(transfer.item)
    this.pump()
  }

  private pump(): void {
    while (this.running < MAX_CONCURRENT_TRANSFERS && this.queue.length > 0) {
      const id = this.queue.shift()
      if (!id) break
      const transfer = this.transfers.get(id)
      if (!transfer || transfer.item.state !== 'queued') continue
      this.running += 1
      void this.runTransfer(transfer)
        .catch((err: unknown) => {
          this.setTransferState(transfer, 'failed', this.describeError(err))
        })
        .finally(() => {
          this.running -= 1
          this.pump()
        })
    }
  }

  private async runTransfer(transfer: WorkingTransfer): Promise<void> {
    const { item, controller } = transfer
    this.setTransferState(transfer, 'running')
    if (controller.signal.aborted) {
      this.setTransferState(transfer, transfer.disconnectReason ? 'failed' : 'cancelled', transfer.disconnectReason)
      return
    }
    await sftpConnection.withChannel(item.sessionId, async (sftp) => {
      if (item.kind === 'directory') await this.runDirectory(transfer, sftp)
      else await this.runFile(transfer, sftp)
    })
  }

  private async runDirectory(transfer: WorkingTransfer, sftp: SFTPWrapper): Promise<void> {
    const { item } = transfer
    try {
      if (item.direction === 'upload') {
        const existing = await statRemoteOptional(sftp, item.remotePath)
        if (existing && !existing.isDirectory) {
          const action = await this.askConflict(transfer, existing.size, existing.mtime ? existing.mtime * 1000 : null, 0)
          if (action === null || action === 'skip' || action === 'cancel') {
            this.setTransferState(transfer, action === 'cancel' ? 'cancelled' : 'skipped')
            return
          }
          if (action === 'rename') item.remotePath = await this.chooseRenamedRemote(sftp, item.remotePath)
        }
        await mkdirpRemote(sftp, item.remotePath)
        const entries = await fs.promises.readdir(item.localPath, { withFileTypes: true })
        for (const dirent of entries) {
          if (dirent.isSymbolicLink()) continue
          const childLocal = path.join(item.localPath, dirent.name)
          const childRemote = path.posix.join(item.remotePath, dirent.name)
          if (dirent.isDirectory()) {
            this.enqueueChild(transfer, 'upload', 'directory', dirent.name, childLocal, childRemote, 0)
          } else if (dirent.isFile()) {
            const stat = await fs.promises.stat(childLocal)
            this.enqueueChild(transfer, 'upload', 'file', dirent.name, childLocal, childRemote, stat.size)
          }
        }
      } else {
        const safeName = sanitizeLocalSegment(path.basename(item.localPath))
        const target = await this.resolveLocalTarget(transfer, path.dirname(item.localPath), safeName, 0, true)
        if (!target) {
          this.setTransferState(transfer, 'skipped')
          return
        }
        item.localPath = target
        await fs.promises.mkdir(target, { recursive: true })
        const entries = await readdirRemote(sftp, item.remotePath)
        for (const entry of entries) {
          if (!entry.filename || entry.filename === '.' || entry.filename === '..') continue
          if (entry.attrs.isSymlink) continue
          const childRemote = path.posix.join(item.remotePath, entry.filename)
          const childLocal = path.join(target, sanitizeLocalSegment(entry.filename))
          if (entry.attrs.isDirectory) {
            this.enqueueChild(transfer, 'download', 'directory', entry.filename, childLocal, childRemote, 0)
          } else if (entry.attrs.isFile) {
            this.enqueueChild(transfer, 'download', 'file', entry.filename, childLocal, childRemote, entry.attrs.size)
          }
        }
      }
      this.setTransferState(transfer, 'completed', undefined, 0)
    } catch (err) {
      await this.failTransfer(transfer, err)
    }
  }

  private enqueueChild(
    parent: WorkingTransfer,
    direction: TransferItem['direction'],
    kind: 'file' | 'directory',
    name: string,
    localPath: string,
    remotePath: string,
    size: number
  ): void {
    const item = this.createItem(parent.item.sessionId, direction, kind, name, localPath, remotePath, size)
    this.enqueue({ item, batchId: parent.batchId, controller: new AbortController() })
  }

  private async runFile(transfer: WorkingTransfer, sftp: SFTPWrapper): Promise<void> {
    const { item, controller } = transfer
    try {
      if (item.direction === 'upload') {
        const existing = await statRemoteOptional(sftp, item.remotePath)
        if (existing) {
          if (existing.isDirectory) {
            this.setTransferState(transfer, 'failed', '远端目标已存在同名目录')
            return
          }
          const action = await this.askConflict(
            transfer,
            existing.size,
            existing.mtime ? existing.mtime * 1000 : null,
            item.size
          )
          if (action === null || action === 'skip' || action === 'cancel') {
            this.setTransferState(transfer, action === 'cancel' ? 'cancelled' : 'skipped')
            return
          }
          if (action === 'rename') item.remotePath = await this.chooseRenamedRemote(sftp, item.remotePath)
        }
        const stat = await fs.promises.stat(item.localPath)
        item.size = stat.size
        await mkdirpRemote(sftp, remoteDirname(item.remotePath))
        transfer.tempRemotePath = `${item.remotePath}.${item.id}.part`
        await uploadFileToTemp(sftp, {
          localPath: item.localPath,
          remoteTempPath: transfer.tempRemotePath,
          size: item.size,
          signal: controller.signal,
          onBytes: (bytes) => this.addProgress(transfer, bytes)
        })
        if (controller.signal.aborted) throw new TransferAbortError()
        await renameReplaceRemote(sftp, transfer.tempRemotePath, item.remotePath)
        transfer.tempRemotePath = undefined
      } else {
        const safeName = sanitizeLocalSegment(path.basename(item.localPath))
        const target = await this.resolveLocalTarget(transfer, path.dirname(item.localPath), safeName, item.size, false)
        if (!target) {
          this.setTransferState(transfer, 'skipped')
          return
        }
        item.localPath = target
        await fs.promises.mkdir(path.dirname(target), { recursive: true })
        const base = path.basename(target)
        transfer.tempLocalPath = path.join(path.dirname(target), `.${base}.${item.id}.part`)
        const remoteStat = await statRemote(sftp, item.remotePath)
        item.size = remoteStat.size
        await downloadFileToTemp(sftp, {
          remotePath: item.remotePath,
          localTempPath: transfer.tempLocalPath,
          size: item.size,
          signal: controller.signal,
          onBytes: (bytes) => this.addProgress(transfer, bytes)
        })
        if (controller.signal.aborted) throw new TransferAbortError()
        await fs.promises.rename(transfer.tempLocalPath, target)
        transfer.tempLocalPath = undefined
      }
      this.setTransferState(transfer, 'completed', undefined, item.size)
    } catch (err) {
      await this.failTransfer(transfer, err)
    }
  }

  private async failTransfer(transfer: WorkingTransfer, err: unknown): Promise<void> {
    await this.cleanupTemp(transfer)
    if (transfer.disconnectReason) {
      this.setTransferState(transfer, 'failed', transfer.disconnectReason)
    } else if (transfer.controller.signal.aborted || err instanceof TransferAbortError) {
      this.setTransferState(transfer, 'cancelled')
    } else {
      this.setTransferState(transfer, 'failed', this.describeError(err))
    }
  }

  private async cleanupTemp(transfer: WorkingTransfer): Promise<void> {
    if (transfer.tempLocalPath) {
      try {
        await fs.promises.unlink(transfer.tempLocalPath)
      } catch {
        // Ignore cleanup failure.
      }
      transfer.tempLocalPath = undefined
    }
    if (transfer.tempRemotePath) {
      const tempRemote = transfer.tempRemotePath
      transfer.tempRemotePath = undefined
      const sftp = await sftpConnection.peekChannel(transfer.item.sessionId).catch(() => null)
      if (sftp) {
        try {
          await unlinkRemote(sftp, tempRemote)
        } catch {
          // Temp file may already be gone or the channel may be closed.
        }
      }
    }
  }

  private async askConflict(
    transfer: WorkingTransfer,
    existingSize: number,
    existingMtime: number | null,
    incomingSize: number
  ): Promise<ConflictChoice | null> {
    const batch = this.getBatch(transfer.batchId)
    if (batch.policy !== 'ask') return batch.policy
    if (batch.applyAll === 'cancel') return null
    if (batch.applyAll) return batch.applyAll

    const item = transfer.item
    const request: ConflictRequest = {
      requestId: randomUUID(),
      transferId: item.id,
      sessionId: item.sessionId,
      direction: item.direction,
      name: item.name,
      localPath: item.localPath,
      remotePath: item.remotePath,
      existingSize,
      existingMtime,
      incomingSize
    }
    const { promise, resolve } = Promise.withResolvers<ConflictChoice>()
    let settled = false
    const pending: PendingConflict = {
      request,
      batchId: transfer.batchId,
      resolve: (action) => {
        if (settled) return
        settled = true
        this.conflicts.delete(request.requestId)
        resolve(action)
      }
    }
    this.conflicts.set(request.requestId, pending)
    this.conflictQueue.push(request)
    this.emitConflict({ kind: 'open', request })
    const action = await promise
    this.conflictQueue = this.conflictQueue.filter((c) => c.requestId !== request.requestId)
    this.emitConflict({ kind: 'closed', requestId: request.requestId })
    return action === 'cancel' ? null : action
  }

  resolveConflict(requestId: unknown, action: unknown, applyAll?: unknown): boolean {
    if (typeof requestId !== 'string' || !requestId) throw new Error('无效的冲突请求 ID')
    if (action !== 'overwrite' && action !== 'skip' && action !== 'rename' && action !== 'cancel') {
      throw new Error('无效的冲突处理动作')
    }
    const pending = this.conflicts.get(requestId)
    if (!pending) return false
    const batch = this.getBatch(pending.batchId)
    if (applyAll === true) batch.applyAll = action === 'cancel' ? 'cancel' : action
    if (action === 'cancel' && applyAll === true) {
      for (const transfer of this.transfers.values()) {
        if (transfer.batchId !== pending.batchId) continue
        if (transfer.item.id === pending.request.transferId) continue
        if (transfer.item.state === 'queued') {
          this.queue = this.queue.filter((q) => q !== transfer.item.id)
          this.setTransferState(transfer, 'cancelled')
        } else if (transfer.item.state === 'running') {
          transfer.controller.abort()
        }
      }
    }
    pending.resolve(action)
    return true
  }

  private async resolveLocalTarget(
    transfer: WorkingTransfer,
    localDir: string,
    fileName: string,
    incomingSize: number,
    isDirectory: boolean
  ): Promise<string | null> {
    const base = localTargetPath(localDir, fileName)
    const existing = await this.statLocalOptional(base)
    if (!existing) return base
    if (isDirectory && existing.isDirectory) return base
    const action = await this.askConflict(transfer, existing.size, existing.mtime, incomingSize)
    if (action === null || action === 'skip' || action === 'cancel') return null
    if (action === 'overwrite') return base
    return this.chooseRenamedLocal(base)
  }

  private async chooseRenamedLocal(base: string): Promise<string> {
    const dir = path.dirname(base)
    const name = path.basename(base)
    for (let n = 1; n < 10_000; n++) {
      const candidate = path.join(dir, appendCounter(name, n))
      if (!(await this.statLocalOptional(candidate))) return candidate
    }
    throw new Error('无法找到可用的本地重命名目标')
  }

  private async chooseRenamedRemote(sftp: SFTPWrapper, base: string): Promise<string> {
    const dir = remoteDirname(base)
    const name = remoteBasename(base)
    for (let n = 1; n < 10_000; n++) {
      const candidate = path.posix.join(dir, appendCounter(name, n))
      if (!(await statRemoteOptional(sftp, candidate))) return candidate
    }
    throw new Error('无法找到可用的远端重命名目标')
  }

  private async statLocalOptional(
    target: string
  ): Promise<{ size: number; mtime: number | null; isDirectory: boolean } | null> {
    try {
      const stat = await fs.promises.stat(target)
      return { size: stat.size, mtime: Math.floor(stat.mtimeMs), isDirectory: stat.isDirectory() }
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null
      throw err
    }
  }

  private addProgress(transfer: WorkingTransfer, bytes: number): void {
    const item = transfer.item
    item.transferred += bytes
    const now = Date.now()
    if (now - item.updatedAt >= PROGRESS_INTERVAL_MS) {
      const elapsed = Math.max(1, now - item.updatedAt)
      item.speedBps = Math.round((bytes / elapsed) * 1000)
      item.updatedAt = now
      item.etaSeconds =
        item.size > 0 && item.speedBps > 0
          ? Math.max(0, Math.ceil((item.size - item.transferred) / item.speedBps))
          : null
      this.emitTransfer(item)
    }
  }

  private describeError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err ?? '未知错误')
    if (err && typeof err === 'object' && 'code' in err) {
      const code = err.code
      if (code === 3) return '权限不足'
      if (code === 2) return '文件或目录不存在'
    }
    if (isSftpMissing(err)) return '文件或目录不存在'
    if (/permission denied/i.test(message)) return '权限不足'
    if (/no response from server|not connected|channel/i.test(message)) return 'SFTP 通道已断开'
    if (/ENOSPC/i.test(message)) return '本地磁盘空间不足'
    return message || '未知错误'
  }

  private setTransferState(
    transfer: WorkingTransfer,
    state: TransferItem['state'],
    error?: string,
    transferred?: number
  ): void {
    transfer.item.state = state
    transfer.item.error = error
    if (transferred !== undefined) transfer.item.transferred = transferred
    transfer.item.updatedAt = Date.now()
    if (state !== 'running') {
      transfer.item.speedBps = 0
      transfer.item.etaSeconds = state === 'completed' ? 0 : null
    }
    this.emitTransfer(transfer.item)
    this.pruneFinished()
  }

  private emitTransfer(item: TransferItem): void {
    this.emit('transfer', { ...item })
  }

  private emitConflict(event: SftpConflictEvent): void {
    this.emit('conflict', event)
  }

  private pruneFinished(): void {
    const finished = [...this.transfers.values()].filter(
      (t) => t.item.state !== 'running' && t.item.state !== 'queued'
    )
    while (finished.length > MAX_RETAINED_FINISHED) {
      const oldest = finished.shift()
      if (oldest) this.transfers.delete(oldest.item.id)
    }
  }

  snapshot(): SftpStateSnapshot {
    return {
      transfers: [...this.transfers.values()].map((t) => ({ ...t.item })),
      conflicts: this.conflictQueue.map((c) => ({ ...c }))
    }
  }

  /** Number of queued or running SFTP transfer items, optionally limited to some sessions. */
  activeTransferCount(sessionIds?: readonly string[]): number {
    let count = 0
    for (const transfer of this.transfers.values()) {
      if (transfer.item.state !== 'queued' && transfer.item.state !== 'running') continue
      if (sessionIds && !sessionIds.includes(transfer.item.sessionId)) continue
      count += 1
    }
    return count
  }

  cancelTransfer(id: unknown): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new Error('无效的传输 ID')
    const transfer = this.transfers.get(id.trim())
    if (!transfer) return false
    if (transfer.item.state === 'queued') {
      transfer.controller.abort()
      this.queue = this.queue.filter((q) => q !== transfer.item.id)
      this.setTransferState(transfer, 'cancelled')
      return true
    }
    if (transfer.item.state === 'running') {
      transfer.controller.abort()
      return true
    }
    return false
  }

  retryTransfer(id: unknown): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new Error('无效的传输 ID')
    const transfer = this.transfers.get(id.trim())
    if (!transfer) return false
    if (transfer.item.state !== 'failed' && transfer.item.state !== 'cancelled') return false
    transfer.item.transferred = 0
    transfer.item.error = undefined
    transfer.item.speedBps = 0
    transfer.item.etaSeconds = null
    transfer.disconnectReason = undefined
    transfer.controller = new AbortController()
    this.queue.push(transfer.item.id)
    this.setTransferState(transfer, 'queued')
    this.pump()
    return true
  }

  clearFinished(): boolean {
    for (const transfer of this.transfers.values()) {
      const state = transfer.item.state
      if (state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'skipped') {
        this.transfers.delete(transfer.item.id)
      }
    }
    return true
  }

  /** Called by the pool hook when a session's SSH connection drops. */
  handleSessionDisconnected(sessionId: string, message: string): void {
    for (const conflict of [...this.conflicts.values()]) {
      if (conflict.request.sessionId === sessionId) conflict.resolve('cancel')
    }
    for (const batch of [...this.batches.values()]) {
      if (batch.sessionId === sessionId) this.batches.delete(batch.id)
    }
    for (const transfer of this.transfers.values()) {
      if (transfer.item.sessionId !== sessionId) continue
      const state = transfer.item.state
      if (state === 'queued') {
        this.queue = this.queue.filter((q) => q !== transfer.item.id)
        transfer.disconnectReason = message
        this.setTransferState(transfer, 'failed', message)
      } else if (state === 'running') {
        transfer.disconnectReason = message
        transfer.controller.abort()
      }
    }
  }
}

export const sftpManager = new SftpManager()

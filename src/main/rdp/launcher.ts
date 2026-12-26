import { spawn } from 'child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeFileSync } from 'fs'
import { isAbsolute, join } from 'path'
import { randomBytes } from 'crypto'
import type { RdpLaunchInput, RdpLaunchResult, RdpOptions, SessionRecord } from '@shared/types'
import {
  RDP_FILE_NAME_PATTERN,
  buildRdpFileContent,
  formatRdpTarget,
  normalizeRdpOptions,
  validateRdpHost,
  validateRdpUsername
} from '../../shared/rdp.ts'

export interface RdpChildLike {
  once(event: string, listener: (...args: unknown[]) => void): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  unref?(): void
  kill?(): void
}

export interface RdpLauncherDeps {
  getSession: (sessionId: string) => SessionRecord | null
  confirmDrives: (target: string, drives: readonly string[]) => Promise<'share' | 'no-share' | 'cancel'>
  baseDir: () => string
  findClient: () => string | null
  spawnProcess: (
    file: string,
    args: string[],
    options: { detached: boolean; stdio: 'ignore'; shell: false }
  ) => RdpChildLike
  touchLastUsed?: (sessionId: string) => void
  now?: () => number
  readGraceMs?: number
  startTimeoutMs?: number
  staleMs?: number
}

interface RdpTempCleanup {
  cleanup: () => void
  schedule: (delayMs: number) => void
}

const DEFAULT_READ_GRACE_MS = 30_000
const DEFAULT_START_TIMEOUT_MS = 10_000
const DEFAULT_STALE_MS = 5 * 60_000

function parseLaunchPayload(payload: unknown): RdpLaunchInput {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('无效的 RDP 启动参数')
  }
  const o = payload as Record<string, unknown>
  for (const key of Object.keys(o)) {
    if (key !== 'sessionId') {
      throw new Error('无效的 RDP 启动参数')
    }
  }
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : ''
  if (!sessionId || sessionId.length > 128) throw new Error('缺少会话 ID')
  return { sessionId }
}

function isTempDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return Boolean(stat?.isDirectory() && !stat.isSymbolicLink())
}

/**
 * M5-A RDP launcher. Pure option validation and file serialization live in
 * @shared/rdp; this service handles main-process confirmation, temp file
 * lifecycle and the injected process spawner.
 */
export class RdpLauncherService {
  private readonly deps: RdpLauncherDeps
  private readonly launching = new Set<string>()
  private readonly readGraceMs: number
  private readonly startTimeoutMs: number
  private readonly staleMs: number

  constructor(deps: RdpLauncherDeps) {
    this.deps = deps
    this.readGraceMs = deps.readGraceMs ?? DEFAULT_READ_GRACE_MS
    this.startTimeoutMs = deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    this.staleMs = deps.staleMs ?? DEFAULT_STALE_MS
    this.cleanupStale(deps.baseDir())
  }

  private readPlan(sessionId: string) {
    const session = this.deps.getSession(sessionId)
    if (!session) throw new Error('会话不存在')
    if (session.type !== 'rdp') throw new Error('该会话不是 RDP 会话')
    if (session.rdpOptionsCorrupted) {
      throw new Error('RDP 显示或共享配置已损坏，请重新编辑会话')
    }

    const host = validateRdpHost(session.host)
    const port = session.port
    const target = formatRdpTarget(host, port)
    const username = validateRdpUsername(session.username)
    const options = normalizeRdpOptions(session.rdpOptions)
    return { host, port, username, options, target }
  }

  async launch(payload: unknown): Promise<RdpLaunchResult> {
    const { sessionId } = parseLaunchPayload(payload)
    if (this.launching.has(sessionId)) throw new Error('正在启动远程桌面，请稍候')
    this.launching.add(sessionId)
    try {
      const plan = this.readPlan(sessionId)
      const { host, port, username, options, target } = plan
      if (options.drives.length > 0) {
        const choice = await this.deps.confirmDrives(target, options.drives)
        if (choice !== 'share' && choice !== 'no-share') return { status: 'cancelled' }
        // A selection applies only to this exact plan, never a later edit or another request.
        if (JSON.stringify(this.readPlan(sessionId)) !== JSON.stringify(plan)) {
          throw new Error('会话配置已变化，请重新确认共享设置')
        }
        if (choice === 'no-share') {
          options.drives = []
          options.clipboard = false
        }
      }
      await this.launchWithOptions(sessionId, host, port, username, options)
      return { status: 'launched', target }
    } finally {
      this.launching.delete(sessionId)
    }
  }

  private cleanupStale(baseDir: string): void {
    const now = this.deps.now ? this.deps.now() : Date.now()
    let names: string[]
    try {
      if (!isTempDirectory(baseDir)) return
      names = readdirSync(baseDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!RDP_FILE_NAME_PATTERN.test(name)) continue
      const fullPath = join(baseDir, name)
      try {
        const stat = lstatSync(fullPath)
        if (stat.isSymbolicLink() || !stat.isFile()) continue
        if (now - stat.mtimeMs > this.staleMs) {
          unlinkSync(fullPath)
        }
      } catch {
        // Stale cleanup is best-effort and never scans outside the app directory.
      }
    }
  }

  private createCleanup(baseDir: string, filePath: string): RdpTempCleanup {
    let cleaned = false
    let timer: NodeJS.Timeout | undefined
    const cleanup = (): void => {
      if (cleaned) return
      try {
        if (!isTempDirectory(baseDir)) return
        const stat = lstatSync(filePath, { throwIfNoEntry: false })
        if (stat?.isFile() && !stat.isSymbolicLink()) unlinkSync(filePath)
        cleaned = true
        clearTimeout(timer)
      } catch {
        // A client can still hold the file open. A later close or stale sweep can retry.
      }
    }
    const schedule = (delayMs: number): void => {
      if (cleaned || timer) return
      timer = setTimeout(cleanup, delayMs)
      timer.unref?.()
    }
    return { cleanup, schedule }
  }

  private async launchWithOptions(
    sessionId: string,
    host: string,
    port: number,
    username: string,
    options: RdpOptions
  ): Promise<void> {
    const client = this.deps.findClient()
    if (!client) throw new Error('未找到系统远程桌面程序 mstsc.exe')
    const baseDir = this.deps.baseDir()
    try {
      mkdirSync(baseDir, { recursive: true, mode: 0o700 })
      if (!isTempDirectory(baseDir)) throw new Error('Invalid temp directory')
    } catch {
      throw new Error('创建远程桌面临时目录失败')
    }
    this.cleanupStale(baseDir)

    const content = buildRdpFileContent({ host, port, username, options })
    const fileName = `rt-${randomBytes(16).toString('hex')}.rdp`
    const filePath = join(baseDir, fileName)
    // UTF-16LE with BOM and CRLF content lets mstsc read non-ASCII usernames.
    const encoded = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')])
    const cleanup = this.createCleanup(baseDir, filePath)
    let fd: number | undefined
    try {
      fd = openSync(filePath, 'wx', 0o600)
      try {
        writeFileSync(fd, encoded)
      } finally {
        closeSync(fd)
      }
    } catch {
      if (fd !== undefined) cleanup.cleanup()
      throw new Error('写入远程桌面临时配置失败')
    }

    const targetArg = `/v:${formatRdpTarget(host, port)}`
    await this.spawnAndWait(client, [filePath, targetArg], cleanup)

    if (this.deps.touchLastUsed) {
      try {
        this.deps.touchLastUsed(sessionId)
      } catch {
        // Recording last-used time must never turn a successful launch into a failure.
      }
    }
  }

  private spawnAndWait(
    clientPath: string,
    args: string[],
    temp: RdpTempCleanup
  ): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    let child: RdpChildLike
    try {
      child = this.deps.spawnProcess(clientPath, args, {
        detached: true,
        stdio: 'ignore',
        shell: false
      })
    } catch {
      temp.cleanup()
      reject(new Error('启动远程桌面失败'))
      return promise
    }

    let settled = false
    const startTimer = setTimeout(() => {
      settled = true
      temp.cleanup()
      reject(new Error('启动远程桌面超时'))
      try {
        child.kill?.()
      } catch {
        // Only a child still awaiting spawn is subject to the startup timeout.
      }
    }, this.startTimeoutMs)

    child.once('spawn', () => {
      if (settled) return
      settled = true
      clearTimeout(startTimer)
      try {
        child.unref?.()
      } catch {
        // Detaching is best-effort.
      }
      temp.schedule(this.readGraceMs)
      resolve()
    })
    const onEnd = (): void => {
      temp.cleanup()
      if (settled) return
      settled = true
      clearTimeout(startTimer)
      reject(new Error('启动远程桌面失败'))
    }
    child.once('error', onEnd)
    child.once('exit', onEnd)
    child.once('close', onEnd)
    return promise
  }
}

export type SystemRdpLauncherOptions = Pick<
  RdpLauncherDeps, 'getSession' | 'confirmDrives' | 'touchLastUsed' | 'baseDir'
>

/** Production launcher wired to the real System32 mstsc.exe without any shell. */
export function createSystemRdpLauncher(options: SystemRdpLauncherOptions): RdpLauncherService {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const mstscPath = join(systemRoot, 'System32', 'mstsc.exe')
  return new RdpLauncherService({
    ...options,
    findClient: () => (isAbsolute(mstscPath) && existsSync(mstscPath) ? mstscPath : null),
    spawnProcess: (file, args, spawnOptions) =>
      spawn(file, args, { ...spawnOptions, windowsHide: false }) as unknown as RdpChildLike
  })
}

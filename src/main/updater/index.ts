import type {
  AppSettings,
  AppSettingsPatch,
  CloseAction,
  UpdateMode,
  UpdatePhase,
  UpdateProgress,
  UpdateStateSnapshot
} from '../../shared/types'

/**
 * Single source of truth for the GitHub Releases repository used by the
 * in-app updater. Keep these values in sync with electron-builder.yml
 * (`publish.owner` / `publish.repo`).
 */
export const GITHUB_OWNER = 'dwdw530'
export const GITHUB_REPO = 'remote-terminal'
export const RELEASE_CONFIG = { owner: GITHUB_OWNER, repo: GITHUB_REPO }

export const UPDATE_STARTUP_DELAY_MS = 5000
const PROGRESS_THROTTLE_MS = 150
const INSTALL_FALLBACK_MS = 10_000
const RELEASE_NOTES_MAX_LENGTH = 4000

export interface UpdaterReleaseInfo {
  version: string
  releaseNotes?: unknown
  releaseDate?: string
}

export interface UpdaterProgressInfo {
  percent?: number
  transferred?: number
  total?: number
  bytesPerSecond?: number
}

export interface UpdaterAdapter {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: string, listener: (...args: any[]) => void): unknown
}

export interface LatestReleaseInfo {
  version: string
  releaseNotes: string | null
  releaseUrl: string | null
  tagName?: string | null
}

export interface UpdaterDependencies {
  isPackaged: boolean
  /** True when process.env.PORTABLE_EXECUTABLE_DIR is set. */
  portable: boolean
  currentVersion: string
  owner?: string
  repo?: string
  updater: UpdaterAdapter | null
  getSettings: () => AppSettings
  updateSettings: (patch: AppSettingsPatch) => AppSettings
  setQuitting: (value: boolean) => void
  destroyTray: () => void
  ensureTray: () => void
  getCloseAction: () => CloseAction
  fetchLatestRelease?: (owner: string, repo: string) => Promise<LatestReleaseInfo>
  /** Optional localization hook applied to controller-produced error text. */
  translate?: (message: string) => string
}

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim()
  return !trimmed || trimmed.includes('__GITHUB_')
}

export function isReleaseRepoConfigured(owner: string, repo: string): boolean {
  if (isPlaceholderValue(owner) || isPlaceholderValue(repo)) return false
  return /^[A-Za-z0-9_.-]+$/.test(owner.trim()) && /^[A-Za-z0-9_.-]+$/.test(repo.trim())
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function resolveUpdateMode(input: { isPackaged: boolean; portable: boolean }): UpdateMode {
  if (!input.isPackaged) return 'dev'
  return input.portable ? 'portable' : 'nsis'
}

/** Builds the base releases page or a tag-specific release page URL. */
export function buildReleasePageUrl(
  owner: string,
  repo: string,
  tag?: string | null
): string | null {
  if (!isReleaseRepoConfigured(owner, repo)) return null
  const base = `https://github.com/${owner.trim()}/${repo.trim()}/releases`
  const cleanTag = typeof tag === 'string' ? tag.trim() : ''
  if (!cleanTag || /\s/.test(cleanTag)) return base
  return `${base}/tag/${encodeURIComponent(cleanTag)}`
}

/** Only allows release pages belonging to the configured owner/repo. */
export function isAllowedReleaseUrl(url: string, owner: string, repo: string): boolean {
  if (typeof url !== 'string' || !url) return false
  if (!isReleaseRepoConfigured(owner, repo)) return false
  const pattern = new RegExp(
    '^https://github\\.com/' +
      escapeRegExp(owner.trim()) +
      '/' +
      escapeRegExp(repo.trim()) +
      '/releases(?:/tag/([^/\\s?#]+))?$'
  )
  const match = pattern.exec(url)
  if (!match) return false
  const tag = match[1]
  if (tag === undefined) return true
  if (tag === '.' || tag === '..' || tag.includes('..')) return false
  if (/%2f|%5c/i.test(tag)) return false
  try {
    const decoded = decodeURIComponent(tag)
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    ) {
      return false
    }
  } catch {
    return false
  }
  return true
}

/** Converts HTML / array release notes from electron-updater into safe plain text. */
export function sanitizeReleaseNotes(input: unknown): string | null {
  const chunks: string[] = []
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return
    if (typeof value === 'string') {
      chunks.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      if (typeof obj.note === 'string') {
        chunks.push(obj.note)
      } else if (obj.note !== undefined && obj.note !== null) {
        visit(obj.note)
      } else if (typeof obj.releaseNotes === 'string') {
        chunks.push(obj.releaseNotes)
      }
    }
  }
  visit(input)
  if (chunks.length === 0) return null
  let text = chunks.join('\n')
  text = text.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
  text = text.replace(/<[^>]*>/g, '')
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!text) return null
  return text.length > RELEASE_NOTES_MAX_LENGTH ? text.slice(0, RELEASE_NOTES_MAX_LENGTH) : text
}

function parseVersion(value: string): { nums: number[]; pre: string } {
  const clean = value.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const dashIndex = clean.indexOf('-')
  const core = dashIndex >= 0 ? clean.slice(0, dashIndex) : clean
  const pre = dashIndex >= 0 ? clean.slice(dashIndex + 1) : ''
  const nums = core.split('.').map((part) => {
    const parsed = Number.parseInt(part, 10)
    return Number.isFinite(parsed) ? parsed : 0
  })
  while (nums.length < 3) nums.push(0)
  return { nums, pre }
}

/** Returns positive when a > b, negative when a < b, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const av = parseVersion(a)
  const bv = parseVersion(b)
  for (let i = 0; i < Math.max(av.nums.length, bv.nums.length); i += 1) {
    const diff = (av.nums[i] ?? 0) - (bv.nums[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (av.pre === bv.pre) return 0
  if (!av.pre) return 1
  if (!bv.pre) return -1
  return av.pre > bv.pre ? 1 : -1
}

/** Read-only GitHub Releases latest API lookup used by the portable edition. */
export async function fetchGithubLatestRelease(
  owner: string,
  repo: string
): Promise<LatestReleaseInfo> {
  if (!isReleaseRepoConfigured(owner, repo)) throw new Error('尚未配置发布仓库')
  const url = `https://api.github.com/repos/${encodeURIComponent(owner.trim())}/${encodeURIComponent(repo.trim())}/releases/latest`
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Remote-Terminal-Updater'
    }
  })
  if (!res.ok) throw new Error(`获取最新版本失败 (HTTP ${res.status})`)
  const data = (await res.json()) as Record<string, unknown>
  const tagName = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
  if (!tagName) throw new Error('获取最新版本失败')
  const version = tagName.replace(/^v/i, '')
  const htmlUrl = typeof data.html_url === 'string' ? data.html_url : ''
  const releaseNotes = sanitizeReleaseNotes(typeof data.body === 'string' ? data.body : null)
  const releaseUrl = isAllowedReleaseUrl(htmlUrl, owner, repo)
    ? htmlUrl
    : buildReleasePageUrl(owner, repo, tagName)
  return { version, releaseNotes, releaseUrl, tagName }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybe = timer as unknown as { unref?: () => void }
  if (typeof maybe.unref === 'function') maybe.unref()
}

function toErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err.trim()) return err.trim()
  return fallback
}

type StateListener = (state: UpdateStateSnapshot) => void

export class UpdateController {
  private readonly deps: UpdaterDependencies
  private readonly owner: string
  private readonly repo: string
  private readonly updater: UpdaterAdapter | null
  private state: UpdateStateSnapshot
  private listeners = new Set<StateListener>()
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private progressTimer: ReturnType<typeof setTimeout> | null = null
  private installFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private lastProgressEmit = 0
  private phaseBeforeCheck: UpdatePhase = 'idle'

  constructor(deps: UpdaterDependencies) {
    this.deps = deps
    this.owner = deps.owner ?? GITHUB_OWNER
    this.repo = deps.repo ?? GITHUB_REPO
    this.updater = deps.updater
    const mode = resolveUpdateMode({ isPackaged: deps.isPackaged, portable: deps.portable })
    const configured = isReleaseRepoConfigured(this.owner, this.repo)
    this.state = {
      mode,
      phase: mode === 'dev' || !configured ? 'unsupported' : 'idle',
      currentVersion: deps.currentVersion,
      availableVersion: null,
      releaseNotes: null,
      releaseUrl: null,
      progress: null,
      error: null,
      lastCheckedAt: null,
      silent: false
    }
    if (this.updater) {
      this.updater.autoDownload = false
      this.updater.autoInstallOnAppQuit = false
      this.bindUpdaterEvents()
    }
  }

  private bindUpdaterEvents(): void {
    const updater = this.updater
    if (!updater) return
    updater.on('update-available', (info: UpdaterReleaseInfo) => {
      this.handleUpdateAvailable(info)
    })
    updater.on('update-not-available', () => {
      this.handleUpdateNotAvailable()
    })
    updater.on('error', (err: unknown) => {
      this.handleUpdaterError(err)
    })
    updater.on('download-progress', (info: UpdaterProgressInfo) => {
      this.handleDownloadProgress(info)
    })
    updater.on('update-downloaded', (info: UpdaterReleaseInfo) => {
      this.handleUpdateDownloaded(info)
    })
  }

  getState(): UpdateStateSnapshot {
    const progress: UpdateProgress | null = this.state.progress ? { ...this.state.progress } : null
    return { ...this.state, progress }
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitState(): void {
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Listener failures must never break the update state machine.
      }
    }
  }

  private setState(patch: Partial<UpdateStateSnapshot>, emit = true): void {
    this.state = { ...this.state, ...patch }
    if (emit) this.emitState()
  }

  private translate(message: string): string {
    if (!this.deps.translate) return message
    try {
      return this.deps.translate(message)
    } catch {
      return message
    }
  }

  private makeError(message: string): Error {
    return new Error(this.translate(message))
  }

  /** Schedules the silent startup update check 5 seconds after application ready. */
  start(): void {
    if (this.startupTimer) return
    if (this.state.phase === 'unsupported') return
    let settings: AppSettings
    try {
      settings = this.deps.getSettings()
    } catch {
      return
    }
    if (!settings.autoCheckUpdates) return
    const timer = setTimeout(() => {
      this.startupTimer = null
      try {
        if (!this.deps.getSettings().autoCheckUpdates) return
      } catch {
        // Fall through and check when settings cannot be read.
      }
      void this.checkForUpdates(true).catch(() => {
        // Silent startup failures are already handled without surfacing errors.
      })
    }, UPDATE_STARTUP_DELAY_MS)
    unrefTimer(timer)
    this.startupTimer = timer
  }

  dispose(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.progressTimer) {
      clearTimeout(this.progressTimer)
      this.progressTimer = null
    }
    if (this.installFallbackTimer) {
      clearTimeout(this.installFallbackTimer)
      this.installFallbackTimer = null
    }
    this.listeners.clear()
  }

  async checkForUpdates(silent = false): Promise<UpdateStateSnapshot> {
    if (this.state.phase === 'unsupported') return this.getState()
    if (
      this.state.phase === 'checking' ||
      this.state.phase === 'downloading' ||
      this.state.phase === 'downloaded' ||
      this.state.phase === 'installing'
    ) {
      return this.getState()
    }
    const previousPhase = this.state.phase
    this.phaseBeforeCheck = previousPhase
    this.setState({
      phase: 'checking',
      silent,
      error: null,
      progress: null
    })

    if (this.state.mode === 'portable') {
      return this.checkPortable(silent, previousPhase)
    }

    const updater = this.updater
    if (!updater) {
      this.handleCheckFailure('当前版本不支持自动更新', silent, previousPhase)
      return this.getState()
    }
    updater.autoDownload = false
    try {
      const result = await updater.checkForUpdates()
      if ((this.state.phase as UpdatePhase) === 'checking') {
        const checkResult = result as {
          isUpdateAvailable?: boolean
          updateInfo?: UpdaterReleaseInfo
        } | null
        const maybeInfo = checkResult?.updateInfo
        if (
          checkResult?.isUpdateAvailable === true &&
          maybeInfo &&
          typeof maybeInfo.version === 'string' &&
          maybeInfo.version &&
          compareVersions(maybeInfo.version, this.state.currentVersion) > 0
        ) {
          this.handleUpdateAvailable(maybeInfo)
        } else {
          this.handleUpdateNotAvailable()
        }
      }
    } catch (err) {
      if ((this.state.phase as UpdatePhase) === 'checking') {
        this.handleCheckFailure(toErrorMessage(err, '更新检查失败'), silent, previousPhase)
      }
    }
    return this.getState()
  }

  private async checkPortable(
    silent: boolean,
    previousPhase: UpdatePhase
  ): Promise<UpdateStateSnapshot> {
    const fetcher = this.deps.fetchLatestRelease ?? fetchGithubLatestRelease
    try {
      if (!isReleaseRepoConfigured(this.owner, this.repo)) {
        throw new Error('尚未配置发布仓库')
      }
      const latest = await fetcher(this.owner, this.repo)
      if (!latest || !latest.version) throw new Error('获取最新版本失败')
      const now = Date.now()
      if (compareVersions(latest.version, this.state.currentVersion) > 0) {
        const releaseUrl =
          latest.releaseUrl && isAllowedReleaseUrl(latest.releaseUrl, this.owner, this.repo)
            ? latest.releaseUrl
            : buildReleasePageUrl(
                this.owner,
                this.repo,
                latest.tagName || (latest.version.startsWith('v') ? latest.version : `v${latest.version}`)
              )
        this.setState({
          phase: 'available',
          availableVersion: latest.version,
          releaseNotes: sanitizeReleaseNotes(latest.releaseNotes),
          releaseUrl,
          progress: null,
          error: null,
          lastCheckedAt: now,
          silent
        })
      } else {
        this.setState({
          phase: 'not-available',
          availableVersion: null,
          releaseNotes: null,
          releaseUrl: null,
          progress: null,
          error: null,
          lastCheckedAt: now,
          silent
        })
      }
    } catch (err) {
      this.handleCheckFailure(toErrorMessage(err, '更新检查失败'), silent, previousPhase)
    }
    return this.getState()
  }

  private handleCheckFailure(
    message: string,
    silent: boolean,
    previousPhase: UpdatePhase
  ): void {
    const now = Date.now()
    if (silent) {
      const fallback: UpdatePhase =
        previousPhase === 'checking' || previousPhase === 'unsupported' ? 'idle' : previousPhase
      this.setState({
        phase: fallback,
        error: null,
        progress: null,
        lastCheckedAt: now,
        silent: true
      })
      return
    }
    this.setState({
      phase: 'error',
      error: this.translate(message),
      progress: null,
      lastCheckedAt: now,
      silent: false
    })
  }

  private handleUpdaterError(err: unknown): void {
    const message = toErrorMessage(err, '更新检查失败')
    if (this.state.phase === 'checking') {
      if (this.state.silent) {
        const fallback: UpdatePhase =
          this.phaseBeforeCheck === 'checking' ? 'idle' : this.phaseBeforeCheck
        this.setState({
          phase: fallback,
          error: null,
          progress: null,
          lastCheckedAt: Date.now(),
          silent: true
        })
        return
      }
      this.setState({
        phase: 'error',
        error: this.translate(message),
        progress: null,
        lastCheckedAt: Date.now(),
        silent: false
      })
      return
    }
    if (this.state.phase === 'downloading') {
      this.setState({
        phase: 'error',
        error: this.translate(message),
        progress: null,
        lastCheckedAt: Date.now()
      })
      return
    }
    if (this.state.phase === 'installing' || this.state.phase === 'downloaded') return
    if (this.state.silent) {
      this.setState({ error: null })
      return
    }
    this.setState({
      phase: 'error',
      error: this.translate(message),
      lastCheckedAt: Date.now()
    })
  }

  private handleUpdateAvailable(info: UpdaterReleaseInfo): void {
    if (this.state.mode !== 'nsis') return
    if (
      this.state.phase === 'downloading' ||
      this.state.phase === 'downloaded' ||
      this.state.phase === 'installing'
    ) {
      return
    }
    const version = typeof info?.version === 'string' ? info.version.trim() : ''
    if (!version) return
    const releaseNotes = sanitizeReleaseNotes(info?.releaseNotes)
    const releaseUrl = buildReleasePageUrl(
      this.owner,
      this.repo,
      version.startsWith('v') ? version : `v${version}`
    )
    let settings: AppSettings | null = null
    try {
      settings = this.deps.getSettings()
    } catch {
      settings = null
    }
    const shouldAutoDownload =
      Boolean(settings?.autoDownloadUpdates) &&
      version !== (settings?.ignoredUpdateVersion ?? null)

    this.setState(
      {
        phase: shouldAutoDownload ? 'downloading' : 'available',
        availableVersion: version,
        releaseNotes,
        releaseUrl,
        progress: shouldAutoDownload
          ? { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 }
          : null,
        error: null,
        lastCheckedAt: Date.now()
      },
      true
    )
    if (shouldAutoDownload) {
      void this.startDownload()
    }
  }

  private handleUpdateNotAvailable(): void {
    if (
      this.state.phase === 'downloading' ||
      this.state.phase === 'downloaded' ||
      this.state.phase === 'installing'
    ) {
      return
    }
    this.setState({
      phase: 'not-available',
      availableVersion: null,
      releaseNotes: null,
      releaseUrl: null,
      progress: null,
      error: null,
      lastCheckedAt: Date.now()
    })
  }

  private handleDownloadProgress(info: UpdaterProgressInfo): void {
    if (this.state.phase !== 'downloading') return
    const percentRaw = Number(info?.percent)
    const percent = Number.isFinite(percentRaw) ? Math.min(100, Math.max(0, percentRaw)) : 0
    const transferred = Number.isFinite(Number(info?.transferred)) ? Number(info?.transferred) : 0
    const total = Number.isFinite(Number(info?.total)) ? Number(info?.total) : 0
    const bytesPerSecond = Number.isFinite(Number(info?.bytesPerSecond))
      ? Number(info?.bytesPerSecond)
      : 0
    this.state = {
      ...this.state,
      progress: { percent, transferred, total, bytesPerSecond }
    }
    const now = Date.now()
    const elapsed = now - this.lastProgressEmit
    const immediate = this.lastProgressEmit === 0 || percent >= 100 || elapsed >= PROGRESS_THROTTLE_MS
    if (immediate) {
      if (this.progressTimer) {
        clearTimeout(this.progressTimer)
        this.progressTimer = null
      }
      this.lastProgressEmit = now
      this.emitState()
      return
    }
    if (!this.progressTimer) {
      const timer = setTimeout(() => {
        this.progressTimer = null
        this.lastProgressEmit = Date.now()
        if (this.state.phase === 'downloading') this.emitState()
      }, PROGRESS_THROTTLE_MS - elapsed)
      unrefTimer(timer)
      this.progressTimer = timer
    }
  }

  private handleUpdateDownloaded(info: UpdaterReleaseInfo): void {
    if (this.state.phase === 'installing') return
    if (this.progressTimer) {
      clearTimeout(this.progressTimer)
      this.progressTimer = null
    }
    const version =
      (typeof info?.version === 'string' && info.version.trim()) || this.state.availableVersion
    const progress = this.state.progress
      ? { ...this.state.progress, percent: 100 }
      : { percent: 100, transferred: 0, total: 0, bytesPerSecond: 0 }
    this.setState({
      phase: 'downloaded',
      availableVersion: version ?? this.state.availableVersion,
      releaseNotes: info?.releaseNotes
        ? sanitizeReleaseNotes(info.releaseNotes) ?? this.state.releaseNotes
        : this.state.releaseNotes,
      progress,
      error: null,
      lastCheckedAt: this.state.lastCheckedAt ?? Date.now()
    })
  }

  private async startDownload(): Promise<void> {
    const updater = this.updater
    if (!updater) {
      this.setState({ phase: 'error', error: this.translate('当前版本不支持自动更新'), progress: null })
      return
    }
    updater.autoDownload = false
    try {
      await updater.downloadUpdate()
    } catch (err) {
      if (this.state.phase === 'downloading') {
        this.setState({
          phase: 'error',
          error: this.translate(toErrorMessage(err, '下载更新失败')),
          progress: null,
          lastCheckedAt: Date.now()
        })
      }
    }
  }

  async downloadUpdate(): Promise<UpdateStateSnapshot> {
    if (
      this.state.phase === 'downloading' ||
      this.state.phase === 'downloaded' ||
      this.state.phase === 'installing'
    ) {
      return this.getState()
    }
    if (this.state.phase === 'unsupported' || this.state.mode !== 'nsis') {
      throw this.makeError('当前版本不支持自动下载更新')
    }
    if (this.state.phase === 'checking') {
      throw this.makeError('请等待更新检查完成')
    }
    if (!this.state.availableVersion) {
      throw this.makeError('当前没有可下载的更新版本')
    }
    if (!this.updater) {
      throw this.makeError('当前版本不支持自动更新')
    }
    this.setState({
      phase: 'downloading',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
      error: null
    })
    void this.startDownload()
    return this.getState()
  }

  ignoreVersion(version: string | null): AppSettings {
    let normalized: string | null = null
    if (version !== null) {
      if (typeof version !== 'string') throw this.makeError('无效的版本号')
      const trimmed = version.trim()
      if (!trimmed || trimmed.length > 64) throw this.makeError('无效的版本号')
      normalized = trimmed
    }
    return this.deps.updateSettings({ ignoredUpdateVersion: normalized })
  }

  /** Returns the whitelisted release page URL for the current update state. */
  resolveReleasePageUrl(): string {
    const current = this.state.releaseUrl
    if (current && isAllowedReleaseUrl(current, this.owner, this.repo)) {
      return current
    }
    const base = buildReleasePageUrl(this.owner, this.repo)
    if (!base) throw this.makeError('尚未配置发布仓库')
    return base
  }

  installUpdate(): void {
    if (this.state.mode !== 'nsis' || this.state.phase !== 'downloaded') {
      throw this.makeError('只能安装已下载完成的更新')
    }
    const updater = this.updater
    if (!updater) throw this.makeError('当前版本不支持自动安装更新')
    if (this.installFallbackTimer) {
      clearTimeout(this.installFallbackTimer)
      this.installFallbackTimer = null
    }
    this.setState({ phase: 'installing', error: null })
    try {
      this.deps.setQuitting(true)
      this.deps.destroyTray()
      updater.quitAndInstall(false, true)
    } catch (err) {
      this.deps.setQuitting(false)
      try {
        if (this.deps.getCloseAction() === 'tray') this.deps.ensureTray()
      } catch {
        // Restoring the tray is best-effort.
      }
      const message = toErrorMessage(err, '重启安装失败')
      this.setState({
        phase: 'error',
        error: this.translate(message),
        progress: null,
        lastCheckedAt: Date.now()
      })
      throw this.makeError(message)
    }
    const timer = setTimeout(() => {
      this.installFallbackTimer = null
      if (this.state.phase !== 'installing') return
      this.deps.setQuitting(false)
      try {
        if (this.deps.getCloseAction() === 'tray') this.deps.ensureTray()
      } catch {
        // Restoring the tray is best-effort.
      }
      this.setState({ phase: 'downloaded', error: null })
    }, INSTALL_FALLBACK_MS)
    unrefTimer(timer)
    this.installFallbackTimer = timer
  }
}

export function createUpdateController(deps: UpdaterDependencies): UpdateController {
  return new UpdateController(deps)
}

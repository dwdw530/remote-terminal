import type {
  RdpAudioMode,
  RdpDisplayMode,
  RdpOptions,
  RdpPerformanceMode
} from './types'

export const RDP_DEFAULT_PORT = 3389
export const RDP_MIN_WIDTH = 640
export const RDP_MAX_WIDTH = 4096
export const RDP_MIN_HEIGHT = 480
export const RDP_MAX_HEIGHT = 2048
export const RDP_MAX_USERNAME_CHARS = 255
export const RDP_FILE_NAME_PATTERN = /^rt-[0-9a-f]{32}\.rdp$/

const DISPLAY_MODES: readonly RdpDisplayMode[] = ['window', 'fullscreen']
const AUDIO_MODES: readonly RdpAudioMode[] = ['local', 'remote', 'off']
const PERFORMANCE_MODES: readonly RdpPerformanceMode[] = ['auto', 'lowBandwidth']

export const DEFAULT_RDP_OPTIONS: RdpOptions = Object.freeze({
  displayMode: 'window',
  multiMonitor: false,
  width: null,
  height: null,
  clipboard: false,
  drives: [],
  audio: 'local',
  performance: 'auto'
}) as RdpOptions

export function cloneDefaultRdpOptions(): RdpOptions {
  return { ...DEFAULT_RDP_OPTIONS, drives: [] }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseBoolean(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new Error(`${label}必须为布尔值`)
  return value
}

function parseDimension(
  value: unknown,
  min: number,
  max: number,
  label: string
): number | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error(`${label}必须为整数`)
  }
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(num)) throw new Error(`${label}必须为整数`)
  if (num < min || num > max) throw new Error(`${label}必须在 ${min}-${max} 之间`)
  return num
}

/** Validates and normalizes drive letters (single A-Z, deduplicated, sorted). */
export function normalizeRdpDrives(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('无效的本地驱动器设置')
  const letters = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('无效的本地驱动器设置')
    const trimmed = item.trim()
    if (!trimmed) continue
    if (!/^[A-Za-z]$/.test(trimmed)) {
      throw new Error('本地驱动器只接受单个盘符（A-Z）')
    }
    letters.add(trimmed.toUpperCase())
  }
  return [...letters].sort()
}

/**
 * Normalizes renderer/import input shared by save, import and launch paths.
 * Rejects malformed values instead of silently weakening restrictions.
 */
export function normalizeRdpOptions(raw: unknown): RdpOptions {
  if (raw === undefined || raw === null) return cloneDefaultRdpOptions()
  if (!isPlainObject(raw)) throw new Error('无效的 RDP 选项')

  const displayMode =
    raw.displayMode === undefined ? 'window' : (raw.displayMode as RdpDisplayMode)
  if (!DISPLAY_MODES.includes(displayMode)) throw new Error('无效的 RDP 显示模式')

  let multiMonitor = parseBoolean(raw.multiMonitor, false, '多屏设置')
  // Multi-monitor is only valid in fullscreen; switching back to window turns it off.
  if (displayMode === 'window') multiMonitor = false

  const audio = raw.audio === undefined ? 'local' : (raw.audio as RdpAudioMode)
  if (!AUDIO_MODES.includes(audio)) throw new Error('无效的 RDP 声音设置')

  const performance =
    raw.performance === undefined ? 'auto' : (raw.performance as RdpPerformanceMode)
  if (!PERFORMANCE_MODES.includes(performance)) throw new Error('无效的 RDP 性能设置')

  const clipboard = parseBoolean(raw.clipboard, false, '剪贴板共享设置')
  const drives = normalizeRdpDrives(raw.drives)

  let width: number | null = null
  let height: number | null = null
  if (displayMode === 'window' && !multiMonitor) {
    const parsedWidth = parseDimension(raw.width, RDP_MIN_WIDTH, RDP_MAX_WIDTH, '分辨率宽度')
    const parsedHeight = parseDimension(raw.height, RDP_MIN_HEIGHT, RDP_MAX_HEIGHT, '分辨率高度')
    if ((parsedWidth === null) !== (parsedHeight === null)) {
      throw new Error('分辨率宽度和高度必须同时设置或同时留空')
    }
    width = parsedWidth
    height = parsedHeight
  }
  // Fullscreen, multi-monitor and auto-size ignore hidden size inputs.

  return {
    displayMode,
    multiMonitor,
    width,
    height,
    clipboard,
    drives,
    audio,
    performance
  }
}

/**
 * Reads persisted rdp_options_json. Legacy null means safe defaults; corrupted
 * content falls back to safe defaults AND is flagged so the UI asks for re-edit.
 */
export function parseStoredRdpOptions(raw: string | null | undefined): {
  options: RdpOptions
  corrupted: boolean
} {
  if (raw === null || raw === undefined) {
    return { options: cloneDefaultRdpOptions(), corrupted: false }
  }
  try {
    if (typeof raw !== 'string') throw new Error('invalid')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) throw new Error('invalid')
    return { options: normalizeRdpOptions(parsed), corrupted: false }
  } catch {
    return { options: cloneDefaultRdpOptions(), corrupted: true }
  }
}

/** Portable RDP options never carry local resource sharing authorization. */
export function portableRdpOptions(options: RdpOptions): RdpOptions {
  const normalized = normalizeRdpOptions(options)
  return { ...normalized, drives: [], clipboard: false }
}

/** Imported RDP options always disable local shared drives and clipboard. */
export function sanitizeImportedRdpOptions(raw: unknown): RdpOptions {
  const normalized = normalizeRdpOptions(raw)
  return { ...normalized, drives: [], clipboard: false }
}

const RDP_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

export function validateRdpUsername(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error('无效的 RDP 用户名')
  if (RDP_CONTROL.test(raw)) throw new Error('RDP 用户名不能包含控制字符')
  const username = raw.trim()
  if (username.length > RDP_MAX_USERNAME_CHARS) throw new Error('RDP 用户名过长')
  return username
}

function isIPv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false
    const value = Number(part)
    return value >= 0 && value <= 255
  })
}

function isIPv6(host: string): boolean {
  // Only a literal may appear between the brackets. Use the same parser in both processes.
  if (!/^[0-9A-Fa-f:.]+$/.test(host) || !host.includes(':')) return false
  try {
    return new URL(`http://[${host}]/`).hostname.startsWith('[')
  } catch {
    return false
  }
}

function isHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false
  const labels = host.split('.')
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(label) &&
      !label.endsWith('-')
  )
}

/**
 * Validates an RDP host: hostname, domain, IPv4 or IPv6. Rejects ports, URLs,
 * paths, whitespace and command-like parameters so it cannot alter .rdp lines.
 */
export function validateRdpHost(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('RDP 主机不能为空')
  let host = raw.trim()
  if (!host) throw new Error('RDP 主机不能为空')
  if (host.length > 255) throw new Error('RDP 主机过长')
  if (RDP_CONTROL.test(raw) || /\s/.test(host)) {
    throw new Error('RDP 主机不能包含空白或控制字符')
  }
  if (/[\\/?#@]/.test(host) || host.includes('://')) {
    throw new Error('RDP 主机格式无效（不能包含端口、URL、路径或参数）')
  }
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) {
      throw new Error('RDP IPv6 地址格式无效')
    }
    host = host.slice(1, -1)
    if (!host.includes(':')) throw new Error('RDP IPv6 地址格式无效')
  }
  if (host.includes(':')) {
    if (!isIPv6(host)) throw new Error('RDP IPv6 地址格式无效')
    return host
  }
  if (/^\d+(?:\.\d+){3}$/.test(host) && !isIPv4(host)) {
    throw new Error('RDP IPv4 地址格式无效')
  }
  if (isIPv4(host) || isHostname(host)) return host
  throw new Error('RDP 主机格式无效')
}

/** Formats the single `/v:` target argument. IPv6 with port gets one bracket pair. */
export function formatRdpTarget(host: string, port: number): string {
  const normalizedHost = validateRdpHost(host)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('无效的 RDP 端口')
  }
  if (normalizedHost.includes(':')) return `[${normalizedHost}]:${port}`
  return `${normalizedHost}:${port}`
}

export interface RdpFileInput {
  host: string
  port: number
  username?: string
  options: RdpOptions
}

/**
 * Projects validated values into a fixed RDP property set (CRLF separated).
 * Host and username are re-validated here so callers cannot inject lines.
 */
export function buildRdpFileContent(input: RdpFileInput): string {
  const host = validateRdpHost(input.host)
  const port = input.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('无效的 RDP 端口')
  }
  const username = validateRdpUsername(input.username ?? '')
  const options = normalizeRdpOptions(input.options)

  const lines: string[] = []
  lines.push(`full address:s:${formatRdpTarget(host, port)}`)
  lines.push(`screen mode id:i:${options.displayMode === 'fullscreen' ? 2 : 1}`)
  lines.push(`use multimon:i:${options.multiMonitor ? 1 : 0}`)
  if (
    options.displayMode === 'window' &&
    !options.multiMonitor &&
    options.width !== null &&
    options.height !== null
  ) {
    lines.push(`desktopwidth:i:${options.width}`)
    lines.push(`desktopheight:i:${options.height}`)
  }
  lines.push(`redirectclipboard:i:${options.clipboard ? 1 : 0}`)
  lines.push(
    `drivestoredirect:s:${options.drives.map((letter) => `${letter}:\\;`).join('')}`
  )
  const audioMode = options.audio === 'local' ? 0 : options.audio === 'remote' ? 1 : 2
  lines.push(`audiomode:i:${audioMode}`)
  if (options.performance === 'lowBandwidth') {
    lines.push('connection type:i:2')
    lines.push('networkautodetect:i:0')
    lines.push('disable menu anims:i:1')
    lines.push('disable full window drag:i:1')
  } else {
    lines.push('networkautodetect:i:1')
  }
  if (username) lines.push(`username:s:${username}`)
  return `${lines.join('\r\n')}\r\n`
}

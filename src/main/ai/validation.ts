import type { AiApiProtocol, AiProxyMode } from '@shared/types'

/**
 * Pure provider/transport validation rules shared by the main process and unit tests.
 * Kept free of Electron/database imports so Node tests can import it directly.
 */

export const API_PROTOCOLS: readonly AiApiProtocol[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages'
]

export const PROXY_MODES: readonly AiProxyMode[] = ['system', 'direct', 'custom']

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'authorization',
  'x-api-key',
  'proxy-authorization'
])

const ENDPOINT_SUFFIXES = ['/chat/completions', '/responses', '/messages']

export function normalizeApiProtocol(input: unknown): AiApiProtocol {
  if (input === undefined || input === null || input === '') return 'openai-completions'
  if (typeof input === 'string' && (API_PROTOCOLS as readonly string[]).includes(input)) {
    return input as AiApiProtocol
  }
  throw new Error('无效的 API 协议')
}

export function normalizeProxyMode(input: unknown): AiProxyMode {
  if (input === undefined || input === null || input === '') return 'system'
  if (typeof input === 'string' && (PROXY_MODES as readonly string[]).includes(input)) {
    return input as AiProxyMode
  }
  throw new Error('无效的代理模式')
}

/** True for loopback hosts that must never be sent through a proxy. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = String(hostname ?? '').trim().toLowerCase()
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  )
}

/** True when the target URL points at a loopback host and must be fetched directly. */
export function shouldForceDirect(targetUrl: string): boolean {
  try {
    const url = new URL(targetUrl)
    return isLoopbackHostname(url.hostname)
  } catch {
    return false
  }
}

/**
 * Resolves the effective proxy mode for a concrete request URL.
 * Loopback targets always resolve to `direct`, regardless of the configured mode.
 */
export function resolveProxyForUrl(
  proxyMode: AiProxyMode,
  targetUrl: string
): { mode: AiProxyMode; forceDirect: boolean } {
  if (shouldForceDirect(targetUrl)) return { mode: 'direct', forceDirect: true }
  return { mode: proxyMode, forceDirect: false }
}

/**
 * Normalizes a provider base URL for the given protocol.
 * - https:// only, http:// only for loopback hosts, no embedded credentials.
 * - Empty path -> append /v1.
 * - Existing path preserved (e.g. /backend-api/codex, /api/v2).
 * - Mis-filled endpoint suffixes (/chat/completions, /responses, /messages) are stripped.
 */
export function validateBaseUrl(input: unknown, protocol?: AiApiProtocol | string): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Base URL 不能为空')
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('Base URL 格式无效')
  }
  const loopback = isLoopbackHostname(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Base URL 必须使用 https://（仅允许本机 http://localhost 调试）')
  }
  if (url.username || url.password) throw new Error('Base URL 不允许包含凭据')

  let pathname = url.pathname.replace(/\/+$/, '')
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of ENDPOINT_SUFFIXES) {
      if (pathname.endsWith(suffix)) {
        pathname = pathname.slice(0, -suffix.length).replace(/\/+$/, '')
        changed = true
      }
    }
  }
  // Collapse duplicated trailing /v1 segments (e.g. /v1/v1).
  while (pathname.endsWith('/v1/v1')) {
    pathname = pathname.slice(0, -3)
  }
  if (!pathname) pathname = '/v1'
  // `protocol` is accepted for future protocol-specific defaults; current normalization is shared.
  void protocol
  return `${url.origin}${pathname}`
}

/**
 * Validates custom request headers: at most 20 entries, safe names/values,
 * and never allows overriding dangerous/credential/transport headers.
 */
export function validateCustomHeaders(input: unknown): Record<string, string> {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('自定义请求头必须为对象')
  }
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length > 20) throw new Error('自定义请求头数量过多')
  const out: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(key)) {
      throw new Error('无效的请求头名称')
    }
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) {
      throw new Error(`禁止覆盖敏感请求头：${key}`)
    }
    if (typeof value !== 'string') throw new Error('无效的请求头值')
    if (value.length > 512 || /[\r\n\0]/.test(value)) {
      throw new Error('无效的请求头值')
    }
    out[key] = value
  }
  return out
}

function validateProxyUrl(raw: string): string {
  if (raw.length > 300) throw new Error('代理地址过长')
  if (/[\s\r\n\0;]/.test(raw)) throw new Error('代理地址包含非法字符')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('代理地址格式无效')
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    throw new Error('代理地址必须使用 http/https/socks5/socks5h 协议')
  }
  if (!url.hostname) throw new Error('代理地址格式无效')
  if (url.username || url.password) throw new Error('代理地址不允许包含凭据')
  return raw
}

/**
 * Validates proxy mode/URL. Custom mode requires a valid proxy URL; other modes
 * validate (and keep) the URL when non-empty.
 */
export function validateProxyConfig(
  proxyModeInput: unknown,
  proxyUrlInput: unknown
): { proxyMode: AiProxyMode; proxyUrl: string } {
  const proxyMode = normalizeProxyMode(proxyModeInput)
  const rawUrl = typeof proxyUrlInput === 'string' ? proxyUrlInput.trim() : ''
  if (proxyMode === 'custom') {
    if (!rawUrl) throw new Error('自定义代理地址不能为空')
    return { proxyMode, proxyUrl: validateProxyUrl(rawUrl) }
  }
  if (!rawUrl) return { proxyMode, proxyUrl: '' }
  return { proxyMode, proxyUrl: validateProxyUrl(rawUrl) }
}

/** Maps a validated proxy URL to a Chromium proxyRules entry (socks5h -> socks5). */
export function toChromiumProxyRule(proxyUrl: string): string {
  const url = new URL(proxyUrl)
  const scheme = url.protocol === 'socks5h:' ? 'socks5:' : url.protocol
  const port = url.port ? `:${url.port}` : ''
  // Credentials are rejected by validateProxyUrl and never embedded in proxyRules.
  return `${scheme}//${url.hostname}${port}`
}

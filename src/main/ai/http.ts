import { createHash } from 'crypto'
import { net, session } from 'electron'
import type { AiProxyMode } from '@shared/types'
import { resolveProxyForUrl, toChromiumProxyRule } from './validation'

export type AiFetchInit = RequestInit & { credentials?: 'omit' | 'include' | 'same-origin' }
export type AiFetch = (url: string, init?: AiFetchInit) => Promise<Response>

const MAX_CUSTOM_SESSIONS = 16
const directSession = { current: null as Electron.Session | null }
const customSessions = new Map<string, Electron.Session>()

function proxyPartitionKey(proxyUrl: string): string {
  return createHash('sha256').update(proxyUrl).digest('hex').slice(0, 16)
}

async function getDirectSession(): Promise<Electron.Session> {
  if (directSession.current) return directSession.current
  const ses = session.fromPartition('ai-proxy-direct')
  await ses.setProxy({ mode: 'direct' })
  directSession.current = ses
  return ses
}

async function getCustomSession(proxyUrl: string): Promise<Electron.Session> {
  const key = proxyPartitionKey(proxyUrl)
  const cached = customSessions.get(key)
  if (cached) return cached
  const ses = session.fromPartition(`ai-proxy-${key}`)
  await ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: toChromiumProxyRule(proxyUrl),
    proxyBypassRules: '<local>'
  })
  if (customSessions.size >= MAX_CUSTOM_SESSIONS) {
    const oldest = customSessions.keys().next().value
    if (oldest !== undefined) customSessions.delete(oldest)
  }
  customSessions.set(key, ses)
  return ses
}

/**
 * Creates a fetch implementation bound to a provider's proxy configuration.
 * Loopback targets always bypass any configured proxy. Custom proxies use
 * non-persistent in-memory partitions cached by normalized proxy URL.
 */
export function createAiFetch(proxyMode: AiProxyMode, proxyUrl: string): AiFetch {
  const normalizedMode: AiProxyMode =
    proxyMode === 'direct' || proxyMode === 'custom' ? proxyMode : 'system'
  const normalizedUrl = typeof proxyUrl === 'string' ? proxyUrl.trim() : ''
  return async (url: string, init?: AiFetchInit): Promise<Response> => {
    const resolved = resolveProxyForUrl(normalizedMode, url)
    const requestInit: AiFetchInit = { ...(init ?? {}), credentials: 'omit' }
    if (resolved.mode === 'direct') {
      const ses = await getDirectSession()
      return ses.fetch(url, requestInit)
    }
    if (resolved.mode === 'custom' && normalizedUrl) {
      const ses = await getCustomSession(normalizedUrl)
      return ses.fetch(url, requestInit)
    }
    // system mode: Chromium network stack follows OS proxy/PAC settings.
    return net.fetch(url, requestInit)
  }
}

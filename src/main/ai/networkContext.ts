import type { PortForwardStatus, PortForwardType, SessionNetworkContext } from '@shared/types'

type Lang = 'zh' | 'en'

const MAX_CONTEXT_FORWARDS = 20

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)}${units[idx]}`
}

function proxyLabel(type: SessionNetworkContext['proxyType']): string {
  if (type === 'http') return 'HTTP'
  if (type === 'socks5') return 'SOCKS5'
  return ''
}

function forwardTypeLabel(type: PortForwardType): string {
  if (type === 'local') return 'local'
  if (type === 'remote') return 'remote'
  return 'dynamic'
}

function forwardEndpoint(pf: SessionNetworkContext['portForwards'][number], lang: Lang): string {
  const bind = `${pf.bindHost}:${pf.bindPort}`
  if (pf.type === 'dynamic') {
    return lang === 'en' ? `SOCKS5 ${bind}` : `SOCKS5 ${bind}`
  }
  return `${bind} → ${pf.targetHost}:${pf.targetPort}`
}

function forwardLine(
  pf: SessionNetworkContext['portForwards'][number],
  lang: Lang
): string {
  const name = pf.name ? `（${pf.name}）` : ''
  const nameEn = pf.name ? ` (${pf.name})` : ''
  const endpoint = forwardEndpoint(pf, lang)
  const status: PortForwardStatus = pf.status
  if (lang === 'en') {
    return (
      `- [${forwardTypeLabel(pf.type)}]${nameEn} ${endpoint} | status: ${status}` +
      ` | connections: ${pf.activeConnections} | traffic: in ${formatBytes(pf.bytesIn)} / out ${formatBytes(pf.bytesOut)}`
    )
  }
  return (
    `- [${forwardTypeLabel(pf.type)}]${name} ${endpoint} | 状态：${status}` +
    ` | 连接：${pf.activeConnections} | 流量：入 ${formatBytes(pf.bytesIn)} / 出 ${formatBytes(pf.bytesOut)}`
  )
}

/**
 * Formats the full port-forward list for the `list_port_forwards` tool.
 * Pure and read-only; never contains credentials.
 */
export function formatPortForwardList(
  ctx: SessionNetworkContext | null,
  lang: Lang = 'zh'
): string {
  if (!ctx) return lang === 'en' ? 'No network context available.' : '无法获取当前会话的网络上下文。'
  const forwards = ctx.portForwards ?? []
  if (forwards.length === 0) {
    return lang === 'en'
      ? `No port forwarding rules configured for session "${ctx.sessionName}".`
      : `当前会话“${ctx.sessionName}”未配置端口转发规则。`
  }
  const header =
    lang === 'en'
      ? `Port forwarding rules for session "${ctx.sessionName}" (${forwards.length}):`
      : `当前会话“${ctx.sessionName}”端口转发规则（${forwards.length} 条）：`
  const lines = forwards.map((pf) => forwardLine(pf, lang))
  return [header, ...lines].join('\n')
}

/**
 * Builds a concise, structured, read-only network topology block for the
 * built-in Agent system prompt. Returns '' when ctx is null so callers can
 * leave the original prompt untouched.
 */
export function formatSessionNetworkContext(
  ctx: SessionNetworkContext | null,
  lang: Lang = 'zh'
): string {
  if (!ctx) return ''
  const forwards = ctx.portForwards ?? []
  const shown = forwards.slice(0, MAX_CONTEXT_FORWARDS)
  const hidden = forwards.length - shown.length
  const jumpDirect = ctx.jumpChain.length <= 1
  const jumpText = jumpDirect
    ? lang === 'en'
      ? 'direct'
      : '直连'
    : ctx.jumpChain.join(' → ')

  const lines: string[] = []
  if (lang === 'en') {
    lines.push('Current session network topology (read-only):')
    lines.push(
      `- Target: ${ctx.username ? `${ctx.username}@` : ''}${ctx.host}:${ctx.port} (session: ${ctx.sessionName})`
    )
    lines.push(`- Jump chain: ${jumpText}`)
    if (jumpDirect && ctx.proxyType !== 'none' && ctx.proxyHost) {
      lines.push(`- Proxy: ${proxyLabel(ctx.proxyType)} ${ctx.proxyHost}:${ctx.proxyPort}`)
    }
    if (shown.length === 0) {
      lines.push('- Port forwards: none')
    } else {
      lines.push(`- Port forwards (${forwards.length}):`)
      for (const pf of shown) lines.push(forwardLine(pf, 'en'))
      if (hidden > 0) lines.push(`- ${hidden} more port forwards omitted (limit ${MAX_CONTEXT_FORWARDS})`)
    }
  } else {
    lines.push('当前会话网络拓扑（只读）：')
    lines.push(
      `- 目标：${ctx.username ? `${ctx.username}@` : ''}${ctx.host}:${ctx.port}（会话：${ctx.sessionName}）`
    )
    lines.push(`- 跳板链：${jumpText}`)
    if (jumpDirect && ctx.proxyType !== 'none' && ctx.proxyHost) {
      lines.push(`- 代理：${proxyLabel(ctx.proxyType)} ${ctx.proxyHost}:${ctx.proxyPort}`)
    }
    if (shown.length === 0) {
      lines.push('- 端口转发：无')
    } else {
      lines.push(`- 端口转发（${forwards.length} 条）：`)
      for (const pf of shown) lines.push(forwardLine(pf, 'zh'))
      if (hidden > 0) lines.push(`- 其余 ${hidden} 条端口转发已省略（上限 ${MAX_CONTEXT_FORWARDS} 条）`)
    }
  }
  return lines.join('\n')
}

import net from 'net'

export interface ProxyConnectOptions {
  type: 'http' | 'socks5'
  proxyHost: string
  proxyPort: number
  proxyUsername?: string
  proxyPassword?: string | null
  targetHost: string
  targetPort: number
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 15_000
const MAX_HTTP_RESPONSE_HEADER = 16 * 1024
const MAX_HANDSHAKE_BUFFER = 64 * 1024

function hasForbiddenChars(value: string): boolean {
  return /[\r\n\0]/.test(value)
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function formatHostPort(host: string, port: number): string {
  const bare = stripBrackets(host)
  const formatted = net.isIPv6(bare) ? `[${bare}]` : bare
  return `${formatted}:${port}`
}

function socks5ReplyError(rep: number): string {
  switch (rep) {
    case 0x01:
      return '代理连接失败'
    case 0x02:
      return '代理规则不允许连接'
    case 0x03:
      return '代理网络不可达'
    case 0x04:
      return '代理主机不可达'
    case 0x05:
      return '代理拒绝连接到目标主机'
    case 0x06:
      return '代理连接超时'
    case 0x07:
      return '代理不支持该命令'
    case 0x08:
      return '代理不支持该地址类型'
    default:
      return `代理连接失败（SOCKS5 错误码 ${rep}）`
  }
}

function parseIpv6Groups(part: string): number[] {
  if (!part) return []
  const segments = part.split(':')
  const groups: number[] = []
  for (const segment of segments) {
    if (segment.includes('.')) {
      const v4 = segment.split('.').map(Number)
      if (
        v4.length !== 4 ||
        v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
      ) {
        throw new Error('目标 IPv6 地址无效')
      }
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(segment)) {
      throw new Error('目标 IPv6 地址无效')
    }
    groups.push(parseInt(segment, 16))
  }
  return groups
}

/** Converts an IPv6 literal (with optional zone id) to its 16-byte representation. */
export function ipv6ToBytes(input: string): Buffer {
  const bare = input.split('%')[0]
  const doubleIndex = bare.indexOf('::')
  let groups: number[]
  if (doubleIndex !== -1) {
    if (bare.indexOf('::', doubleIndex + 1) !== -1) {
      throw new Error('目标 IPv6 地址无效')
    }
    const left = parseIpv6Groups(bare.slice(0, doubleIndex))
    const right = parseIpv6Groups(bare.slice(doubleIndex + 2))
    const missing = 8 - left.length - right.length
    if (missing < 1) throw new Error('目标 IPv6 地址无效')
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    groups = parseIpv6Groups(bare)
    if (groups.length !== 8) throw new Error('目标 IPv6 地址无效')
  }
  const buffer = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    buffer.writeUInt16BE(groups[i], i * 2)
  }
  return buffer
}

function encodeSocks5Address(host: string): Buffer {
  const bare = stripBrackets(host)
  const ipVersion = net.isIP(bare)
  if (ipVersion === 4) {
    const parts = bare.split('.').map(Number)
    return Buffer.from([0x01, parts[0], parts[1], parts[2], parts[3]])
  }
  if (ipVersion === 6) {
    return Buffer.concat([Buffer.from([0x04]), ipv6ToBytes(bare)])
  }
  const domain = Buffer.from(host, 'utf8')
  if (domain.length === 0 || domain.length > 255) {
    throw new Error('目标域名无效或过长')
  }
  return Buffer.concat([Buffer.from([0x03, domain.length]), domain])
}

class ProxyReader {
  private buffer: Buffer = Buffer.alloc(0)
  private ended = false
  private error: Error | null = null
  private wake: (() => void) | null = null
  private readonly onData: (chunk: Buffer) => void
  private readonly onEnd: () => void
  private readonly onError: (err: Error) => void

  private readonly socket: net.Socket

  constructor(socket: net.Socket) {
    this.socket = socket
    this.onData = (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      if (this.buffer.length > MAX_HANDSHAKE_BUFFER) {
        this.error = new Error('代理响应数据过大')
      }
      this.notify()
    }
    this.onEnd = () => {
      this.ended = true
      this.notify()
    }
    this.onError = (err: Error) => {
      this.error = err
      this.notify()
    }
    socket.on('data', this.onData)
    socket.on('end', this.onEnd)
    socket.on('close', this.onEnd)
    socket.on('error', this.onError)
  }

  private notify(): void {
    const wake = this.wake
    this.wake = null
    if (wake) wake()
  }

  abort(err: Error): void {
    if (!this.error) this.error = err
    this.notify()
    this.detach()
  }

  detach(): Buffer {
    this.socket.removeListener('data', this.onData)
    this.socket.removeListener('end', this.onEnd)
    this.socket.removeListener('close', this.onEnd)
    this.socket.removeListener('error', this.onError)
    const remainder = this.buffer
    this.buffer = Buffer.alloc(0)
    return remainder
  }

  private consume(bytes: number): void {
    if (bytes >= this.buffer.length) this.buffer = Buffer.alloc(0)
    else this.buffer = this.buffer.subarray(bytes)
  }

  private async waitFor<T>(
    probe: (buffer: Buffer) => { value: T; consumed: number } | null,
    maxBytes?: number,
    overflowMessage?: string
  ): Promise<{ value: T; consumed: number }> {
    for (;;) {
      const found = probe(this.buffer)
      if (found) return found
      if (this.error) throw this.error
      if (this.ended) throw new Error('代理连接已关闭')
      if (maxBytes !== undefined && this.buffer.length > maxBytes) {
        throw new Error(overflowMessage ?? '代理响应数据过大')
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
    }
  }

  async readExact(bytes: number): Promise<Buffer> {
    const { value, consumed } = await this.waitFor((buffer) =>
      buffer.length >= bytes
        ? { value: Buffer.from(buffer.subarray(0, bytes)), consumed: bytes }
        : null
    )
    this.consume(consumed)
    return value
  }

  async readUntil(
    delimiter: Buffer,
    maxBytes: number,
    overflowMessage: string
  ): Promise<Buffer> {
    const { value: position } = await this.waitFor(
      (buffer) => {
        const index = buffer.indexOf(delimiter)
        if (index === -1) return null
        return { value: index, consumed: index + delimiter.length }
      },
      maxBytes,
      overflowMessage
    )
    const head = Buffer.from(this.buffer.subarray(0, position))
    this.consume(position + delimiter.length)
    return head
  }
}

async function handshakeHttp(
  socket: net.Socket,
  reader: ProxyReader,
  options: ProxyConnectOptions
): Promise<void> {
  const authority = formatHostPort(options.targetHost, options.targetPort)
  let request = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n`
  if (options.proxyUsername) {
    const token = Buffer.from(
      `${options.proxyUsername}:${options.proxyPassword ?? ''}`,
      'utf8'
    ).toString('base64')
    request += `Proxy-Authorization: Basic ${token}\r\n`
  }
  request += '\r\n'
  socket.write(request)

  const headerBuffer = await reader.readUntil(
    Buffer.from('\r\n\r\n'),
    MAX_HTTP_RESPONSE_HEADER,
    '代理响应头过大'
  )
  const headerText = headerBuffer.toString('latin1')
  const statusLine = (headerText.split('\r\n')[0] ?? '').trim()
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(statusLine)
  if (!match) throw new Error('代理返回无效的 HTTP 响应')
  const status = Number(match[1])
  if (status === 407) throw new Error('代理认证失败')
  if (status === 403) throw new Error('代理拒绝连接到目标主机')
  if (status < 200 || status >= 300) {
    throw new Error(`代理连接失败（HTTP ${status}）`)
  }
}

async function handshakeSocks5(
  socket: net.Socket,
  reader: ProxyReader,
  options: ProxyConnectOptions
): Promise<void> {
  const username = options.proxyUsername ?? ''
  const password = options.proxyPassword ?? ''
  const hasCredentials = Boolean(username || password)

  socket.write(
    hasCredentials ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
  )
  const greeting = await reader.readExact(2)
  if (greeting[0] !== 0x05) throw new Error('代理返回无效的 SOCKS5 响应')
  const method = greeting[1]
  if (method === 0xff) throw new Error('代理认证失败')
  if (method === 0x02) {
    if (!hasCredentials) throw new Error('代理认证失败')
    const userBytes = Buffer.from(username, 'utf8')
    const passBytes = Buffer.from(password, 'utf8')
    if (userBytes.length > 255 || passBytes.length > 255) {
      throw new Error('代理用户名或密码过长')
    }
    const authRequest = Buffer.alloc(3 + userBytes.length + passBytes.length)
    authRequest[0] = 0x01
    authRequest[1] = userBytes.length
    userBytes.copy(authRequest, 2)
    authRequest[2 + userBytes.length] = passBytes.length
    passBytes.copy(authRequest, 3 + userBytes.length)
    socket.write(authRequest)
    const authReply = await reader.readExact(2)
    if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
      throw new Error('代理认证失败')
    }
  } else if (method !== 0x00) {
    throw new Error('代理不支持所选认证方式')
  }

  const address = encodeSocks5Address(options.targetHost)
  const port = Buffer.alloc(2)
  port.writeUInt16BE(options.targetPort, 0)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, port]))

  const replyHead = await reader.readExact(4)
  if (replyHead[0] !== 0x05) throw new Error('代理返回无效的 SOCKS5 响应')
  const rep = replyHead[1]
  if (rep !== 0x00) throw new Error(socks5ReplyError(rep))
  const atyp = replyHead[3]
  let addressLength: number
  if (atyp === 0x01) addressLength = 4
  else if (atyp === 0x04) addressLength = 16
  else if (atyp === 0x03) {
    const lengthByte = await reader.readExact(1)
    addressLength = lengthByte[0]
  } else {
    throw new Error('代理返回不支持的地址类型')
  }
  await reader.readExact(addressLength + 2)
}

/**
 * Opens a TCP tunnel to targetHost:targetPort through an HTTP CONNECT or
 * SOCKS5 proxy. Resolves with a clean socket ready to hand to ssh2 `connect({ sock })`.
 */
export async function openProxySocket(options: ProxyConnectOptions): Promise<net.Socket> {
  if (!options || typeof options !== 'object') throw new Error('无效的代理参数')
  if (options.type !== 'http' && options.type !== 'socks5') {
    throw new Error('无效的代理类型')
  }
  const proxyHost = typeof options.proxyHost === 'string' ? options.proxyHost.trim() : ''
  if (!proxyHost || hasForbiddenChars(proxyHost)) throw new Error('代理主机无效')
  if (
    !Number.isInteger(options.proxyPort) ||
    options.proxyPort < 1 ||
    options.proxyPort > 65535
  ) {
    throw new Error('代理端口无效')
  }
  const targetHost = typeof options.targetHost === 'string' ? options.targetHost.trim() : ''
  if (!targetHost || hasForbiddenChars(targetHost)) throw new Error('目标主机无效')
  if (
    !Number.isInteger(options.targetPort) ||
    options.targetPort < 1 ||
    options.targetPort > 65535
  ) {
    throw new Error('目标端口无效')
  }
  if (options.proxyUsername && hasForbiddenChars(options.proxyUsername)) {
    throw new Error('代理用户名包含非法字符')
  }
  if (options.proxyPassword && hasForbiddenChars(options.proxyPassword)) {
    throw new Error('代理密码包含非法字符')
  }

  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS

  const socket = net.createConnection({ host: proxyHost, port: options.proxyPort })
  socket.setNoDelay(true)
  const reader = new ProxyReader(socket)

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('代理连接超时')), timeoutMs)
  })

  const handshake =
    options.type === 'http'
      ? handshakeHttp(socket, reader, options)
      : handshakeSocks5(socket, reader, options)

  try {
    await Promise.race([handshake, timeoutPromise])
  } catch (err) {
    const raw = err instanceof Error ? err : new Error(String(err))
    const wrapped = raw.message.startsWith('代理') ? raw : new Error(`代理连接失败：${raw.message}`)
    reader.abort(wrapped)
    socket.destroy()
    throw wrapped
  } finally {
    if (timer) clearTimeout(timer)
  }

  const remainder = reader.detach()
  socket.pause()
  if (remainder.length > 0) socket.unshift(remainder)
  return socket
}

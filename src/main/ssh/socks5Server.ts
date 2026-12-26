import net from 'net'

export interface Socks5Target {
  host: string
  port: number
  atyp: 'ipv4' | 'domain' | 'ipv6'
}

export interface Socks5HandshakeOptions {
  timeoutMs?: number
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

export const SOCKS5_REPLY = {
  success: 0x00,
  generalFailure: 0x01,
  notAllowed: 0x02,
  networkUnreachable: 0x03,
  hostUnreachable: 0x04,
  connectionRefused: 0x05,
  ttlExpired: 0x06,
  commandNotSupported: 0x07,
  addressTypeNotSupported: 0x08
} as const

/** Standard SOCKS5 reply frame (IPv4 0.0.0.0:0). */
export function buildSocks5Reply(rep: number): Buffer {
  return Buffer.from([0x05, rep & 0xff, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
}

/** Maps a forwardOut error to a SOCKS5 reply code. */
export function mapSocks5ErrorCode(err: unknown): number {
  const message = err instanceof Error ? err.message : String(err ?? '')
  if (/ECONNREFUSED|拒绝连接|connection refused/i.test(message)) return SOCKS5_REPLY.connectionRefused
  if (/ENETUNREACH|网络不可达/i.test(message)) return SOCKS5_REPLY.networkUnreachable
  if (/EHOSTUNREACH|主机不可达/i.test(message)) return SOCKS5_REPLY.hostUnreachable
  if (/ETIMEDOUT|超时|timeout/i.test(message)) return SOCKS5_REPLY.ttlExpired
  if (/not allowed|不允许|forbidden/i.test(message)) return SOCKS5_REPLY.notAllowed
  return SOCKS5_REPLY.generalFailure
}

function formatIpv6(bytes: Buffer): string {
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) {
    groups.push(bytes.readUInt16BE(i).toString(16))
  }
  return groups.join(':')
}

class HandshakeReader {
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

  async readExact(bytes: number): Promise<Buffer> {
    for (;;) {
      if (this.buffer.length >= bytes) {
        const value = Buffer.from(this.buffer.subarray(0, bytes))
        this.consume(bytes)
        return value
      }
      if (this.error) throw this.error
      if (this.ended) throw new Error('SOCKS5 客户端连接已关闭')
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
    }
  }
}

/**
 * Performs the SOCKS5 method negotiation and CONNECT request parsing for a local
 * client socket. Sends failure replies for unsupported methods/commands and
 * throws on protocol errors. On success returns the requested target and leaves
 * any pipelined bytes unshifted back onto the socket.
 */
export async function acceptSocks5Handshake(
  socket: net.Socket,
  options: Socks5HandshakeOptions = {}
): Promise<Socks5Target> {
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HANDSHAKE_TIMEOUT_MS
  const reader = new HandshakeReader(socket)
  let timedOut = false
  let gracefulReply = false
  const timer = setTimeout(() => {
    timedOut = true
    reader.abort(new Error('SOCKS5 握手超时'))
    socket.destroy()
  }, timeoutMs)

  try {
    const greeting = await reader.readExact(2)
    if (greeting[0] !== 0x05) {
      throw new Error('不支持的 SOCKS5 版本')
    }
    const methodCount = greeting[1]
    if (methodCount < 1) throw new Error('无效的 SOCKS5 方法协商')
    const methods = await reader.readExact(methodCount)
    if (!methods.includes(0x00)) {
      socket.end(Buffer.from([0x05, 0xff]))
      gracefulReply = true
      throw new Error('SOCKS5 客户端不支持无认证方式')
    }
    socket.write(Buffer.from([0x05, 0x00]))

    const requestHead = await reader.readExact(4)
    if (requestHead[0] !== 0x05) throw new Error('不支持的 SOCKS5 版本')
    const command = requestHead[1]
    const atyp = requestHead[3]
    if (command !== 0x01) {
      socket.end(buildSocks5Reply(SOCKS5_REPLY.commandNotSupported))
      gracefulReply = true
      throw new Error('不支持的 SOCKS5 命令')
    }

    let host: string
    let kind: Socks5Target['atyp']
    if (atyp === 0x01) {
      const bytes = await reader.readExact(4)
      host = `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`
      kind = 'ipv4'
    } else if (atyp === 0x04) {
      const bytes = await reader.readExact(16)
      host = formatIpv6(bytes)
      kind = 'ipv6'
    } else if (atyp === 0x03) {
      const lengthByte = await reader.readExact(1)
      const length = lengthByte[0]
      if (length === 0) {
        socket.end(buildSocks5Reply(SOCKS5_REPLY.generalFailure))
        gracefulReply = true
        throw new Error('无效的 SOCKS5 目标域名')
      }
      const domain = await reader.readExact(length)
      host = domain.toString('utf8')
      kind = 'domain'
    } else {
      socket.end(buildSocks5Reply(SOCKS5_REPLY.addressTypeNotSupported))
      gracefulReply = true
      throw new Error('不支持的 SOCKS5 地址类型')
    }

    const portBytes = await reader.readExact(2)
    const port = portBytes.readUInt16BE(0)
    if (port < 1 || port > 65535) {
      socket.end(buildSocks5Reply(SOCKS5_REPLY.generalFailure))
      gracefulReply = true
      throw new Error('无效的 SOCKS5 目标端口')
    }

    const remainder = reader.detach()
    socket.pause()
    if (remainder.length > 0) socket.unshift(remainder)
    return { host, port, atyp: kind }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    if (timedOut) error.message = 'SOCKS5 握手超时'
    reader.abort(error)
    if (gracefulReply) {
      ;(error as Error & { gracefulReply?: boolean }).gracefulReply = true
    } else {
      socket.destroy()
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

import http from 'http'
import { EventEmitter } from 'events'
import { verifyBearerToken } from './token.ts'
import type { McpToolDefinition, McpToolResult } from './tools.ts'

const MAX_BODY_BYTES = 256 * 1024
const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
  '2026-07-28'
] as const

export interface McpToolProvider {
  listTools(): McpToolDefinition[]
  callTool(name: string, args: unknown): Promise<McpToolResult>
  getStats?(): { activeCalls: number; totalCalls: number }
}

export interface McpServerInfo {
  name: string
  version: string
}

export interface McpHttpServerOptions {
  token?: string
  executor: McpToolProvider
  serverInfo?: McpServerInfo
}

export interface McpHttpServerStatus {
  running: boolean
  host: '127.0.0.1'
  port: number
  endpoint: string
  lastError: string | null
}

type BodyResult =
  | { ok: true; text: string }
  | { ok: false; tooLarge: true }
  | { ok: false; aborted: true }

/**
 * Minimal Streamable HTTP MCP server (JSON-RPC 2.0 over POST /mcp) bound
 * strictly to 127.0.0.1. Supports both handshake-based protocol revisions
 * (2025-03-26 / 2025-06-18 / 2025-11-25) and stateless 2026-07-28 calls.
 */
export class McpHttpServer extends EventEmitter {
  private server: http.Server | null = null
  private token: string
  private port: number
  private running = false
  private lastError: string | null = null
  private readonly executor: McpToolProvider
  private readonly serverInfo: McpServerInfo

  constructor(options: McpHttpServerOptions) {
    super()
    this.token = options.token ?? ''
    this.executor = options.executor
    this.serverInfo = options.serverInfo ?? { name: 'remote-terminal', version: '0.1.0' }
    this.port = 0
  }

  async start(port: number, token?: string): Promise<void> {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('无效的 MCP 监听端口')
    }
    if (token !== undefined) this.token = token
    if (this.server || this.running) {
      await this.stop()
    }
    this.port = port
    this.lastError = null
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        try {
          this.sendHttpError(res, 500, -32603, 'Internal error')
        } catch {
          // Response may already be closed.
        }
      })
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener('listening', onListening)
        this.lastError = err.message
        this.running = false
        if (this.server === server) this.server = null
        try {
          server.close()
        } catch {
          // Ignore close errors after failed listen.
        }
        this.emitStatus()
        reject(err)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        server.on('error', (err: Error) => {
          this.lastError = err.message
          this.emitStatus()
        })
        this.running = true
        const address = server.address()
        if (address && typeof address === 'object') this.port = address.port
        this.emitStatus()
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.running = false
    this.lastError = null
    if (!server) {
      this.emitStatus()
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, 500)
      const anyTimer = timer as unknown as { unref?: () => void }
      if (typeof anyTimer.unref === 'function') anyTimer.unref()
      try {
        server.close(() => done())
      } catch {
        done()
      }
      try {
        const closable = server as http.Server & { closeAllConnections?: () => void }
        if (typeof closable.closeAllConnections === 'function') closable.closeAllConnections()
      } catch {
        // Ignore platform differences.
      }
    })
    this.emitStatus()
  }

  updateToken(token: string): void {
    this.token = token
    this.emitStatus()
  }

  getStatus(): McpHttpServerStatus {
    return {
      running: this.running,
      host: '127.0.0.1',
      port: this.port,
      endpoint: `http://127.0.0.1:${this.port}/mcp`,
      lastError: this.lastError
    }
  }

  private emitStatus(): void {
    this.emit('status', this.getStatus())
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    if (res.writableEnded) return
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value)
    }
    res.end(JSON.stringify(payload))
  }

  private sendHttpError(
    res: http.ServerResponse,
    status: number,
    code: number,
    message: string,
    extraHeaders?: Record<string, string>
  ): void {
    this.sendJson(res, status, { jsonrpc: '2.0', error: { code, message } }, extraHeaders)
  }

  private readBody(req: http.IncomingMessage): Promise<BodyResult> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const finish = (result: BodyResult): void => {
        if (settled) return
        settled = true
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
        req.removeListener('aborted', onAborted)
        resolve(result)
      }
      const onData = (chunk: Buffer): void => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          finish({ ok: false, tooLarge: true })
          return
        }
        chunks.push(chunk)
      }
      const onEnd = (): void => {
        finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') })
      }
      const onError = (): void => finish({ ok: false, aborted: true })
      const onAborted = (): void => finish({ ok: false, aborted: true })
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
      req.on('aborted', onAborted)
    })
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = req.method ?? ''
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      pathname = '/'
    }
    const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
    if (normalizedPath !== '/mcp') {
      this.sendHttpError(res, 404, -32000, 'Not Found')
      return
    }
    if (method !== 'POST') {
      this.sendHttpError(res, 405, -32000, 'Method Not Allowed', { Allow: 'POST' })
      return
    }

    const originHeader = req.headers.origin
    if (
      Array.isArray(originHeader)
        ? originHeader.some((value) => value.trim() !== '')
        : typeof originHeader === 'string' && originHeader.trim() !== ''
    ) {
      this.sendHttpError(res, 403, -32000, 'Forbidden')
      return
    }
    const hostHeader = req.headers.host
    if (
      typeof hostHeader !== 'string' ||
      !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader)
    ) {
      this.sendHttpError(res, 403, -32000, 'Forbidden')
      return
    }

    const authorization = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization
    if (!verifyBearerToken(authorization, this.token)) {
      this.sendHttpError(res, 401, -32000, 'Unauthorized', {
        'WWW-Authenticate': 'Bearer realm="remote-terminal-mcp"'
      })
      return
    }

    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.includes('application/json')) {
      this.sendHttpError(res, 415, -32000, 'Unsupported Media Type')
      return
    }

    const contentLengthRaw = req.headers['content-length']
    if (contentLengthRaw !== undefined && Number(contentLengthRaw) > MAX_BODY_BYTES) {
      res.once('finish', () => {
        try {
          req.destroy()
        } catch {
          // Ignore socket teardown errors.
        }
      })
      this.sendHttpError(res, 413, -32000, 'Payload Too Large')
      return
    }

    const body = await this.readBody(req)
    if (!body.ok) {
      if ('tooLarge' in body) {
        res.once('finish', () => {
          try {
            req.destroy()
          } catch {
            // Ignore socket teardown errors.
          }
        })
        this.sendHttpError(res, 413, -32000, 'Payload Too Large')
        return
      }
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(body.text)
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      })
      return
    }
    await this.handleJsonRpc(parsed, res)
  }

  private async handleJsonRpc(parsed: unknown, res: http.ServerResponse): Promise<void> {
    if (Array.isArray(parsed)) {
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      })
      return
    }
    if (!parsed || typeof parsed !== 'object') {
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      })
      return
    }
    const message = parsed as Record<string, unknown>
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
      const id = hasId ? message.id : null
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request' }
      })
      return
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    if (!hasId) {
      res.statusCode = 202
      res.setHeader('Cache-Control', 'no-store')
      res.end()
      return
    }
    const id = message.id
    if (typeof id !== 'string' && typeof id !== 'number' && id !== null) {
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      })
      return
    }

    const method = message.method
    const paramsRaw = message.params
    const params =
      paramsRaw && typeof paramsRaw === 'object' && !Array.isArray(paramsRaw)
        ? (paramsRaw as Record<string, unknown>)
        : {}
    try {
      if (method === 'initialize') {
        const requested =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
          requested
        )
          ? requested
          : '2025-03-26'
        this.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: this.serverInfo.name, version: this.serverInfo.version }
          }
        })
        return
      }
      if (method === 'ping') {
        this.sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
        return
      }
      if (method === 'tools/list') {
        this.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { tools: this.executor.listTools() }
        })
        return
      }
      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : ''
        if (!name) {
          this.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params' }
          })
          return
        }
        const args = params.arguments === undefined ? {} : params.arguments
        const result = await this.executor.callTool(name, args)
        this.sendJson(res, 200, { jsonrpc: '2.0', id, result })
        return
      }
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' }
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal error'
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: msg }
      })
    }
  }
}

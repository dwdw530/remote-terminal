import { randomBytes, timingSafeEqual } from 'crypto'
import { resolveMcpDb, type McpDb } from './grants.ts'

const TOKEN_SETTING_KEY = 'mcpTokenCiphertext'

export interface McpTokenCrypto {
  encrypt(plain: string): Promise<Buffer> | Buffer
  decrypt(ciphertext: Buffer): Promise<string> | Buffer
}

let cryptoProvider: McpTokenCrypto | null = null

/** Injected by main/index.ts with Electron safeStorage-backed helpers. */
export function setMcpTokenCryptoProvider(provider: McpTokenCrypto | null): void {
  cryptoProvider = provider
}

function resolveCrypto(crypto?: McpTokenCrypto): McpTokenCrypto {
  if (crypto) return crypto
  if (cryptoProvider) return cryptoProvider
  throw new Error('系统加密不可用，无法管理 MCP Token')
}

interface SettingRow {
  value: string
}

function readStoredToken(db: McpDb): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(TOKEN_SETTING_KEY) as
    | SettingRow
    | undefined
  if (!row || typeof row.value !== 'string' || !row.value.trim()) return null
  return row.value
}

function writeStoredToken(db: McpDb, value: string): void {
  db.prepare(
    `INSERT INTO settings(key, value) VALUES(?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(TOKEN_SETTING_KEY, value)
}

export function generateMcpToken(): string {
  return randomBytes(32).toString('hex')
}

export function hasMcpToken(db?: McpDb): boolean {
  return readStoredToken(resolveMcpDb(db)) !== null
}

async function loadToken(db: McpDb, crypto: McpTokenCrypto): Promise<string | null> {
  const stored = readStoredToken(db)
  if (stored === null) return null
  let ciphertext: Buffer
  try {
    ciphertext = Buffer.from(stored, 'base64')
  } catch {
    throw new Error('无法解密 MCP Token，请重新生成')
  }
  let token: string
  try {
    const decrypted = await crypto.decrypt(ciphertext)
    token = typeof decrypted === 'string' ? decrypted : decrypted.toString('utf8')
  } catch {
    throw new Error('无法解密 MCP Token，请重新生成')
  }
  if (!token) throw new Error('无法解密 MCP Token，请重新生成')
  return token
}

async function storeToken(db: McpDb, crypto: McpTokenCrypto, token: string): Promise<void> {
  const ciphertext = await crypto.encrypt(token)
  writeStoredToken(db, Buffer.from(ciphertext).toString('base64'))
}

export async function ensureMcpToken(db?: McpDb, crypto?: McpTokenCrypto): Promise<string> {
  const conn = resolveMcpDb(db)
  const c = resolveCrypto(crypto)
  const existing = await loadToken(conn, c)
  if (existing) return existing
  const token = generateMcpToken()
  await storeToken(conn, c, token)
  return token
}

export async function regenerateMcpToken(
  db?: McpDb,
  crypto?: McpTokenCrypto
): Promise<string> {
  const conn = resolveMcpDb(db)
  const c = resolveCrypto(crypto)
  const token = generateMcpToken()
  await storeToken(conn, c, token)
  return token
}

/** Strictly parses `Bearer <token>` and compares with constant-time equality. */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || !expectedToken) {
    return false
  }
  if (!authHeader.startsWith('Bearer ')) return false
  const provided = authHeader.slice('Bearer '.length)
  if (!provided || /\s/.test(provided)) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

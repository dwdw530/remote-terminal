import { randomUUID } from 'crypto'
import { getDb } from '../store/db'
import { decryptSecret, encryptSecret } from '../store/secrets'
import type { AiApiProtocol, AiProviderInput, AiProviderRecord, AiProxyMode } from '@shared/types'
import {
  normalizeApiProtocol,
  validateBaseUrl,
  validateCustomHeaders,
  validateProxyConfig
} from './validation'

export {
  validateBaseUrl,
  validateCustomHeaders,
  validateProxyConfig,
  normalizeApiProtocol,
  normalizeProxyMode,
  toChromiumProxyRule,
  isLoopbackHostname,
  shouldForceDirect
} from './validation'

interface ProviderRow {
  id: string
  name: string
  api_protocol: string | null
  base_url: string
  model: string
  supports_tools: number
  stream: number | null
  context_limit: number
  custom_headers: string | null
  proxy_mode: string | null
  proxy_url: string | null
  has_key: number
  created_at: string
  updated_at: string
}

function parseHeaders(raw: string | null): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function rowToRecord(row: ProviderRow): AiProviderRecord {
  let apiProtocol: AiApiProtocol = 'openai-completions'
  try {
    apiProtocol = normalizeApiProtocol(row.api_protocol)
  } catch {
    apiProtocol = 'openai-completions'
  }
  const proxyMode: AiProxyMode =
    row.proxy_mode === 'direct' || row.proxy_mode === 'custom' ? row.proxy_mode : 'system'
  return {
    id: row.id,
    name: row.name,
    apiProtocol,
    baseUrl: row.base_url,
    model: row.model,
    supportsTools: row.supports_tools === 1,
    stream: row.stream === null || row.stream === undefined ? true : row.stream === 1,
    contextLimit: row.context_limit,
    customHeaders: parseHeaders(row.custom_headers),
    proxyMode,
    proxyUrl: row.proxy_url ?? '',
    hasKey: row.has_key === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

const PROVIDER_SELECT = `SELECT p.id, p.name, p.api_protocol, p.base_url, p.model, p.supports_tools,
        p.stream, p.context_limit, p.custom_headers, p.proxy_mode, p.proxy_url,
        (SELECT COUNT(*) FROM ai_providers p2 WHERE p2.id = p.id AND p2.api_key_ciphertext IS NOT NULL) AS has_key,
        p.created_at, p.updated_at
 FROM ai_providers p`

export function validateProviderInput(input: unknown): AiProviderInput {
  if (!input || typeof input !== 'object') throw new Error('无效的 Provider 参数')
  const o = input as Record<string, unknown>
  const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  if (!name) throw new Error('Provider 名称不能为空')
  if (name.length > 80) throw new Error('Provider 名称过长')
  const apiProtocol = normalizeApiProtocol(o.apiProtocol)
  const baseUrl = validateBaseUrl(o.baseUrl, apiProtocol)
  const model = typeof o.model === 'string' ? o.model.trim() : ''
  if (!model) throw new Error('模型名称不能为空')
  const apiKey =
    typeof o.apiKey === 'string' && o.apiKey.trim() ? o.apiKey.trim() : null
  const supportsTools = o.supportsTools !== false
  const stream = o.stream !== false
  const contextLimitRaw = o.contextLimit === undefined ? 128000 : Number(o.contextLimit)
  if (!Number.isInteger(contextLimitRaw) || contextLimitRaw < 4096 || contextLimitRaw > 2_000_000) {
    throw new Error('上下文长度必须在 4096-2000000 之间')
  }
  const customHeaders = validateCustomHeaders(o.customHeaders)
  const { proxyMode, proxyUrl } = validateProxyConfig(o.proxyMode, o.proxyUrl)
  return {
    id,
    name,
    apiProtocol,
    baseUrl,
    model,
    apiKey,
    supportsTools,
    stream,
    contextLimit: contextLimitRaw,
    customHeaders,
    proxyMode,
    proxyUrl
  }
}

export function listProviders(): AiProviderRecord[] {
  const rows = getDb()
    .prepare(`${PROVIDER_SELECT} ORDER BY p.created_at ASC`)
    .all() as unknown as ProviderRow[]
  return rows.map(rowToRecord)
}

function getProviderRow(id: string): ProviderRow | undefined {
  return getDb().prepare(`${PROVIDER_SELECT} WHERE p.id = ?`).get(id) as unknown as
    | ProviderRow
    | undefined
}

export async function saveProvider(input: AiProviderInput): Promise<AiProviderRecord> {
  const db = getDb()
  const now = new Date().toISOString()
  const existing = input.id ? getProviderRow(input.id) : undefined
  if (input.id && !existing) throw new Error('Provider 不存在')
  const cipher = input.apiKey ? await encryptSecret(input.apiKey) : null
  const id = existing ? existing.id : randomUUID()
  const apiProtocol = normalizeApiProtocol(input.apiProtocol)
  const baseUrl = validateBaseUrl(input.baseUrl, apiProtocol)
  const stream = input.stream !== false
  const customHeaders = validateCustomHeaders(input.customHeaders)
  const { proxyMode, proxyUrl } = validateProxyConfig(input.proxyMode, input.proxyUrl)

  db.exec('BEGIN')
  try {
    if (existing) {
      db.prepare(
        `UPDATE ai_providers
         SET name = ?, api_protocol = ?, base_url = ?, model = ?, supports_tools = ?, stream = ?,
             context_limit = ?, custom_headers = ?, proxy_mode = ?, proxy_url = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        input.name,
        apiProtocol,
        baseUrl,
        input.model,
        input.supportsTools ? 1 : 0,
        stream ? 1 : 0,
        input.contextLimit,
        JSON.stringify(customHeaders),
        proxyMode,
        proxyUrl,
        now,
        id
      )
      if (cipher) {
        db.prepare('UPDATE ai_providers SET api_key_ciphertext = ? WHERE id = ?').run(cipher, id)
      }
    } else {
      db.prepare(
        `INSERT INTO ai_providers
          (id, name, api_protocol, base_url, model, api_key_ciphertext, supports_tools, stream,
           context_limit, custom_headers, proxy_mode, proxy_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        input.name,
        apiProtocol,
        baseUrl,
        input.model,
        cipher,
        input.supportsTools ? 1 : 0,
        stream ? 1 : 0,
        input.contextLimit,
        JSON.stringify(customHeaders),
        proxyMode,
        proxyUrl,
        now,
        now
      )
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  const saved = getProviderRow(id)
  if (!saved) throw new Error('保存 Provider 失败')
  return rowToRecord(saved)
}

export function deleteProvider(id: unknown): void {
  if (typeof id !== 'string' || !id) throw new Error('无效的 Provider ID')
  getDb().prepare('DELETE FROM ai_providers WHERE id = ?').run(id)
}

export interface ProviderWithKey {
  record: AiProviderRecord
  apiKey: string | null
}

/** Loads a provider with its decrypted API key for the main-process AI client only. */
export async function getProviderWithKey(id: string): Promise<ProviderWithKey> {
  const row = getProviderRow(id)
  if (!row) throw new Error('Provider 不存在')
  const raw = getDb()
    .prepare('SELECT api_key_ciphertext AS cipher FROM ai_providers WHERE id = ?')
    .get(id) as { cipher: Buffer | null } | undefined
  const apiKey = raw?.cipher ? await decryptSecret(raw.cipher) : null
  return { record: rowToRecord(row), apiKey }
}

import os from 'os'
import path from 'path'
import { resolveJumpChain } from '../ssh/jump.ts'
import type {
  PortForwardInput,
  PortForwardRecord,
  PortForwardType,
  RdpOptions,
  SessionColor,
  SessionExportPayload,
  SessionExportPortForward,
  SessionGroupInput,
  SessionGroupRecord,
  SessionImportCandidate,
  SessionImportCommitInput,
  SessionImportConflictMode,
  SessionImportPreview,
  SessionImportResult,
  SessionInput,
  SessionRecord,
  SessionType,
  SshProxyType
} from '@shared/types'
import {
  MAX_GROUP_DEPTH,
  buildSessionTree,
  flattenTreeGroups,
  groupPathNames,
  normalizeGroupName,
  normalizeNote,
  normalizeTags,
  validateSessionColor
} from '../../shared/sessionOrg.ts'
import {
  portableRdpOptions,
  sanitizeImportedRdpOptions,
  validateRdpHost,
  validateRdpUsername
} from '../../shared/rdp.ts'

export const MAX_IMPORT_JSON_BYTES = 5 * 1024 * 1024
export const MAX_IMPORT_SESSIONS = 500
export const MAX_SSH_CONFIG_BYTES = 1024 * 1024

const DEFAULT_USER = (() => {
  try {
    return os.userInfo().username
  } catch {
    return ''
  }
})()

function validateHost(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}不能为空`)
  const host = value.trim()
  if (!host) throw new Error(`${label}不能为空`)
  if (host.length > 255) throw new Error(`${label}过长`)
  if (/[\s\u0000-\u001f\u007f]/.test(host)) {
    throw new Error(`${label}不能包含空白或控制字符`)
  }
  if (!/^[A-Za-z0-9._:\-\[\]]+$/.test(host)) throw new Error(`${label}格式无效`)
  return host
}

function validatePort(value: unknown, label: string): number {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}必须在 1-65535 之间`)
  }
  return port
}

function normalizeProxyType(value: unknown): SshProxyType {
  if (value === undefined || value === null || value === '') return 'none'
  if (value === 'none' || value === 'http' || value === 'socks5') return value
  throw new Error('无效的代理类型')
}

function normalizeProxyFields(
  type: SessionType,
  raw: Record<string, unknown>
): { proxyType: SshProxyType; proxyHost: string; proxyPort: number; proxyUsername: string } {
  if (type !== 'ssh') {
    return { proxyType: 'none', proxyHost: '', proxyPort: 0, proxyUsername: '' }
  }
  const proxyType = normalizeProxyType(raw.proxyType)
  if (proxyType === 'none') {
    return { proxyType, proxyHost: '', proxyPort: 0, proxyUsername: '' }
  }
  const proxyHost = validateHost(raw.proxyHost, '代理主机')
  const proxyPort = validatePort(raw.proxyPort, '代理端口')
  let proxyUsername = ''
  if (raw.proxyUsername !== undefined && raw.proxyUsername !== null) {
    if (typeof raw.proxyUsername !== 'string') throw new Error('无效的代理用户名')
    proxyUsername = raw.proxyUsername.trim()
    if (proxyUsername.length > 255) throw new Error('代理用户名过长')
    if (/[\u0000-\u001f\u007f]/.test(proxyUsername)) {
      throw new Error('代理用户名不能包含控制字符')
    }
  }
  return { proxyType, proxyHost, proxyPort, proxyUsername }
}

function normalizeForward(raw: unknown, warnings: string[]): SessionExportPortForward | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('端口转发规则格式无效，已跳过')
    return null
  }
  const o = raw as Record<string, unknown>
  try {
    if (o.type !== 'local' && o.type !== 'remote' && o.type !== 'dynamic') {
      throw new Error('无效的转发类型')
    }
    const type: PortForwardType = o.type
    const bindHost =
      typeof o.bindHost === 'string' && o.bindHost.trim()
        ? validateHost(o.bindHost, '监听地址')
        : '127.0.0.1'
    const bindPort = validatePort(o.bindPort, '监听端口')
    let name = ''
    if (o.name !== undefined && o.name !== null) {
      if (typeof o.name !== 'string') throw new Error('无效的转发名称')
      name = o.name.trim()
      if (name.length > 100) throw new Error('转发名称过长')
    }
    let targetHost = ''
    let targetPort = 0
    if (type === 'local' || type === 'remote') {
      targetHost = validateHost(o.targetHost, '目标主机')
      targetPort = validatePort(o.targetPort, '目标端口')
    }
    let autoStart = false
    if (o.autoStart !== undefined) {
      if (typeof o.autoStart !== 'boolean') throw new Error('无效的自启设置')
      autoStart = o.autoStart
    }
    return { name, type, bindHost, bindPort, targetHost, targetPort, autoStart }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    warnings.push(`端口转发规则已跳过：${message}`)
    return null
  }
}

function findConflictMatches(
  candidate: { name: string; groupPath?: string[] },
  existingSessions: SessionRecord[],
  groups: SessionGroupRecord[]
): Pick<SessionImportCandidate, 'conflictWithSessionId' | 'conflictAmbiguous' | 'conflictCandidateIds' | 'conflictTarget'> {
  // An explicit [] means ungrouped. Only legacy files omit the path entirely.
  const wanted = candidate.groupPath?.join('\u0000')
  const matches = existingSessions.filter((s) => s.name === candidate.name &&
    (wanted === undefined || groupPathNames(groups, s.groupId).join('\u0000') === wanted))
  if (!matches.length) return { conflictWithSessionId: null }
  if (matches.length > 1) {
    return { conflictWithSessionId: null, conflictAmbiguous: true, conflictCandidateIds: matches.map((s) => s.id) }
  }
  const { id, type, host, port, username, groupId, updatedAt } = matches[0]
  return {
    conflictWithSessionId: id,
    conflictTarget: { type, host, port, username, groupPath: groupPathNames(groups, groupId), updatedAt }
  }
}

function parseGroupPathField(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error('分组路径格式无效')
  if (raw.length > MAX_GROUP_DEPTH) {
    throw new Error(`分组路径超过 ${MAX_GROUP_DEPTH} 层`)
  }
  const result: string[] = []
  for (const segment of raw) {
    result.push(normalizeGroupName(segment))
  }
  return result
}

function parseGroupOrderField(raw: unknown, depth: number, warnings: string[]): number[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length !== depth) {
    warnings.push('分组顺序格式无效，已忽略')
    return undefined
  }
  const result: number[] = []
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      warnings.push('分组顺序格式无效，已忽略')
      return undefined
    }
    result.push(item)
  }
  return result
}

function buildCandidateFromObject(
  raw: unknown,
  existingSessions: SessionRecord[],
  groups: SessionGroupRecord[] = []
): SessionImportCandidate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('会话格式无效')
  }
  const o = raw as Record<string, unknown>
  const exportKey = typeof o.exportKey === 'string' ? o.exportKey.trim() : ''
  if (!exportKey) throw new Error('缺少导出键')
  if (exportKey.length > 256) throw new Error('导出键过长')
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  if (!name) throw new Error('名称不能为空')
  if (name.length > 200) throw new Error('名称过长')
  if (o.type !== 'ssh' && o.type !== 'rdp') throw new Error('无效的会话类型')
  const type: SessionType = o.type
  const host = type === 'rdp' ? validateRdpHost(o.host) : validateHost(o.host, '主机')
  const port = validatePort(o.port, '端口')
  let username = ''
  if (o.username !== undefined && o.username !== null) {
    if (typeof o.username !== 'string') throw new Error('无效的用户名')
    if (type === 'rdp') {
      username = validateRdpUsername(o.username)
    } else {
      username = o.username.trim()
      if (username.length > 255) throw new Error('用户名过长')
    }
  }
  if (o.authType !== 'password' && o.authType !== 'key') {
    throw new Error('无效的认证方式')
  }
  const authType = type === 'ssh' ? o.authType : 'password'
  let keyPath: string | null = null
  if (authType === 'key' && o.keyPath !== undefined && o.keyPath !== null) {
    if (typeof o.keyPath !== 'string') throw new Error('无效的私钥路径')
    keyPath = o.keyPath.trim() || null
  }
  if (authType === 'key' && !keyPath) throw new Error('私钥认证需要提供密钥路径')

  let jumpExportKey: string | null = null
  const warnings: string[] = []
  if (o.jumpExportKey !== undefined && o.jumpExportKey !== null && o.jumpExportKey !== '') {
    if (typeof o.jumpExportKey !== 'string') throw new Error('无效的跳板机引用')
    const trimmed = o.jumpExportKey.trim()
    if (trimmed) {
      if (type !== 'ssh') {
        warnings.push('只有 SSH 会话可以设置跳板机，已忽略跳板机')
      } else {
        jumpExportKey = trimmed
      }
    }
  }

  const proxy = normalizeProxyFields(type, o)

  const portForwards: SessionExportPortForward[] = []
  if (type === 'ssh' && o.portForwards !== undefined && o.portForwards !== null) {
    if (!Array.isArray(o.portForwards)) {
      warnings.push('端口转发列表格式无效，已忽略')
    } else {
      const limited = o.portForwards.slice(0, 100)
      if (o.portForwards.length > 100) warnings.push('端口转发规则过多，仅导入前 100 条')
      for (const item of limited) {
        const forward = normalizeForward(item, warnings)
        if (forward) portForwards.push(forward)
      }
    }
  }

  const groupPath = parseGroupPathField(o.groupPath)
  const groupOrder =
    groupPath && groupPath.length > 0
      ? parseGroupOrderField(o.groupOrder, groupPath.length, warnings)
      : undefined

  let isFavorite: boolean | undefined
  if (o.isFavorite !== undefined) {
    if (typeof o.isFavorite !== 'boolean') throw new Error('无效的收藏设置')
    isFavorite = o.isFavorite
  }
  let note: string | undefined
  if (o.note !== undefined) note = normalizeNote(o.note)
  let tags: string[] | undefined
  if (o.tags !== undefined) tags = normalizeTags(o.tags)
  let color: SessionColor | null | undefined
  if (o.color !== undefined) color = validateSessionColor(o.color)
  let rdpOptions: RdpOptions | undefined
  if (type === 'rdp' && o.rdpOptions !== undefined && o.rdpOptions !== null) {
    rdpOptions = sanitizeImportedRdpOptions(o.rdpOptions)
  }

  const conflict = findConflictMatches({ name, groupPath }, existingSessions, groups)
  const candidate: SessionImportCandidate = {
    exportKey,
    name,
    type,
    host,
    port,
    username,
    authType,
    keyPath,
    jumpExportKey,
    proxyType: proxy.proxyType,
    proxyHost: proxy.proxyHost,
    proxyPort: proxy.proxyPort,
    proxyUsername: proxy.proxyUsername,
    portForwards,
    ...conflict,
    warnings
  }
  if (conflict.conflictCandidateIds) {
    warnings.push(`存在多个同名会话候选，无法自动匹配（${conflict.conflictCandidateIds.length} 个）`)
  }
  if (groupPath) candidate.groupPath = groupPath
  if (groupOrder) candidate.groupOrder = groupOrder
  if (isFavorite !== undefined) candidate.isFavorite = isFavorite
  if (note !== undefined) candidate.note = note
  if (tags !== undefined) candidate.tags = tags
  if (color !== undefined) candidate.color = color
  if (rdpOptions !== undefined) candidate.rdpOptions = rdpOptions
  return candidate
}

export interface BuildSessionExportOptions {
  sessions: SessionRecord[]
  portForwards: PortForwardRecord[]
  groups?: SessionGroupRecord[]
  selectedIds?: string[] | null
  includeNotes?: boolean
  appVersion: string
  exportedAt?: string
}

export interface BuildSessionExportResult {
  payload: SessionExportPayload
  warnings: string[]
}

/**
 * Builds a strictly whitelisted export payload. Never reads secrets,
 * proxy ciphertext or private key file contents.
 */
export function buildSessionExportPayload(
  options: BuildSessionExportOptions
): BuildSessionExportResult {
  if (!options || typeof options !== 'object') throw new Error('无效的导出参数')
  const allSessions = Array.isArray(options.sessions) ? options.sessions : []
  const allForwards = Array.isArray(options.portForwards) ? options.portForwards : []
  const allGroups = Array.isArray(options.groups) ? options.groups : []
  const includeNotes = options.includeNotes === true
  const selectedSet = Array.isArray(options.selectedIds)
    ? new Set(options.selectedIds.filter((id): id is string => typeof id === 'string'))
    : null
  const chosenRaw = selectedSet ? allSessions.filter((s) => selectedSet.has(s.id)) : allSessions
  if (chosenRaw.length > MAX_IMPORT_SESSIONS) throw new Error('单次导出的会话数量过多')
  const warnings: string[] = []
  if (selectedSet) {
    const knownIds = new Set(allSessions.map((s) => s.id))
    let missing = 0
    for (const id of selectedSet) {
      if (!knownIds.has(id)) missing += 1
    }
    if (missing > 0) warnings.push(`有 ${missing} 个所选会话不存在，已忽略`)
  }

  const originalIndex = new Map<string, number>()
  allSessions.forEach((session, index) => originalIndex.set(session.id, index))

  // Group ids in display tree pre-order so exported sessions keep relative order.
  const groupRank = new Map<string, number>()
  if (allGroups.length > 0) {
    const orderedGroups = flattenTreeGroups(buildSessionTree(allGroups, allSessions))
    orderedGroups.forEach((group, index) => groupRank.set(group.id, index))
  }
  const groupRankOf = (session: SessionRecord): number => {
    if (!session.groupId) return Number.MAX_SAFE_INTEGER
    return groupRank.get(session.groupId) ?? Number.MAX_SAFE_INTEGER
  }
  const chosen = [...chosenRaw].sort((a, b) => {
    const ga = groupRankOf(a)
    const gb = groupRankOf(b)
    if (ga !== gb) return ga - gb
    if (
      typeof a.sortOrder === 'number' &&
      typeof b.sortOrder === 'number' &&
      a.sortOrder !== b.sortOrder
    ) {
      return a.sortOrder - b.sortOrder
    }
    const ai = originalIndex.get(a.id) ?? 0
    const bi = originalIndex.get(b.id) ?? 0
    return ai - bi
  })

  // Map group paths to their actual group records for relative groupOrder.
  const groupByPathKey = new Map<string, SessionGroupRecord>()
  for (const group of allGroups) {
    const pathList = groupPathNames(allGroups, group.id)
    if (pathList.length > 0) groupByPathKey.set(pathList.join('\u0000'), group)
  }
  const pathsById = new Map<string, string[]>()
  let maxDepth = 0
  for (const session of chosen) {
    if (!session.groupId) continue
    const names = groupPathNames(allGroups, session.groupId)
    if (names.length > 0) {
      pathsById.set(session.id, names)
      maxDepth = Math.max(maxDepth, names.length)
    }
  }
  const relativeRanks: Array<Map<string, number>> = []
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const prefixSet = new Set<string>()
    for (const names of pathsById.values()) {
      if (names.length > depth) prefixSet.add(names.slice(0, depth + 1).join('\u0000'))
    }
    const entries = [...prefixSet].sort((a, b) => {
      const ga = groupByPathKey.get(a)
      const gb = groupByPathKey.get(b)
      const ao = ga?.sortOrder ?? 0
      const bo = gb?.sortOrder ?? 0
      if (ao !== bo) return ao - bo
      const aid = ga?.id ?? a
      const bid = gb?.id ?? b
      return aid < bid ? -1 : aid > bid ? 1 : 0
    })
    const rankMap = new Map<string, number>()
    entries.forEach((key, index) => rankMap.set(key, index))
    relativeRanks.push(rankMap)
  }

  const keyBySessionId = new Map<string, string>()
  for (const session of chosen) keyBySessionId.set(session.id, session.id)

  const sessions: SessionExportPayload['sessions'] = chosen.map((session) => {
    let jumpExportKey: string | null = null
    if (session.type === 'ssh' && session.jumpSessionId) {
      const mapped = keyBySessionId.get(session.jumpSessionId)
      if (mapped) jumpExportKey = mapped
      else warnings.push(`会话“${session.name}”的跳板机不在导出范围内，已置为直连`)
    }
    const forwards = allForwards
      .filter((forward) => forward.sessionId === session.id)
      .map<SessionExportPortForward>((forward) => ({
        name: forward.name,
        type: forward.type,
        bindHost: forward.bindHost,
        bindPort: forward.bindPort,
        targetHost: forward.targetHost,
        targetPort: forward.targetPort,
        autoStart: forward.autoStart
      }))
    const isSsh = session.type === 'ssh'
    const exported: SessionExportPayload['sessions'][number] = {
      exportKey: session.id,
      name: session.name,
      type: session.type,
      host: session.host,
      port: session.port,
      username: session.username,
      authType: isSsh ? session.authType : 'password',
      keyPath: isSsh && session.authType === 'key' ? session.keyPath : null,
      jumpExportKey,
      proxyType: isSsh ? session.proxyType : 'none',
      proxyHost: isSsh && session.proxyType !== 'none' ? session.proxyHost : '',
      proxyPort: isSsh && session.proxyType !== 'none' ? session.proxyPort : 0,
      proxyUsername: isSsh && session.proxyType !== 'none' ? session.proxyUsername : '',
      portForwards: isSsh ? forwards : []
    }
    if (session.groupId === null) exported.groupPath = []
    const pathNames = pathsById.get(session.id)
    if (pathNames && pathNames.length > 0) {
      exported.groupPath = [...pathNames]
      exported.groupOrder = pathNames.map((_, depth) => {
        const key = pathNames.slice(0, depth + 1).join('\u0000')
        return relativeRanks[depth]?.get(key) ?? 0
      })
    }
    if (typeof session.isFavorite === 'boolean') exported.isFavorite = session.isFavorite
    if (includeNotes && typeof session.note === 'string') exported.note = session.note
    if (Array.isArray(session.tags)) exported.tags = [...session.tags]
    if (session.color !== undefined) exported.color = session.color
    if (session.type === 'rdp' && session.rdpOptions) {
      exported.rdpOptions = portableRdpOptions(session.rdpOptions)
    }
    return exported
  })

  return {
    payload: {
      schemaVersion: 1,
      exportedAt: options.exportedAt ?? new Date().toISOString(),
      appVersion: options.appVersion ?? '',
      sessions
    },
    warnings
  }
}

export interface ParseSessionImportOptions {
  filePath?: string
  existingSessions?: SessionRecord[]
  groups?: SessionGroupRecord[]
}

export function parseSessionImportJson(
  raw: string,
  options: ParseSessionImportOptions = {}
): SessionImportPreview {
  if (typeof raw !== 'string') throw new Error('无效的 JSON 文件')
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_JSON_BYTES) {
    throw new Error('导入文件过大（上限 5 MB）')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('无效的 JSON 文件')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('无效的 JSON 文件')
  }
  const root = parsed as Record<string, unknown>
  if (root.schemaVersion !== 1) throw new Error('不支持的导入文件版本')
  if (!Array.isArray(root.sessions)) throw new Error('导入文件缺少会话列表')
  if (root.sessions.length > MAX_IMPORT_SESSIONS) {
    throw new Error(`导入文件包含过多会话（上限 ${MAX_IMPORT_SESSIONS} 条）`)
  }

  const existingSessions = options.existingSessions ?? []
  const groups = options.groups ?? []
  const warnings: string[] = []
  const candidates: SessionImportCandidate[] = []
  const seenKeys = new Set<string>()

  root.sessions.forEach((item, index) => {
    try {
      const candidate = buildCandidateFromObject(item, existingSessions, groups)
      if (seenKeys.has(candidate.exportKey)) {
        warnings.push(`第 ${index + 1} 条会话的导出键“${candidate.exportKey}”重复，已跳过`)
        return
      }
      seenKeys.add(candidate.exportKey)
      candidates.push(candidate)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      warnings.push(`第 ${index + 1} 条会话已跳过：${message}`)
    }
  })

  // Resolve jump references and reject cycles.
  const byKey = new Map(candidates.map((c) => [c.exportKey, c]))
  for (const candidate of candidates) {
    if (!candidate.jumpExportKey) continue
    const target = byKey.get(candidate.jumpExportKey)
    if (!target) {
      warnings.push(
        `会话“${candidate.name}”引用的跳板机“${candidate.jumpExportKey}”不存在，已置为直连`
      )
      candidate.warnings.push('引用的跳板机不存在，已置为直连')
      candidate.jumpExportKey = null
    } else if (target.type !== 'ssh') {
      warnings.push(`会话“${candidate.name}”的跳板机“${target.name}”不是 SSH 会话，已置为直连`)
      candidate.warnings.push('跳板机不是 SSH 会话，已置为直连')
      candidate.jumpExportKey = null
    }
  }

  const lookup = (id: string) => {
    const candidate = byKey.get(id)
    if (!candidate) return undefined
    return {
      id: candidate.exportKey,
      name: candidate.name,
      type: candidate.type,
      jumpSessionId: candidate.jumpExportKey
    }
  }
  for (const candidate of candidates) {
    if (candidate.type !== 'ssh') continue
    resolveJumpChain(candidate.exportKey, lookup)
  }

  return {
    source: 'json',
    filePath: options.filePath ?? '',
    candidates,
    warnings
  }
}

/* ------------------------------------------------------------------ */
/* ~/.ssh/config parser                                                */
/* ------------------------------------------------------------------ */

interface RawConfigBlock {
  patterns: string[]
  lines: Array<{ key: string; value: string }>
  warnings: string[]
}

function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function tokenizeArgs(input: string): string[] {
  const result: string[] = []
  let current = ''
  let quote: string | null = null
  let inToken = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[i + 1]
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else if (/\s/.test(ch)) {
      if (inToken) {
        result.push(current)
        current = ''
        inToken = false
      }
    } else {
      current += ch
      inToken = true
    }
  }
  if (inToken) result.push(current)
  return result
}

function parseDirectiveLine(line: string): { key: string; value: string } | null {
  const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/.exec(line)
  if (!match) {
    const bare = /^\s*([A-Za-z][A-Za-z0-9]*)\s*$/.exec(line)
    if (bare) return { key: bare[1].toLowerCase(), value: '' }
    return null
  }
  return { key: match[1].toLowerCase(), value: match[2].trim() }
}

function expandHome(value: string, homeDir: string): string {
  if (value === '~') return homeDir
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homeDir, value.slice(2))
  }
  return value
}

function pushUnique(list: string[], message: string): void {
  if (!list.includes(message)) list.push(message)
}

function parseBindHostPort(token: string): { host: string; port: number } {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('缺少绑定端口')
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1) throw new Error('IPv6 地址格式无效')
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    if (!rest.startsWith(':')) throw new Error('缺少绑定端口')
    return { host: validateHost(host, '监听地址'), port: validatePort(rest.slice(1), '监听端口') }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon === -1) {
    return { host: '127.0.0.1', port: validatePort(trimmed, '监听端口') }
  }
  const host = trimmed.slice(0, colon)
  const port = trimmed.slice(colon + 1)
  return {
    host: host ? validateHost(host, '监听地址') : '127.0.0.1',
    port: validatePort(port, '监听端口')
  }
}

function parseTargetHostPort(token: string): { host: string; port: number } {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('缺少目标地址')
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1) throw new Error('IPv6 地址格式无效')
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    if (!rest.startsWith(':')) throw new Error('缺少目标端口')
    return { host: validateHost(host, '目标主机'), port: validatePort(rest.slice(1), '目标端口') }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon === -1) throw new Error('目标地址缺少端口')
  const host = trimmed.slice(0, colon)
  const port = trimmed.slice(colon + 1)
  return { host: validateHost(host, '目标主机'), port: validatePort(port, '目标端口') }
}

function parseForwardDirective(
  key: string,
  value: string
): SessionExportPortForward | null {
  const tokens = tokenizeArgs(value)
  if (key === 'dynamicforward') {
    if (tokens.length < 1) return null
    const { host, port } = parseBindHostPort(tokens[0])
    return {
      name: '',
      type: 'dynamic',
      bindHost: host,
      bindPort: port,
      targetHost: '',
      targetPort: 0,
      autoStart: false
    }
  }
  if (tokens.length < 2) return null
  const { host: bindHost, port: bindPort } = parseBindHostPort(tokens[0])
  const { host: targetHost, port: targetPort } = parseTargetHostPort(tokens[1])
  return {
    name: '',
    type: key === 'localforward' ? 'local' : 'remote',
    bindHost,
    bindPort,
    targetHost,
    targetPort,
    autoStart: false
  }
}

interface ParsedProxyHop {
  user?: string
  host: string
  port?: number
}

function parseProxyHop(token: string): ParsedProxyHop {
  let rest = token.trim()
  let user: string | undefined
  const at = rest.lastIndexOf('@')
  if (at !== -1) {
    user = rest.slice(0, at) || undefined
    rest = rest.slice(at + 1)
  }
  let host: string
  let port: number | undefined
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']')
    if (end === -1) throw new Error('跳板机 IPv6 地址格式无效')
    host = rest.slice(1, end)
    const tail = rest.slice(end + 1)
    if (tail.startsWith(':')) port = validatePort(tail.slice(1), '跳板机端口')
  } else {
    const firstColon = rest.indexOf(':')
    const lastColon = rest.lastIndexOf(':')
    if (firstColon !== -1 && firstColon === lastColon) {
      host = rest.slice(0, firstColon)
      port = validatePort(rest.slice(firstColon + 1), '跳板机端口')
    } else {
      host = rest
    }
  }
  if (!host) throw new Error('跳板机主机不能为空')
  return { user, host, port }
}

export interface ParseSshConfigOptions {
  filePath?: string
  existingSessions?: SessionRecord[]
  groups?: SessionGroupRecord[]
  homeDir?: string
  defaultUser?: string
}

/**
 * Parses OpenSSH client config text into import candidates. Never executes
 * ProxyCommand / LocalCommand / Match exec; such directives are reported in
 * warnings and ignored.
 */
export function parseSshConfigText(
  text: string,
  options: ParseSshConfigOptions = {}
): SessionImportPreview {
  if (typeof text !== 'string') throw new Error('无效的 SSH 配置文件')
  if (Buffer.byteLength(text, 'utf8') > MAX_SSH_CONFIG_BYTES) {
    throw new Error('SSH 配置文件过大（上限 1 MB）')
  }
  const homeDir = options.homeDir ?? os.homedir()
  const defaultUser = options.defaultUser ?? DEFAULT_USER
  const existingSessions = options.existingSessions ?? []
  const groups = options.groups ?? []
  const warnings: string[] = []

  const rawBlocks: RawConfigBlock[] = []
  const globalBlock: RawConfigBlock = { patterns: ['*'], lines: [], warnings: [] }
  let current: RawConfigBlock | null = null
  let skippingMatch = false

  const lines = text.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = stripComment(rawLine).trim()
    if (!line) continue
    const directive = parseDirectiveLine(line)
    if (!directive) continue
    const { key, value } = directive

    if (key === 'host') {
      if (current) rawBlocks.push(current)
      skippingMatch = false
      const patterns = tokenizeArgs(value)
      current = { patterns, lines: [], warnings: [] }
      if (patterns.length === 0) {
        pushUnique(warnings, 'Host 指令缺少模式，已跳过该配置块')
      }
      continue
    }
    if (key === 'match') {
      if (current) {
        rawBlocks.push(current)
        current = null
      }
      skippingMatch = true
      pushUnique(warnings, '已忽略 Match 块（安全策略不自动执行条件匹配）')
      continue
    }
    if (key === 'include') {
      pushUnique(warnings, '已忽略 Include 指令（首版仅支持单文件，请直接选择子文件导入）')
      continue
    }
    if (key === 'proxycommand') {
      const message = '已忽略 ProxyCommand（安全策略不自动执行外部命令）'
      pushUnique(warnings, message)
      if (current) pushUnique(current.warnings, message)
      else pushUnique(globalBlock.warnings, message)
      continue
    }
    if (key === 'localcommand' || key === 'remotecommand') {
      const label = key === 'localcommand' ? 'LocalCommand' : 'RemoteCommand'
      const message = `已忽略 ${label}（安全策略不自动执行外部命令）`
      pushUnique(warnings, message)
      if (current) pushUnique(current.warnings, message)
      else pushUnique(globalBlock.warnings, message)
      continue
    }
    if (skippingMatch) continue

    if (current) current.lines.push({ key, value })
    else globalBlock.lines.push({ key, value })
  }
  if (current) rawBlocks.push(current)

  const defaults: {
    user: string
    port: number
    identityFiles: string[]
  } = { user: defaultUser, port: 22, identityFiles: [] }

  const applyDefaults = (block: RawConfigBlock): void => {
    for (const { key, value } of block.lines) {
      if (key === 'user' && value) {
        defaults.user = value.trim()
      } else if (key === 'port' && value) {
        try {
          defaults.port = validatePort(value, '端口')
        } catch {
          pushUnique(warnings, `Host * 的 Port 配置无效：${value}`)
        }
      } else if (key === 'identityfile' && value) {
        defaults.identityFiles.push(expandHome(value.trim(), homeDir))
      }
    }
  }

  // Global top-level directives and Host * blocks provide defaults for all hosts.
  applyDefaults(globalBlock)
  const normalBlocks: RawConfigBlock[] = []
  for (const block of rawBlocks) {
    if (block.patterns.length === 0) continue
    if (block.patterns.length === 1 && block.patterns[0] === '*') {
      applyDefaults(block)
      continue
    }
    if (block.patterns.some((pattern) => /[*?!]/.test(pattern))) {
      pushUnique(warnings, `已跳过通配符 Host 块：${block.patterns.join(' ')}`)
      continue
    }
    normalBlocks.push(block)
  }

  const candidates: SessionImportCandidate[] = []
  const aliasToKey = new Map<string, string>()
  const rawProxyJump = new Map<string, string>()
  const usedKeys = new Set<string>()

  const makeKey = (base: string): string => {
    let key = base
    let counter = 2
    while (usedKeys.has(key)) {
      key = `${base}#${counter}`
      counter += 1
    }
    usedKeys.add(key)
    return key
  }

  const firstValue = (lines: Array<{ key: string; value: string }>, key: string): string | undefined => {
    const found = lines.find((line) => line.key === key)
    return found ? found.value : undefined
  }

  for (const block of normalBlocks) {
    const hostNameRaw = firstValue(block.lines, 'hostname')
    const portRaw = firstValue(block.lines, 'port')
    let port = defaults.port
    if (portRaw !== undefined && portRaw !== '') {
      try {
        port = validatePort(portRaw, '端口')
      } catch {
        pushUnique(warnings, `Host ${block.patterns.join(' ')} 的 Port 配置无效，已使用默认端口`)
      }
    }
    const userRaw = firstValue(block.lines, 'user')
    const username = userRaw !== undefined && userRaw !== '' ? userRaw.trim() : defaults.user

    const identityValues = block.lines
      .filter((line) => line.key === 'identityfile' && line.value)
      .map((line) => expandHome(line.value.trim(), homeDir))
    const effectiveIdentity = identityValues.length > 0 ? identityValues : defaults.identityFiles
    const authType: 'password' | 'key' = effectiveIdentity.length > 0 ? 'key' : 'password'
    const keyPath = effectiveIdentity.length > 0 ? effectiveIdentity[0] : null

    const proxyJumpRaw = firstValue(block.lines, 'proxyjump')

    const forwards: SessionExportPortForward[] = []
    const forwardWarnings: string[] = []
    for (const line of block.lines) {
      if (
        line.key !== 'localforward' &&
        line.key !== 'remoteforward' &&
        line.key !== 'dynamicforward'
      ) {
        continue
      }
      try {
        const parsedForward = parseForwardDirective(line.key, line.value)
        if (!parsedForward) {
          forwardWarnings.push(`已跳过无效的 ${line.key} 配置：${line.value}`)
        } else {
          forwards.push(parsedForward)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        forwardWarnings.push(`已跳过无效的 ${line.key} 配置：${message}`)
      }
    }
    for (const warning of forwardWarnings) pushUnique(warnings, warning)

    for (const alias of block.patterns) {
      const exportKey = makeKey(alias)
      if (!aliasToKey.has(alias.toLowerCase())) aliasToKey.set(alias.toLowerCase(), exportKey)
      const candidateWarnings = [...block.warnings, ...forwardWarnings]
      if (identityValues.length > 1) {
        candidateWarnings.push(`Host “${alias}” 配置了多个 IdentityFile，仅使用第一个`)
      }
      const host = hostNameRaw && hostNameRaw.trim() ? hostNameRaw.trim() : alias
      const conflict = findConflictMatches({ name: alias }, existingSessions, groups)
      const candidate: SessionImportCandidate = {
        exportKey,
        name: alias,
        type: 'ssh',
        host,
        port,
        username,
        authType,
        keyPath,
        jumpExportKey: null,
        proxyType: 'none',
        proxyHost: '',
        proxyPort: 0,
        proxyUsername: '',
        portForwards: forwards.map((forward) => ({ ...forward })),
        ...conflict,
        warnings: candidateWarnings
      }
      candidates.push(candidate)
      if (proxyJumpRaw && proxyJumpRaw.trim()) {
        rawProxyJump.set(exportKey, proxyJumpRaw.trim())
      }
    }
  }

  // Resolve ProxyJump chains (including synthesized inline jump candidates).
  const byKey = new Map(candidates.map((c) => [c.exportKey, c]))
  const inlineByToken = new Map<string, string>()
  const inlineCandidates: SessionImportCandidate[] = []

  const resolveHop = (
    hop: ParsedProxyHop,
    token: string
  ): string => {
    const aliasKey = aliasToKey.get(hop.host.toLowerCase())
    if (aliasKey) return aliasKey
    const inlineTokenKey = `${hop.user ?? ''}@${hop.host}:${hop.port ?? 22}`
    const existingInline = inlineByToken.get(inlineTokenKey)
    if (existingInline) return existingInline
    const exportKey = makeKey(`jump:${hop.host}:${hop.port ?? 22}`)
    const inlineCandidate: SessionImportCandidate = {
      exportKey,
      name: hop.host,
      type: 'ssh',
      host: hop.host,
      port: hop.port ?? 22,
      username: hop.user ?? defaultUser,
      authType: 'password',
      keyPath: null,
      jumpExportKey: null,
      proxyType: 'none',
      proxyHost: '',
      proxyPort: 0,
      proxyUsername: '',
      portForwards: [],
      ...findConflictMatches({ name: hop.host }, existingSessions, groups),
      warnings: [`已为内联跳板 ${token} 自动创建会话`]
    }
    inlineByToken.set(inlineTokenKey, exportKey)
    inlineCandidates.push(inlineCandidate)
    byKey.set(exportKey, inlineCandidate)
    pushUnique(warnings, `已为内联跳板 ${token} 自动创建会话`)
    return exportKey
  }

  for (const candidate of [...candidates]) {
    const rawJump = rawProxyJump.get(candidate.exportKey)
    if (!rawJump) continue
    if (rawJump.toLowerCase() === 'none') continue
    const hopTokens = rawJump
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (hopTokens.length === 0) continue
    try {
      const hopKeys: string[] = []
      for (const token of hopTokens) {
        const hop = parseProxyHop(token)
        hopKeys.push(resolveHop(hop, token))
      }
      candidate.jumpExportKey = hopKeys[hopKeys.length - 1]
      for (let i = 1; i < hopKeys.length; i += 1) {
        const hopCandidate = byKey.get(hopKeys[i])
        if (!hopCandidate) continue
        if (hopCandidate.jumpExportKey && hopCandidate.jumpExportKey !== hopKeys[i - 1]) {
          const message = `跳板“${hopCandidate.name}”存在冲突的上级跳板声明，保留首个配置`
          pushUnique(hopCandidate.warnings, message)
          pushUnique(warnings, message)
        } else {
          hopCandidate.jumpExportKey = hopKeys[i - 1]
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      candidate.warnings.push(`ProxyJump 配置无效（${message}），已置为直连`)
      pushUnique(warnings, `ProxyJump 配置无效（${message}）`)
    }
  }

  const allCandidates = [...inlineCandidates, ...candidates]
  if (allCandidates.length > MAX_IMPORT_SESSIONS) throw new Error('导入文件包含过多会话（上限 500 条）')
  // Validate jump chains; cycles or excessive depth fall back to direct connect with warnings.
  const allByKey = new Map(allCandidates.map((c) => [c.exportKey, c]))
  const lookup = (id: string) => {
    const candidate = allByKey.get(id)
    if (!candidate) return undefined
    return {
      id: candidate.exportKey,
      name: candidate.name,
      type: candidate.type,
      jumpSessionId: candidate.jumpExportKey
    }
  }
  for (const candidate of allCandidates) {
    if (!candidate.jumpExportKey) continue
    try {
      resolveJumpChain(candidate.exportKey, lookup)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      candidate.warnings.push(`跳板链配置无效（${message}），已置为直连`)
      pushUnique(warnings, `跳板链配置无效（${message}）`)
      candidate.jumpExportKey = null
    }
  }

  return {
    source: 'ssh-config',
    filePath: options.filePath ?? '',
    candidates: allCandidates,
    warnings
  }
}

/* ------------------------------------------------------------------ */
/* Import commit                                                       */
/* ------------------------------------------------------------------ */

export interface SessionTransferDeps {
  listSessions: () => SessionRecord[]
  saveSession: (input: SessionInput) => Promise<SessionRecord> | SessionRecord
  savePortForward: (input: PortForwardInput) => PortForwardRecord
  listSessionGroups?: () => SessionGroupRecord[]
  saveSessionGroup?: (input: SessionGroupInput) => SessionGroupRecord
  pruneEmptyImportedGroups?: (ids: readonly string[]) => number
  hasMcpGrant?: (sessionId: string) => boolean
  arrangeSessionOrder?: (entries: Array<{ id: string; groupId: string | null }>) => void
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base
  let counter = 2
  while (used.has(name)) {
    name = `${base} (${counter})`
    counter += 1
  }
  used.add(name)
  return name
}

type ImportAction =
  | { kind: 'skip'; targetId: string | null; warning?: string }
  | { kind: 'create' }
  | { kind: 'overwrite'; target: SessionRecord }
  | { kind: 'reject'; warning: string }

function compareOrderArrays(a?: number[], b?: number[]): number {
  const left = a ?? []
  const right = b ?? []
  const len = Math.max(left.length, right.length)
  for (let i = 0; i < len; i += 1) {
    const av = left[i] ?? Number.MAX_SAFE_INTEGER
    const bv = right[i] ?? Number.MAX_SAFE_INTEGER
    if (av !== bv) return av - bv
  }
  return 0
}

/**
 * Commits selected import candidates into the session store. Handles conflict
 * modes, topological ordering of jump chains, group path creation and
 * port-forward creation. Credentials and proxy secrets are never written;
 * overwrite preserves them only when target and identity stay unchanged.
 */
export async function commitSessionImport(
  input: SessionImportCommitInput,
  deps: SessionTransferDeps
): Promise<SessionImportResult> {
  if (!input || typeof input !== 'object') throw new Error('无效的导入参数')
  if (
    !deps ||
    typeof deps.listSessions !== 'function' ||
    typeof deps.saveSession !== 'function' ||
    typeof deps.savePortForward !== 'function'
  ) {
    throw new Error('导入依赖未初始化')
  }
  const mode: SessionImportConflictMode = input.conflictMode
  if (mode !== 'skip' && mode !== 'duplicate' && mode !== 'overwrite') {
    throw new Error('无效的冲突处理策略')
  }
  const rawCandidates = Array.isArray(input.candidates) ? input.candidates : []
  const selectedKeys = Array.isArray(input.selectedKeys)
    ? input.selectedKeys.filter((key): key is string => typeof key === 'string')
    : []
  if (rawCandidates.length > MAX_IMPORT_SESSIONS || selectedKeys.length > MAX_IMPORT_SESSIONS) {
    throw new Error('导入文件包含过多会话（上限 500 条）')
  }
  const selectedSet = new Set(selectedKeys)
  const warnings: string[] = []
  const existingAtStart = deps.listSessions()
  const initialGroups = deps.listSessionGroups ? deps.listSessionGroups() : []
  const existingById = new Map(existingAtStart.map((session) => [session.id, session]))

  // A preview describes what the user saw; it must never choose the write target.
  const previewConflict = new Map<string, SessionImportCandidate>()
  // Re-validate every selected candidate: renderer input is untrusted.
  const candidates: SessionImportCandidate[] = []
  const seenKeys = new Set<string>()
  for (const raw of rawCandidates) {
    if (!raw || typeof raw !== 'object') continue
    const rawKey = typeof (raw as { exportKey?: unknown }).exportKey === 'string'
      ? ((raw as { exportKey: string }).exportKey)
      : ''
    if (!selectedSet.has(rawKey)) continue
    try {
      const candidate = buildCandidateFromObject(raw, existingAtStart, initialGroups)
      if (seenKeys.has(candidate.exportKey)) throw new Error('无效的导入候选列表')
      seenKeys.add(candidate.exportKey)
      previewConflict.set(candidate.exportKey, raw)
      candidates.push(candidate)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      warnings.push(`会话“${rawKey || '未知'}”已跳过：${message}`)
    }
  }

  const byKey = new Map(candidates.map((c) => [c.exportKey, c]))
  const missingJump = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate.jumpExportKey) continue
    if (byKey.get(candidate.jumpExportKey)?.type !== 'ssh') {
      missingJump.add(candidate.exportKey)
      candidate.jumpExportKey = null
    }
  }

  // Topological ordering: dependencies (jump hosts) first; cycles are rejected.
  const ordered: SessionImportCandidate[] = []
  const state = new Map<string, 0 | 1 | 2>()
  const visit = (candidate: SessionImportCandidate): void => {
    const currentState = state.get(candidate.exportKey) ?? 0
    if (currentState === 2) return
    if (currentState === 1) throw new Error('跳板机配置存在循环引用')
    state.set(candidate.exportKey, 1)
    if (candidate.jumpExportKey) {
      const dependency = byKey.get(candidate.jumpExportKey)
      if (dependency) visit(dependency)
    }
    state.set(candidate.exportKey, 2)
    ordered.push(candidate)
  }
  for (const candidate of candidates) visit(candidate)

  const lookup = (id: string) => {
    const candidate = byKey.get(id)
    if (!candidate) return undefined
    return {
      id: candidate.exportKey,
      name: candidate.name,
      type: candidate.type,
      jumpSessionId: candidate.jumpExportKey
    }
  }
  for (const candidate of candidates) {
    if (candidate.type !== 'ssh') continue
    resolveJumpChain(candidate.exportKey, lookup)
  }

  const exportIndexByKey = new Map<string, number>()
  candidates.forEach((candidate, index) => exportIndexByKey.set(candidate.exportKey, index))

  // Plan each candidate's action against the commit-time snapshot.
  const actions = new Map<string, ImportAction>()
  for (const candidate of candidates) {
    const preview = previewConflict.get(candidate.exportKey)!
    const candidateConflictId = candidate.conflictWithSessionId
    const conflictAmbiguous = candidate.conflictAmbiguous === true
    const conflictTarget = candidateConflictId ? existingById.get(candidateConflictId) : undefined
    const targetChanged = preview.conflictWithSessionId !== candidateConflictId ||
      preview.conflictAmbiguous === true ||
      JSON.stringify(preview.conflictTarget) !== JSON.stringify(candidate.conflictTarget)

    if (mode === 'skip') {
      if (conflictAmbiguous) {
        actions.set(candidate.exportKey, {
          kind: 'skip',
          targetId: null,
          warning: `会话“${candidate.name}”存在多个同名候选，已跳过`
        })
      } else if (conflictTarget) {
        const sameHop = !targetChanged && candidate.type === 'ssh' && conflictTarget.type === 'ssh' &&
          candidate.host === conflictTarget.host && candidate.port === conflictTarget.port &&
          candidate.username === conflictTarget.username
        actions.set(candidate.exportKey, { kind: 'skip', targetId: sameHop ? conflictTarget.id : null })
      } else {
        actions.set(candidate.exportKey, { kind: 'create' })
      }
      continue
    }
    if (mode === 'duplicate') {
      actions.set(candidate.exportKey, { kind: 'create' })
      continue
    }

    // overwrite mode
    if (conflictAmbiguous) {
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”存在多个同名候选，无法确定覆盖目标，请重新预览或选择新建副本`
      })
      continue
    }
    if (targetChanged) {
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”的目标已变化，请重新预览后再导入`
      })
      continue
    }
    if (!conflictTarget) {
      actions.set(candidate.exportKey, { kind: 'create' })
      continue
    }
    if (conflictTarget.type !== candidate.type) {
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”协议不同，不能自动覆盖，请另建副本`
      })
      continue
    }
    const identityChanged =
      conflictTarget.host !== candidate.host ||
      conflictTarget.port !== candidate.port ||
      conflictTarget.username !== candidate.username ||
      conflictTarget.authType !== candidate.authType ||
      (conflictTarget.keyPath ?? null) !== (candidate.keyPath ?? null)
    const proxyChanged = conflictTarget.proxyType !== candidate.proxyType ||
      conflictTarget.proxyHost !== candidate.proxyHost || conflictTarget.proxyPort !== candidate.proxyPort ||
      conflictTarget.proxyUsername !== candidate.proxyUsername
    if ((proxyChanged && conflictTarget.hasProxySecret) ||
        (identityChanged && (conflictTarget.hasSecret || conflictTarget.hasProxySecret ||
          conflictTarget.authType === 'key' || deps.hasMcpGrant?.(conflictTarget.id)))) {
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”的目标或登录身份已改变，可能继承凭据或授权；请另建副本或先撤销授权`
      })
      continue
    }
    actions.set(candidate.exportKey, { kind: 'overwrite', target: conflictTarget })
  }

  // Do not silently replace an unresolved dependency with a direct connection.
  for (const candidate of ordered) {
    const action = actions.get(candidate.exportKey)
    if (action?.kind !== 'create' && action?.kind !== 'overwrite') continue
    const hop = candidate.jumpExportKey ? actions.get(candidate.jumpExportKey) : null
    if (missingJump.has(candidate.exportKey) || hop?.kind === 'reject' ||
        (hop?.kind === 'skip' && !hop.targetId)) {
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”的跳板机会话未能导入，请检查选择和冲突策略`
      })
    }
  }

  // Ensure target group paths exist only for candidates that will be written.
  const groupByPath = new Map<string, SessionGroupRecord>()
  for (const group of initialGroups) {
    const pathNames = groupPathNames(initialGroups, group.id)
    if (pathNames.length > 0) groupByPath.set(pathNames.join('\u0000'), group)
  }
  const groupIdByKey = new Map<string, string>()
  const createdGroupIds: string[] = []

  const ensureGroupPath = (pathNames: string[]): string | null => {
    if (pathNames.length === 0) return null
    const fullKey = pathNames.join('\u0000')
    const existingFull = groupByPath.get(fullKey)
    if (existingFull) return existingFull.id
    if (!deps.saveSessionGroup) {
      warnings.push('未配置分组存储，已导入为未分组')
      return null
    }
    let parentId: string | null = null
    for (let depth = 1; depth <= pathNames.length; depth += 1) {
      const prefix = pathNames.slice(0, depth)
      const key = prefix.join('\u0000')
      let group = groupByPath.get(key)
      if (!group) {
        group = deps.saveSessionGroup({ parentId, name: pathNames[depth - 1] })
        groupByPath.set(key, group)
        createdGroupIds.push(group.id)
      }
      parentId = group.id
    }
    return parentId
  }

  const writtenCandidates = candidates
    .filter((candidate) => {
      const action = actions.get(candidate.exportKey)
      return action?.kind === 'create' || action?.kind === 'overwrite'
    })
    .sort((a, b) => {
      const order = compareOrderArrays(a.groupOrder, b.groupOrder)
      if (order !== 0) return order
      return (exportIndexByKey.get(a.exportKey) ?? 0) - (exportIndexByKey.get(b.exportKey) ?? 0)
    })

  for (const candidate of writtenCandidates) {
    if (!candidate.groupPath || candidate.groupPath.length === 0) continue
    try {
      const groupId = ensureGroupPath(candidate.groupPath)
      if (groupId) groupIdByKey.set(candidate.exportKey, groupId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      actions.set(candidate.exportKey, {
        kind: 'reject',
        warning: `会话“${candidate.name}”创建目标分组失败：${message}`
      })
    }
  }

  const usedNames = new Set(existingAtStart.map((session) => session.name))

  const idByKey = new Map<string, string>()
  const createdForOrder: Array<{ id: string; groupId: string | null; exportIndex: number }> = []
  let created = 0
  let updated = 0
  let skipped = 0
  let failed = selectedSet.size - candidates.length
  let portForwardsCreated = 0

  for (const candidate of ordered) {
    const action = actions.get(candidate.exportKey)
    if (!action) continue
    if (action.kind === 'skip') {
      skipped += 1
      if (action.warning) warnings.push(action.warning)
      if (action.targetId) idByKey.set(candidate.exportKey, action.targetId)
      continue
    }
    if (action.kind === 'reject') {
      failed += 1
      warnings.push(action.warning)
      continue
    }
    const isOverwrite = action.kind === 'overwrite'
    if (isOverwrite) {
      const fresh = findConflictMatches(candidate, deps.listSessions(), deps.listSessionGroups?.() ?? [])
      if (fresh.conflictWithSessionId !== action.target.id ||
          JSON.stringify(fresh.conflictTarget) !== JSON.stringify(candidate.conflictTarget)) {
        failed += 1
        warnings.push(`会话“${candidate.name}”的目标已变化，请重新预览后再导入`)
        continue
      }
    }

    let jumpSessionId: string | null = null
    if (candidate.jumpExportKey) {
      jumpSessionId = idByKey.get(candidate.jumpExportKey) ?? null
      if (!jumpSessionId) {
        failed += 1
        warnings.push(`会话“${candidate.name}”的跳板机会话未能导入，请检查选择和冲突策略`)
        continue
      }
    }
    const isSsh = candidate.type === 'ssh'
    const proxyEnabled = isSsh && candidate.proxyType !== 'none'
    const baseInput: SessionInput = {
      name: candidate.name,
      type: candidate.type,
      host: candidate.host,
      port: candidate.port,
      username: candidate.username,
      authType: candidate.authType,
      keyPath: candidate.authType === 'key' ? candidate.keyPath : null,
      password: null,
      jumpSessionId: isSsh ? jumpSessionId : null,
      proxyType: isSsh ? candidate.proxyType : 'none',
      proxyHost: proxyEnabled ? candidate.proxyHost : '',
      proxyPort: proxyEnabled ? candidate.proxyPort : 0,
      proxyUsername: proxyEnabled ? candidate.proxyUsername : ''
      // proxyPassword/clearProxySecret intentionally omitted: overwrite keeps stored ciphertext.
    }
    if (candidate.groupPath && candidate.groupPath.length > 0) {
      baseInput.groupId = groupIdByKey.get(candidate.exportKey) ?? null
    }
    if (candidate.isFavorite !== undefined) baseInput.isFavorite = candidate.isFavorite
    if (candidate.note !== undefined) baseInput.note = candidate.note
    if (candidate.tags !== undefined) baseInput.tags = candidate.tags
    if (candidate.color !== undefined) baseInput.color = candidate.color
    if (candidate.type === 'rdp' && candidate.rdpOptions !== undefined) {
      baseInput.rdpOptions = candidate.rdpOptions
    }

    let targetSessionId: string
    if (isOverwrite) {
      try {
        const target = action.target
        const saved = await deps.saveSession({ ...baseInput, id: target.id, name: target.name })
        targetSessionId = saved.id
        updated += 1
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        failed += 1
        warnings.push(`会话“${candidate.name}”覆盖失败：${message}`)
        continue
      }
    } else {
      const name = mode === 'duplicate' && (candidate.conflictWithSessionId || candidate.conflictAmbiguous)
        ? uniqueName(candidate.name, usedNames)
        : candidate.name
      try {
        const saved = await deps.saveSession({ ...baseInput, name })
        targetSessionId = saved.id
        created += 1
        usedNames.add(saved.name)
        createdForOrder.push({
          id: saved.id,
          groupId: baseInput.groupId ?? null,
          exportIndex: exportIndexByKey.get(candidate.exportKey) ?? 0
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        failed += 1
        warnings.push(`会话“${candidate.name}”导入失败：${message}`)
        continue
      }
    }

    idByKey.set(candidate.exportKey, targetSessionId)

    for (const forward of candidate.portForwards) {
      try {
        deps.savePortForward({
          sessionId: targetSessionId,
          name: forward.name,
          type: forward.type,
          bindHost: forward.bindHost,
          bindPort: forward.bindPort,
          targetHost: forward.targetHost,
          targetPort: forward.targetPort,
          autoStart: forward.autoStart
        })
        portForwardsCreated += 1
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        warnings.push(
          `会话“${candidate.name}”的端口转发“${forward.name || forward.type}”导入失败：${message}`
        )
      }
    }
  }

  if (deps.arrangeSessionOrder && createdForOrder.length > 0) {
    createdForOrder.sort((a, b) => a.exportIndex - b.exportIndex)
    try {
      deps.arrangeSessionOrder(
        createdForOrder.map((entry) => ({ id: entry.id, groupId: entry.groupId }))
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      warnings.push(`导入会话排序保存失败：${message}`)
    }
  }

  let groupsCreated = createdGroupIds.length
  if (failed && groupsCreated && deps.pruneEmptyImportedGroups) {
    groupsCreated -= deps.pruneEmptyImportedGroups(createdGroupIds)
  }
  return { created, updated, skipped, failed, portForwardsCreated, groupsCreated, warnings }
}

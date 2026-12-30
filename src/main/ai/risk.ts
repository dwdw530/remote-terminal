import path from 'path'
import type { AiRiskLevel } from '@shared/types'

export interface RiskAssessment {
  risk: AiRiskLevel
  reason: string
}

/* ------------------------------------------------------------------ */
/* Path canonicalization and sensitive path boundaries                 */
/* ------------------------------------------------------------------ */

function normalizeAbsPath(input: string): string {
  let normalized = path.posix.normalize(input.startsWith('/') ? input : `/${input}`)
  if (!normalized.startsWith('/')) normalized = `/${normalized}`
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return normalized
}

/** Normalizes a `~` or `~/...` path while treating `~` as one root segment. */
function normalizeTildePath(input: string): string {
  if (input === '~') return '~'
  const suffix = input.startsWith('~/') ? input.slice(1) : input.slice(1)
  // Normalize '/~/foo/../bar' so '..' can never escape unnoticed.
  const normalized = path.posix.normalize(`/~${suffix.startsWith('/') ? suffix : `/${suffix}`}`)
  if (normalized === '/~' || normalized === '/~/') return '~'
  if (normalized.startsWith('/~/')) return `~/${normalized.slice(3)}`
  // Escaped above home: treat as an absolute path.
  return normalizeAbsPath(normalized)
}

function canonicalPathForMatch(input: string): string {
  const trimmed = typeof input === 'string' ? input.trim() : ''
  if (!trimmed || trimmed.includes('\0')) return ''
  if (trimmed === '~' || trimmed.startsWith('~/')) return normalizeTildePath(trimmed)
  if (trimmed.startsWith('/')) return normalizeAbsPath(trimmed)
  return normalizeAbsPath(trimmed)
}

/**
 * Shared canonicalizer used by both risk assessment and tool execution so the
 * path that is approved is exactly the path that executes.
 */
export function resolveRemotePath(raw: string, cwd: string): string {
  if (typeof raw !== 'string' || raw.includes('\0')) throw new Error('无效的远端路径')
  const p = raw.trim()
  const baseRaw = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '/'
  let base: string
  if (baseRaw === '~' || baseRaw.startsWith('~/')) base = normalizeTildePath(baseRaw)
  else base = normalizeAbsPath(baseRaw)

  if (!p) return base
  if (p === '~' || p.startsWith('~/')) return normalizeTildePath(p)
  if (p.startsWith('/')) return normalizeAbsPath(p)
  if (base === '~') return normalizeTildePath(`~/${p}`)
  if (base.startsWith('~/')) return normalizeTildePath(`${base}/${p}`)
  return normalizeAbsPath(path.posix.join(base, p))
}

/** Builds `cd <cwd> && command` while keeping `~` unquoted so the shell expands it. */
export function encodeCommandForCwd(command: string, cwd: string): string {
  if (!cwd || cwd === '/' || cwd === '~') return command
  if (cwd.startsWith('~/')) {
    const rest = cwd.slice(2)
    const quotedRest = `'${rest.replace(/'/g, `'\\''`)}'`
    return `cd ~/${quotedRest} && ${command}`
  }
  // Single-quote the directory so arbitrary characters cannot break out.
  const quoted = `'${cwd.replace(/'/g, `'\\''`)}'`
  return `cd ${quoted} && ${command}`
}

/** True when a path still contains an unexpanded `~` prefix (unsupported by SFTP tools). */
export function isUnexpandedSftpPath(resolvedPath: string): boolean {
  return resolvedPath === '~' || resolvedPath.startsWith('~/')
}

const SENSITIVE_WRITE_PATTERNS: RegExp[] = [
  /^\/etc(\/|$)/,
  /^\/boot(\/|$)/,
  /^\/bin(\/|$)/,
  /^\/sbin(\/|$)/,
  /^\/usr\/(bin|sbin|lib|lib64)(\/|$)/,
  /^\/lib(\/|$)/,
  /^\/var\/lib(\/|$)/,
  /^\/var\/spool\/cron(\/|$)/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)authorized_keys$/,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/,
  /^~\/\.(bashrc|profile|zshrc|ssh)(\/|$)/,
  /^\/root\/(\.(ssh|bashrc|profile|zshrc|aws|kube|docker|netrc|pgpass|my\.cnf|git-credentials|npmrc|pypirc)|crontab)(\/|$)/,
  /^\/opt\/.*\.(service|conf)$/,
  /^~\/\.(aws|kube|docker|netrc|pgpass|my\.cnf|git-credentials|npmrc|pypirc)(\/|$)/,
  /(^|\/)\.env(\..+)?$/,
  /(^|\/)secrets\.(yml|json)$/
]

/** True when a resolved remote path is a sensitive system or credential location for writes. */
export function isSensitivePath(resolvedPath: string): boolean {
  const normalized = canonicalPathForMatch(resolvedPath)
  if (!normalized) return false
  return SENSITIVE_WRITE_PATTERNS.some((re) => re.test(normalized))
}

const SENSITIVE_READ_PATTERNS: RegExp[] = [
  /^\/etc\/(shadow|gshadow)$/,
  /^\/etc\/sudoers(\.d(\/.*)?)?$/,
  /^\/etc\/ssh\/[^/]*_key$/,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)$/,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.env(\..+)?$/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.pgpass$/,
  /(^|\/)\.my\.cnf$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.pypirc$/,
  /(^|\/)\.aws\/credentials$/,
  /(^|\/)\.kube\/config$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)secrets\.(yml|json)$/,
  /^\/proc\/(?:[^/]+\/)?environ$/
]

/** True when a resolved remote path contains credentials that must not be read without confirmation. */
export function isSensitiveReadPath(resolvedPath: string): boolean {
  const normalized = canonicalPathForMatch(resolvedPath)
  if (!normalized) return false
  return SENSITIVE_READ_PATTERNS.some((re) => re.test(normalized))
}

/* ------------------------------------------------------------------ */
/* Shell lexical analysis and layered risk assessment                  */
/* ------------------------------------------------------------------ */

export interface ShellAnalysis {
  segments: string[]
  dangerousReason: string | null
  emptySegment: boolean
  unclosedQuote: boolean
}

function isBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /[\s;|&()]/.test(ch)
}

function isExemptRedirection(command: string, index: number): boolean {
  // index points at '>' in patterns 2>/dev/null, 2>&1, 1>&2.
  if (index < 1) return false
  const digit = command[index - 1]
  if (digit !== '1' && digit !== '2') return false
  if (!isBoundaryChar(command[index - 2])) return false
  const afterBoundary = (end: number): boolean => {
    const next = command[end]
    return next === undefined || /[\s;|&()]/.test(next)
  }
  if (digit === '2' && command.startsWith('>/dev/null', index)) {
    return afterBoundary(index + '>/dev/null'.length)
  }
  if (digit === '2' && command.startsWith('>&1', index)) {
    return afterBoundary(index + 3)
  }
  if (digit === '1' && command.startsWith('>&2', index)) {
    return afterBoundary(index + 3)
  }
  return false
}

function isFdDupAmpersand(command: string, index: number): boolean {
  // index points at '&' in 2>&1 / 1>&2.
  if (index < 2) return false
  if (command[index - 1] !== '>') return false
  const digit = command[index - 2]
  if (digit !== '1' && digit !== '2') return false
  if (!isBoundaryChar(command[index - 3])) return false
  const target = digit === '2' ? '1' : '2'
  if (command[index + 1] !== target) return false
  const next = command[index + 2]
  return next === undefined || /[\s;|&()]/.test(next)
}

export function analyzeShellCommand(command: string): ShellAnalysis {
  const segments: string[] = []
  let current = ''
  let state: 'normal' | 'single' | 'double' = 'normal'
  let unclosedQuote = false
  let emptySegment = false
  let hadOperator = false
  let dangerousReason: string | null = null

  const markDanger = (reason: string): void => {
    if (!dangerousReason) dangerousReason = reason
  }

  const finishSegment = (): void => {
    hadOperator = true
    if (current.trim()) segments.push(current)
    else emptySegment = true
    current = ''
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]

    if (state === 'single') {
      current += ch
      if (ch === "'") state = 'normal'
      continue
    }

    if (state === 'double') {
      if (ch === '\\' && i + 1 < command.length) {
        current += ch + command[i + 1]
        i += 1
        continue
      }
      if (ch === '"') {
        current += ch
        state = 'normal'
        continue
      }
      if (ch === '`') markDanger('包含命令替换等危险结构，需人工确认')
      if (ch === '$' && command[i + 1] === '(') {
        markDanger('包含命令替换等危险结构，需人工确认')
      }
      current += ch
      continue
    }

    // normal state
    if (ch === "'") {
      current += ch
      state = 'single'
      continue
    }
    if (ch === '"') {
      current += ch
      state = 'double'
      continue
    }
    if (ch === '\\') {
      if (i + 1 < command.length) {
        const next = command[i + 1]
        if (next === '\n' || next === '\r') markDanger('多行命令需要人工确认')
        current += ch + next
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '\n' || ch === '\r') {
      markDanger('多行命令需要人工确认')
      if (ch === '\r' && command[i + 1] === '\n') i += 1
      finishSegment()
      continue
    }
    if (ch === '`') {
      markDanger('包含命令替换等危险结构，需人工确认')
      current += ch
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      markDanger('包含命令替换等危险结构，需人工确认')
      current += ch
      continue
    }
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
      markDanger('进程替换需要人工确认')
      current += ch
      continue
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      markDanger('包含子 shell 或命令组，需人工确认')
      current += ch
      continue
    }
    if (ch === ';') {
      finishSegment()
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        finishSegment()
        i += 1
        continue
      }
      finishSegment()
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        finishSegment()
        i += 1
        continue
      }
      if (command[i + 1] === '>') {
        markDanger('输出重定向会写入文件')
        current += '&>'
        i += 1
        continue
      }
      if (isFdDupAmpersand(command, i)) {
        current += ch
        continue
      }
      markDanger('后台运行需要人工确认')
      current += ch
      continue
    }
    if (ch === '>') {
      if (isExemptRedirection(command, i)) {
        current += ch
        continue
      }
      markDanger('输出重定向会写入文件')
      if (command[i + 1] === '>' || command[i + 1] === '|') {
        current += ch + command[i + 1]
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '<') {
      markDanger('输入重定向需要人工确认')
      if (command[i + 1] === '<') {
        current += ch + command[i + 1]
        i += 1
        if (command[i + 1] === '<') {
          current += '<'
          i += 1
        }
        continue
      }
      current += ch
      continue
    }
    current += ch
  }

  if (state !== 'normal') unclosedQuote = true
  if (current.trim()) segments.push(current)
  else if (segments.length > 0 || hadOperator || current.length > 0) emptySegment = true

  return { segments, dangerousReason, emptySegment, unclosedQuote }
}

/** Splits one command segment into tokens, stripping quotes and unescaping `\`. */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      inToken = true
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      inToken = true
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\' && i + 1 < segment.length) {
        const next = segment[i + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`') current += next
        else current += ch
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1]
      inToken = true
      i += 1
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) tokens.push(current)
  return tokens
}

interface ResolvedSegment {
  base: string
  args: string[]
  rawTokens: string[]
  envSplit?: boolean
  extraSegments?: ResolvedSegment[]
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function resolveSegment(rawTokens: string[]): ResolvedSegment | null {
  let tokens = rawTokens.slice()
  const stripAssignments = (): void => {
    while (tokens.length > 0 && ENV_ASSIGNMENT_RE.test(tokens[0])) tokens.shift()
  }
  stripAssignments()

  for (let guard = 0; guard < 8; guard++) {
    if (tokens.length === 0) return null
    const base = path.posix.basename(tokens[0])
    if (base === 'command') {
      tokens.shift()
      while (tokens.length > 0 && tokens[0].startsWith('-')) tokens.shift()
      stripAssignments()
      continue
    }
    if (base === 'env') {
      tokens.shift()
      while (tokens.length > 0) {
        const t = tokens[0]
        if (ENV_ASSIGNMENT_RE.test(t)) {
          tokens.shift()
          continue
        }
        if (t === '--') {
          tokens.shift()
          break
        }
        if (t === '-u' || t === '--unset') {
          tokens.shift()
          if (tokens.length > 0) tokens.shift()
          continue
        }
        if (t.startsWith('--unset=')) {
          tokens.shift()
          continue
        }
        if (t === '-i' || t === '--ignore-environment' || t === '-0' || t === '--null' || t === '-v' || t === '--debug' || t === '-') {
          tokens.shift()
          continue
        }
        if (
          t === '-S' ||
          t === '--split-string' ||
          t.startsWith('--split-string=') ||
          (t.startsWith('-S') && t.length > 2)
        ) {
          let splitArg = ''
          if (t === '-S' || t === '--split-string') {
            tokens.shift()
            splitArg = tokens.shift() ?? ''
          } else if (t.startsWith('--split-string=')) {
            splitArg = t.slice('--split-string='.length)
            tokens.shift()
          } else {
            splitArg = t.slice(2)
            tokens.shift()
          }
          const rawSegments = analyzeShellCommand(splitArg).segments
          const inner: ResolvedSegment[] = []
          for (let idx = 0; idx < rawSegments.length; idx++) {
            const innerTokens = tokenizeSegment(rawSegments[idx])
            if (idx === rawSegments.length - 1) innerTokens.push(...tokens)
            if (innerTokens.length === 0) continue
            const resolvedInner = resolveSegment(innerTokens)
            if (resolvedInner) inner.push(resolvedInner)
          }
          if (inner.length === 0) return null
          for (const innerSeg of inner) innerSeg.envSplit = true
          const [first, ...rest] = inner
          const extra = [...(first.extraSegments ?? []), ...rest]
          return extra.length > 0 ? { ...first, extraSegments: extra } : first
        }
        if (t.startsWith('-') && !t.startsWith('--')) {
          tokens.shift()
          continue
        }
        break
      }
      if (tokens.length === 0) return { base: 'env', args: [], rawTokens }
      continue
    }
    if (base === 'time' && tokens.length > 1) {
      tokens.shift()
      while (tokens.length > 0 && tokens[0].startsWith('-')) tokens.shift()
      if (tokens.length === 0) return { base, args: [], rawTokens }
      continue
    }
    if ((base === 'nice' || base === 'ionice') && tokens.length > 1) {
      tokens.shift()
      while (tokens.length > 0 && tokens[0].startsWith('-')) {
        const opt = tokens.shift() ?? ''
        if ((opt === '-n' || opt === '-c' || opt === '-p') && tokens.length > 0 && /^\d+$/.test(tokens[0])) {
          tokens.shift()
        }
      }
      if (tokens.length === 0) return { base, args: [], rawTokens }
      continue
    }
    if (base === 'stdbuf' && tokens.length > 1) {
      tokens.shift()
      while (tokens.length > 0 && tokens[0].startsWith('-')) {
        const opt = tokens.shift() ?? ''
        if ((opt === '-i' || opt === '-o' || opt === '-e') && tokens.length > 0) tokens.shift()
      }
      if (tokens.length === 0) return { base, args: [], rawTokens }
      continue
    }
    return { base, args: tokens.slice(1), rawTokens }
  }

  if (tokens.length === 0) return null
  return { base: path.posix.basename(tokens[0]), args: tokens.slice(1), rawTokens }
}

function firstPositional(args: string[], optionsWithValue: Set<string> = new Set()): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return args[i + 1] ?? null
    if (arg.startsWith('-')) {
      if (optionsWithValue.has(arg)) i += 1
      continue
    }
    return arg
  }
  return null
}

const SHELL_EXEC_NAMES = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
  'php',
  'lua'
])

const POWER_COMMANDS = new Set(['shutdown', 'reboot', 'halt', 'poweroff'])
const PRIVILEGE_COMMANDS = new Set(['sudo', 'su', 'doas', 'pkexec'])
const ACCOUNT_COMMANDS = new Set([
  'useradd',
  'userdel',
  'usermod',
  'passwd',
  'chpasswd',
  'visudo',
  'groupadd',
  'groupdel'
])
const DISK_HIGH_COMMANDS = new Set([
  'fdisk',
  'parted',
  'sfdisk',
  'wipefs',
  'shred',
  'lvremove',
  'vgremove',
  'pvremove'
])

function tokenLooksLikeSensitiveRead(token: string, cwd = '/'): boolean {
  const candidates: string[] = [token]
  const eq = token.indexOf('=')
  if (eq >= 0) candidates.push(token.slice(eq + 1))
  if (token.startsWith('@')) candidates.push(token.slice(1))
  // Strip leading redirection operators such as <, >, 0<, 1> before matching.
  const stripped = token.replace(/^(?:\d*[<>]+)+/, '')
  if (stripped !== token) {
    candidates.push(stripped)
    if (stripped.startsWith('@')) candidates.push(stripped.slice(1))
  }
  for (const candidate of candidates) {
    const cleaned = candidate.trim()
    if (!cleaned) continue
    if (isSensitiveReadPath(cleaned)) return true
    // Also catch an attached option argument such as --file=/etc/shadow.
    const eqIdx = cleaned.indexOf('=')
    if (eqIdx >= 0 && isSensitiveReadPath(cleaned.slice(eqIdx + 1))) return true
    const pathCandidates = [cleaned]
    if (eqIdx >= 0) pathCandidates.push(cleaned.slice(eqIdx + 1))
    for (const pathCandidate of pathCandidates) {
      try {
        if (isSensitiveReadPath(resolveRemotePath(pathCandidate, cwd))) return true
      } catch {
        // Ignore malformed path tokens.
      }
    }
  }
  return false
}

function sedScriptsHaveSensitivePath(args: string[], cwd: string): boolean {
  for (const script of sedScripts(args)) {
    const candidates: string[] = []
    const pathMatches = script.match(/(?:~\/|\/|\.\.?\/)[^\s;'"|]+/g)
    if (pathMatches) candidates.push(...pathMatches)
    for (const part of script.split(/[\s;{}]+/)) {
      if (part) candidates.push(part)
    }
    for (const candidate of candidates) {
      if (tokenLooksLikeSensitiveRead(candidate, cwd)) return true
    }
  }
  return false
}

function isRmRecursiveOrForce(args: string[]): boolean {
  return args.some((arg) => {
    if (arg === '--recursive' || arg === '--force') return true
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      return /[rRf]/.test(arg.slice(1))
    }
    return false
  })
}

function hasRecursiveFlag(args: string[]): boolean {
  return args.some((arg) => {
    if (arg === '--recursive') return true
    return arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('R')
  })
}

function hasKillNine(args: string[]): boolean {
  return args.some((arg) => arg === '-9' || /^-[^-]*9$/.test(arg))
}

function assessSegmentHigh(seg: ResolvedSegment, cwd: string): RiskAssessment | null {
  const { base, args } = seg

  if (base === 'nohup') {
    const inner = args.length > 0 ? resolveSegment(args) : null
    if (inner) {
      const innerHigh = assessSegmentHigh(inner, cwd)
      if (innerHigh) return innerHigh
    }
    return null
  }

  if (base === 'rm' && isRmRecursiveOrForce(args)) {
    return { risk: 'high', reason: '递归/强制删除命令 (rm -rf)' }
  }
  if (base === 'dd' && args.some((arg) => /^(if|of)=/.test(arg))) {
    return { risk: 'high', reason: '磁盘或裸设备写入命令' }
  }
  if (base.startsWith('mkfs') || DISK_HIGH_COMMANDS.has(base)) {
    return { risk: 'high', reason: '磁盘或裸设备写入命令' }
  }
  if (POWER_COMMANDS.has(base)) {
    return { risk: 'high', reason: '主机电源/重启命令' }
  }
  if ((base === 'init' || base === 'telinit') && args.some((arg) => arg === '0' || arg === '6')) {
    return { risk: 'high', reason: '主机电源/重启命令' }
  }
  if (base === 'systemctl') {
    const sub = firstPositional(args)
    if (sub === 'reboot' || sub === 'poweroff' || sub === 'halt') {
      return { risk: 'high', reason: '主机电源/重启命令' }
    }
    if (sub === 'stop' || sub === 'disable' || sub === 'mask') {
      const critical = new Set(['sshd', 'ssh', 'network', 'networking', 'networkmanager', 'firewalld'])
      const targets = args.filter((arg) => !arg.startsWith('-') && arg !== sub)
      if (targets.some((t) => critical.has(t.toLowerCase()))) {
        return { risk: 'high', reason: '可能断开当前连接或停止关键服务' }
      }
    }
  }
  if ((base === 'killall' || base === 'pkill') && hasKillNine(args)) {
    return { risk: 'high', reason: '可能断开当前连接或停止关键服务' }
  }
  if (base === 'chmod') {
    const mode777 = args.some((arg) => arg === '777' || /^0?777$/.test(arg))
    if (hasRecursiveFlag(args) || mode777) {
      return { risk: 'high', reason: '递归修改权限或属主' }
    }
  }
  if (base === 'chown' && hasRecursiveFlag(args)) {
    return { risk: 'high', reason: '递归修改权限或属主' }
  }
  if (PRIVILEGE_COMMANDS.has(base)) {
    return { risk: 'high', reason: '需要提权执行 (sudo)' }
  }
  if (ACCOUNT_COMMANDS.has(base)) {
    return { risk: 'high', reason: '系统账户管理命令' }
  }
  if (args.some((arg) => tokenLooksLikeSensitiveRead(arg, cwd))) {
    return { risk: 'high', reason: '命令涉及敏感凭据路径，需人工确认' }
  }
  if (base === 'sed' && sedScriptsHaveSensitivePath(args, cwd)) {
    return { risk: 'high', reason: '命令涉及敏感凭据路径，需人工确认' }
  }
  return null
}

const FS_WRITE_COMMANDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'mkdir',
  'touch',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'tee',
  'install',
  'truncate',
  'dd'
])
const PACKAGE_MANAGERS = new Set([
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'apk',
  'zypper',
  'pacman',
  'pip',
  'pip3',
  'npm',
  'yarn',
  'pnpm',
  'gem',
  'cargo'
])
const PACKAGE_WRITE_SUBCOMMANDS = new Set([
  'install',
  'remove',
  'uninstall',
  'purge',
  'upgrade',
  'dist-upgrade',
  'update',
  'add',
  'del'
])
const SERVICE_WRITE_SUBCOMMANDS = new Set([
  'start',
  'stop',
  'restart',
  'reload',
  'enable',
  'disable',
  'mask',
  'unmask',
  'daemon-reload',
  'kill'
])
const FIREWALL_COMMANDS = new Set(['iptables', 'ip6tables', 'firewall-cmd', 'ufw', 'nft'])
const IP_WRITE_VERBS = new Set(['add', 'del', 'delete', 'set', 'change', 'replace', 'flush'])
const FIND_DANGEROUS_OPTIONS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fls',
  '-fprint',
  '-fprintf'
])

function sedScripts(args: string[]): string[] {
  const scripts: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-e' || arg === '--expression') {
      if (i + 1 < args.length) scripts.push(args[i + 1])
      i += 1
      continue
    }
    if (arg.startsWith('--expression=')) {
      scripts.push(arg.slice('--expression='.length))
      continue
    }
    if (arg.startsWith('-e') && arg.length > 2) {
      scripts.push(arg.slice(2))
      continue
    }
  }
  if (scripts.length === 0) {
    let skippedNext = false
    for (const arg of args) {
      if (skippedNext) {
        skippedNext = false
        continue
      }
      if (arg === '-f' || arg === '--file') {
        skippedNext = true
        continue
      }
      if (arg.startsWith('-')) continue
      scripts.push(arg)
      break
    }
  }
  return scripts
}

function sedHasRiskyArgs(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '-i' || arg.startsWith('--in-place')) return true
    if (arg === '-f' || arg === '--file' || arg.startsWith('--file=')) return true
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('i')) return true
  }
  const riskyPatterns = [
    // w/W/e commands at command position, allowing attached paths like 1w/tmp/out.
    /(?:^|[;{}\n])\s*(?:[0-9,$~+]+)?\s*[wWeE](?=[\s/;}\n]|$)/,
    // r/R read commands at command position.
    /(?:^|[;{}\n])\s*(?:[0-9,$~+]+)?\s*[rR](?=[\s/;}\n]|$)/,
    // Substitution flags like s/a/b/w/tmp/out or s/a/b/e.
    /\/[wWeE](?=[\s/;}\n]|$)/,
    /(?:^|\/)[0-9gIp]*(?:e|w)(?:\s|;|\/|$)/
  ]
  return sedScripts(args).some((script) => riskyPatterns.some((re) => re.test(script)))
}

function awkHasRiskyProgram(args: string[]): boolean {
  const joined = args.join(' ')
  return /system\s*\(/.test(joined) || /getline/.test(joined) || /\|/.test(joined) || />/.test(joined)
}

function awkHasFileFlag(args: string[]): boolean {
  return args.some(
    (arg) =>
      arg === '-f' ||
      arg === '--file' ||
      arg.startsWith('--file=') ||
      (arg.startsWith('-f') && arg.length > 2)
  )
}

function curlHasWriteArgs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    // --next starts a new operation; keep scanning so later write flags are caught.
    if (arg === '--next') continue
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0]
      if (
        name === '--data' ||
        name.startsWith('--data') ||
        name === '--json' ||
        name === '--form' ||
        name === '--form-string' ||
        name === '--upload-file' ||
        name === '--output' ||
        name === '--output-dir' ||
        name === '--remote-name' ||
        name === '--remote-name-all' ||
        name === '--dump-header' ||
        name === '--cookie-jar' ||
        name === '--trace' ||
        name === '--trace-ascii' ||
        name === '--write-out' ||
        name === '--config'
      ) {
        return true
      }
      if (name === '--request') {
        const method = arg.includes('=') ? arg.split('=')[1] : args[i + 1] ?? ''
        if (['post', 'put', 'delete', 'patch'].includes(method.toLowerCase())) return true
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const flags = arg.slice(1)
      if (/[dFToOKDc]/.test(flags)) return true
      if (flags.includes('X')) {
        const xIdx = flags.indexOf('X')
        const method = flags.length > xIdx + 1 ? flags.slice(xIdx + 1) : args[i + 1] ?? ''
        if (['post', 'put', 'delete', 'patch'].includes(method.toLowerCase())) return true
      }
    }
  }
  return false
}

function wgetIsStdoutOrSpider(args: string[]): boolean {
  if (args.some((arg) => arg.startsWith('--post-data') || arg.startsWith('--post-file'))) {
    return false
  }
  for (const arg of args) {
    if (arg === '-o' || arg === '-a' || arg === '-i') return false
    if (arg.startsWith('-') && !arg.startsWith('--') && /[oai]/.test(arg.slice(1))) return false
    if (
      arg.startsWith('--output-file') ||
      arg.startsWith('--append-output') ||
      arg.startsWith('--save-cookies') ||
      arg.startsWith('--input-file')
    ) {
      return false
    }
  }
  if (args.includes('--spider')) return true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-O' && args[i + 1] === '-') return true
    if (arg === '-O-') return true
    if (arg.startsWith('-') && !arg.startsWith('--') && /O-/.test(arg)) return true
    if (/^-[^-]*O$/.test(arg) && args[i + 1] === '-') return true
  }
  return false
}

const SENSITIVE_ENV_NAME_RE = /(KEY|SECRET|TOKEN|PASS|PWD|AUTH|CRED)/i

function printenvIsReadOnly(args: string[]): boolean {
  const names = args.filter((arg) => !arg.startsWith('-'))
  if (names.length === 0) return false
  return names.every((name) => !SENSITIVE_ENV_NAME_RE.test(name))
}

function isTopBatch(args: string[]): boolean {
  const hasBatch = args.includes('-b') || args.includes('--batch')
  if (!hasBatch) return false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-n' && args[i + 1] === '1') return true
    if (arg === '-n1' || arg === '--iterations=1') return true
  }
  return false
}

function assessSegmentMedium(seg: ResolvedSegment): RiskAssessment | null {
  const { base, args } = seg
  const medium = (reason: string): RiskAssessment => ({ risk: 'medium', reason })

  if (seg.envSplit) return medium('命令参数存在风险，需人工确认')
  if (base === 'nohup') return medium('后台运行或写入 nohup.out 需人工确认')
  if (FS_WRITE_COMMANDS.has(base)) {
    if (base === 'dd' || base === 'truncate') {
      return medium('文件截断或块设备写入')
    }
    return medium('文件系统写操作')
  }
  if (PACKAGE_MANAGERS.has(base)) {
    const sub = firstPositional(args)
    if (sub && PACKAGE_WRITE_SUBCOMMANDS.has(sub)) return medium('包管理写操作')
    return null
  }
  if (base === 'systemctl' || base === 'service' || base === 'supervisorctl') {
    if (args.some((arg) => SERVICE_WRITE_SUBCOMMANDS.has(arg))) return medium('服务状态变更')
    return null
  }
  if (FIREWALL_COMMANDS.has(base)) return medium('防火墙规则修改')
  if (base === 'route') {
    if (args.some((arg) => arg === 'add' || arg === 'del' || arg === 'delete')) {
      return medium('网络配置变更')
    }
    return null
  }
  if (base === 'ip') {
    if (args.some((arg) => IP_WRITE_VERBS.has(arg))) return medium('网络配置变更')
    return null
  }
  if (base === 'kill' || base === 'pkill' || base === 'killall') return medium('终止进程')
  if (base === 'sh' || base === 'bash' || base === 'zsh' || base === 'dash' || base === 'ksh' || base === 'python' || base === 'python3' || base === 'node' || base === 'perl' || base === 'ruby' || base === 'php' || base === 'lua' || base === 'xargs' || base === 'eval' || base === 'exec' || base === 'source' || base === '.') {
    return medium('解释器或动态执行需人工确认')
  }
  if (base === 'find' && args.some((arg) => FIND_DANGEROUS_OPTIONS.has(arg))) {
    return medium('命令参数存在风险，需人工确认')
  }
  if (base === 'sed' && sedHasRiskyArgs(args)) return medium('命令参数存在风险，需人工确认')
  if (base === 'awk' || base === 'gawk' || base === 'mawk') {
    if (awkHasFileFlag(args)) return medium('命令参数存在风险，需人工确认')
    if (awkHasRiskyProgram(args)) return medium('命令参数存在风险，需人工确认')
    return null
  }
  if (base === 'curl' && curlHasWriteArgs(args)) return medium('命令参数存在风险，需人工确认')
  if (base === 'wget' && !wgetIsStdoutOrSpider(args)) return medium('命令参数存在风险，需人工确认')
  if (base === 'env' && args.length === 0) return medium('环境变量转储命令需要审批')
  if (base === 'printenv' && !printenvIsReadOnly(args)) return medium('环境变量转储命令需要审批')
  if (base === 'htop') return medium('交互式程序需要人工确认')
  if (base === 'top' && !isTopBatch(args)) return medium('交互式程序需要人工确认')
  return null
}

const BASIC_READONLY_COMMANDS = new Set([
  'ls',
  'll',
  'la',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'pwd',
  'whoami',
  'id',
  'uname',
  'hostname',
  'date',
  'uptime',
  'free',
  'df',
  'du',
  'ps',
  'netstat',
  'ss',
  'ifconfig',
  'ping',
  'dig',
  'nslookup',
  'host',
  'journalctl',
  'dmesg',
  'lsblk',
  'findmnt',
  'which',
  'type',
  'echo',
  'printf',
  'wc',
  'uniq',
  'cut',
  'tr',
  'stat',
  'file',
  'md5sum',
  'sha256sum',
  'tree',
  'nproc',
  'lscpu',
  'lspci',
  'lsusb',
  'getent',
  'lsof',
  'vmstat',
  'iostat',
  'mpstat',
  'sar'
])

const IP_READ_OBJECTS = new Set(['addr', 'a', 'route', 'r', 'link', 'l', 'neigh'])
const SYSTEMCTL_READ_SUBCOMMANDS = new Set([
  'status',
  'is-active',
  'is-enabled',
  'is-failed',
  'list-units',
  'list-unit-files',
  'list-timers',
  'cat',
  'show'
])
const DOCKER_READ_SUBCOMMANDS = new Set(['ps', 'images', 'logs', 'inspect', 'stats', 'info', 'version'])
const KUBECTL_READ_SUBCOMMANDS = new Set(['get', 'describe', 'logs', 'top', 'version'])
const GIT_READ_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'branch', 'show', 'rev-parse'])
const DOCKER_VALUE_OPTIONS = new Set(['-H', '--host', '-c', '--context', '--config', '--log-level'])
const KUBECTL_VALUE_OPTIONS = new Set([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '-s',
  '--server',
  '-o',
  '--output'
])

function firstGitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree' || arg === '--namespace') {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return null
}

function isSegmentReadOnly(seg: ResolvedSegment): boolean {
  const { base, args } = seg
  if (BASIC_READONLY_COMMANDS.has(base)) return true
  if (base === 'mount') {
    if (args.length === 0) return true
    if (args.length === 1 && args[0] === '-l') return true
    if (args.length === 2 && args[0] === '-t') return true
    return false
  }
  if (base === 'sort') {
    return !args.some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('o'))
    )
  }
  if (base === 'ip') {
    const obj = firstPositional(args)
    if (!obj || !IP_READ_OBJECTS.has(obj)) return false
    return !args.some((arg) => IP_WRITE_VERBS.has(arg))
  }
  if (base === 'systemctl') {
    const sub = firstPositional(args)
    return Boolean(sub && SYSTEMCTL_READ_SUBCOMMANDS.has(sub))
  }
  if (base === 'docker') {
    const sub = firstPositional(args, DOCKER_VALUE_OPTIONS)
    return Boolean(sub && DOCKER_READ_SUBCOMMANDS.has(sub))
  }
  if (base === 'kubectl') {
    const sub = firstPositional(args, KUBECTL_VALUE_OPTIONS)
    return Boolean(sub && KUBECTL_READ_SUBCOMMANDS.has(sub))
  }
  if (base === 'git') {
    const sub = firstGitSubcommand(args)
    if (!sub || !GIT_READ_SUBCOMMANDS.has(sub)) return false
    if (
      sub === 'branch' &&
      args.some(
        (arg) =>
          arg === '--delete' ||
          arg === '--move' ||
          arg === '--copy' ||
          (/^-[^-]/.test(arg) && /[dDmM]/.test(arg.slice(1)))
      )
    ) {
      return false
    }
    return true
  }
  if (base === 'rpm') {
    return args.some((arg) => arg.startsWith('-q') || arg.startsWith('--query'))
  }
  if (base === 'dpkg') {
    return args.some((arg) => arg === '-l' || arg === '-s' || arg === '-L' || arg === '-S')
  }
  if (base === 'find') {
    return !args.some((arg) => FIND_DANGEROUS_OPTIONS.has(arg))
  }
  if (base === 'sed') {
    const hasScript = sedScripts(args).length > 0
    return hasScript && !sedHasRiskyArgs(args)
  }
  if (base === 'awk' || base === 'gawk' || base === 'mawk') {
    const hasScript = args.some((arg) => !arg.startsWith('-'))
    return hasScript && !awkHasFileFlag(args) && !awkHasRiskyProgram(args)
  }
  if (base === 'curl') {
    return !curlHasWriteArgs(args)
  }
  if (base === 'wget') {
    return wgetIsStdoutOrSpider(args)
  }
  if (base === 'printenv') {
    return printenvIsReadOnly(args)
  }
  if (base === 'top') {
    return isTopBatch(args)
  }
  return false
}

export function assessCommandRisk(command: string, cwd = '/'): RiskAssessment {
  const trimmed = typeof command === 'string' ? command.trim() : ''
  if (!trimmed) return { risk: 'low', reason: '空命令' }
  const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '/'

  const analysis = analyzeShellCommand(trimmed)
  if (analysis.unclosedQuote) {
    return { risk: 'medium', reason: '命令引号未闭合，需人工确认' }
  }

  const resolved: ResolvedSegment[] = []
  let invalidSegment = analysis.emptySegment
  const pushSegment = (seg: ResolvedSegment): void => {
    resolved.push(seg)
    if (seg.extraSegments) for (const extra of seg.extraSegments) pushSegment(extra)
  }
  for (const rawSegment of analysis.segments) {
    const tokens = tokenizeSegment(rawSegment)
    if (tokens.length === 0) {
      invalidSegment = true
      continue
    }
    const seg = resolveSegment(tokens)
    if (!seg) {
      invalidSegment = true
      continue
    }
    pushSegment(seg)
  }
  if (resolved.length === 0) {
    return { risk: 'medium', reason: '未识别的命令，按写操作处理' }
  }

  // Cross-segment download-and-execute pipeline is always high risk.
  const downloads = resolved.some((seg) => seg.base === 'curl' || seg.base === 'wget')
  const execSink = resolved.some((seg) => SHELL_EXEC_NAMES.has(seg.base))
  if (downloads && execSink) {
    return { risk: 'high', reason: '下载内容直接通过 shell 执行' }
  }

  for (const seg of resolved) {
    const high = assessSegmentHigh(seg, effectiveCwd)
    if (high) return high
  }

  if (analysis.dangerousReason) {
    return { risk: 'medium', reason: analysis.dangerousReason }
  }
  if (invalidSegment) {
    return { risk: 'medium', reason: '未识别的命令，按写操作处理' }
  }

  for (const seg of resolved) {
    const medium = assessSegmentMedium(seg)
    if (medium) return medium
  }

  if (resolved.every((seg) => isSegmentReadOnly(seg))) {
    return { risk: 'low', reason: '只读诊断命令' }
  }
  return { risk: 'medium', reason: '未识别的命令，按写操作处理' }
}

export function mergeRisk(local: RiskAssessment, modelRisk: AiRiskLevel | null): RiskAssessment {
  if (!modelRisk) return local
  const rank: Record<AiRiskLevel, number> = { low: 0, medium: 1, high: 2 }
  if (rank[modelRisk] > rank[local.risk]) {
    return { risk: modelRisk, reason: `模型评估风险更高（${modelRisk}）；本地判定：${local.reason}` }
  }
  return local
}

export interface ToolRiskInput {
  name: string
  args: Record<string, unknown>
  cwd?: string
}

/** Local policy per tool; read-only tools are low, mutating tools go to approval. */
export function assessToolRisk(input: ToolRiskInput): RiskAssessment {
  const { name, args } = input
  const cwd = input.cwd ?? '/'
  switch (name) {
    case 'read_terminal_output':
    case 'list_dir':
    case 'read_output':
    case 'get_monitor_snapshot':
    case 'list_port_forwards':
    case 'update_plan':
    case 'ask_user':
    case 'verify_check':
      return {
        risk: 'low',
        reason:
          name === 'get_monitor_snapshot'
            ? '只读服务器监控快照'
            : name === 'list_port_forwards'
              ? '只读端口转发查询'
              : name === 'verify_check'
                ? '用户确认的只读验收检查'
                : '只读或交互类工具'
      }
    case 'read_file': {
      const raw = typeof args.path === 'string' ? args.path : ''
      let resolved: string
      try {
        resolved = resolveRemotePath(raw, cwd)
      } catch {
        return { risk: 'high', reason: '无效的远端路径' }
      }
      if (isSensitiveReadPath(resolved)) {
        return { risk: 'high', reason: '敏感凭据文件读取需用户二次确认' }
      }
      return { risk: 'low', reason: '只读或交互类工具' }
    }
    case 'write_file': {
      const raw = typeof args.path === 'string' ? args.path : ''
      let resolved: string
      try {
        resolved = resolveRemotePath(raw, cwd)
      } catch {
        return { risk: 'high', reason: '无效的远端路径' }
      }
      if (isSensitivePath(resolved)) {
        return { risk: 'high', reason: '敏感路径写入需要用户二次确认' }
      }
      return { risk: 'medium', reason: '文件写入操作' }
    }
    case 'exec_command': {
      const command = typeof args.command === 'string' ? args.command : ''
      let effectiveCwd = cwd
      if (typeof args.cwd === 'string' && args.cwd.trim()) {
        try {
          effectiveCwd = resolveRemotePath(args.cwd, cwd)
        } catch {
          return { risk: 'high', reason: '无效的远端路径' }
        }
      }
      return assessCommandRisk(command, effectiveCwd)
    }
    default:
      return { risk: 'high', reason: '未知工具' }
  }
}

/** Returns the approval requirement for a tool call given analyze-only mode and risk. */
export function requiresApproval(
  analyzeOnly: boolean,
  risk: AiRiskLevel,
  name: string,
  options?: { sensitive?: boolean }
): { needed: boolean; reason: string } {
  if (name === 'update_plan') return { needed: false, reason: '' }
  if (analyzeOnly) {
    if (
      name === 'read_terminal_output' ||
      name === 'list_dir' ||
      name === 'read_output' ||
      name === 'get_monitor_snapshot' ||
      name === 'list_port_forwards' ||
      name === 'update_plan'
    ) {
      return { needed: false, reason: '' }
    }
    if (name === 'read_file' && !options?.sensitive && risk === 'low') {
      return { needed: false, reason: '' }
    }
    return { needed: true, reason: '“只分析不执行”模式下禁止执行该工具' }
  }
  if (name === 'ask_user') return { needed: false, reason: '' }
  if (name === 'write_file') {
    if (risk === 'high') return { needed: true, reason: '敏感路径写入需要用户二次确认' }
    return { needed: true, reason: '写文件操作需确认' }
  }
  if (risk === 'high') return { needed: true, reason: '高危操作需逐条确认' }
  if (risk === 'medium') return { needed: true, reason: '写操作或状态变更需确认' }
  return { needed: false, reason: '只读操作自动执行' }
}

/* ------------------------------------------------------------------ */
/* Secret redaction                                                    */
/* ------------------------------------------------------------------ */

/** Redacts common secret patterns before content is logged or sent to the model. */
export function redactSensitive(input: string): string {
  if (typeof input !== 'string' || !input) return input
  let out = input

  // Full PEM private key blocks, then truncated blocks without an END marker.
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED PRIVATE KEY]'
  )
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?=\r?\n\s*\r?\n|$)/g,
    '[REDACTED PRIVATE KEY]'
  )

  // JWTs.
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED JWT]'
  )

  // Cloud / platform key prefixes.
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED KEY]')
  out = out.replace(/\bsk-proj-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED KEY]')
  out = out.replace(/\b(?:sk|key|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, '[REDACTED KEY]')

  // Credentials embedded in URLs (including empty-user redis://:pass@host).
  out = out.replace(
    /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^:@/\s]*:[^@/\s]+@/g,
    '$1[REDACTED]@'
  )
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}:\S+/g, '[REDACTED CREDENTIAL]')

  // Authorization headers and bearer/basic tokens.
  out = out.replace(/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]')
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]')

  // Generic sensitive key/value assignments.
  out = out.replace(
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|session[_-]?secret|database[_-]?url|redis[_-]?url|mysql[_-]?pwd)\b\s*([:=])\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"',;]{4,}))/gi,
    (match, key: string, sep: string) => {
      // Keep the key and separator, replace the whole value.
      if (!match) return '[REDACTED]'
      return `${key}${sep}[REDACTED]`
    }
  )

  return out
}

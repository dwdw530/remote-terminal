import type { SftpCompareReasonCode, SftpCompareResultKind, SftpCompareRow } from '@shared/types'

export type CompareFilterKey =
  | 'focus'
  | 'all'
  | 'diff'
  | 'local'
  | 'remote'
  | 'conflict'
  | 'skip'
  | 'same'

export const COMPARE_FILTERS: CompareFilterKey[] = [
  'focus',
  'all',
  'diff',
  'local',
  'remote',
  'conflict',
  'skip',
  'same'
]

export const COMPARE_FILTER_LABELS: Record<CompareFilterKey, string> = {
  focus: '需关注',
  all: '全部',
  diff: '属性不同',
  local: '仅本地',
  remote: '仅远端',
  conflict: '冲突',
  skip: '未比较',
  same: '属性相同 / 共有目录'
}

export function matchesCompareFilter(row: SftpCompareRow, filter: CompareFilterKey): boolean {
  switch (filter) {
    case 'focus':
      return row.result !== 'attributes-same' && row.result !== 'common-directory'
    case 'all':
      return true
    case 'diff':
      return row.result === 'attributes-different'
    case 'local':
      return row.result === 'only-local'
    case 'remote':
      return row.result === 'only-remote'
    case 'conflict':
      return row.result === 'name-conflict' || row.result === 'type-conflict'
    case 'skip':
      return row.result === 'uncompared'
    case 'same':
      return row.result === 'attributes-same' || row.result === 'common-directory'
  }
}

export function matchesCompareSearch(row: SftpCompareRow, query: string): boolean {
  if (!query) return true
  const needle = query.toLowerCase()
  return row.relativePaths.some((path) => path.toLowerCase().includes(needle))
}

export function filterCompareRows(
  rows: SftpCompareRow[],
  filter: CompareFilterKey,
  query: string
): SftpCompareRow[] {
  return rows.filter((row) => matchesCompareFilter(row, filter) && matchesCompareSearch(row, query))
}

export function compareFilterCounts(rows: SftpCompareRow[]): Record<CompareFilterKey, number> {
  const counts: Record<CompareFilterKey, number> = {
    focus: 0,
    all: rows.length,
    diff: 0,
    local: 0,
    remote: 0,
    conflict: 0,
    skip: 0,
    same: 0
  }
  for (const row of rows) {
    for (const key of COMPARE_FILTERS) {
      if (key !== 'all' && matchesCompareFilter(row, key)) counts[key] += 1
    }
  }
  return counts
}

export function compareRowDisplayName(row: SftpCompareRow): string {
  const localNames = row.local.entries.map((entry) => entry.name)
  const remoteNames = row.remote.entries.map((entry) => entry.name)
  if (localNames.length === 0 && remoteNames.length === 0) return row.relativePath
  if (remoteNames.length === 0) return localNames.join(' / ')
  if (localNames.length === 0) return remoteNames.join(' / ')
  if (
    localNames.length === 1 &&
    remoteNames.length === 1 &&
    localNames[0] === remoteNames[0]
  ) {
    return localNames[0]
  }
  return `${localNames.join(' / ')} ↔ ${remoteNames.join(' / ')}`
}

export function compareRowLabelCode(row: SftpCompareRow): string {
  const has = (code: SftpCompareReasonCode): boolean => row.reasonCodes.includes(code)
  switch (row.result) {
    case 'name-conflict':
      return '名称冲突'
    case 'type-conflict':
      return '类型冲突'
    case 'attributes-different':
      return '属性不同'
    case 'only-local':
      return '仅本地'
    case 'only-remote':
      return '仅远端'
    case 'attributes-same':
      return '属性相同'
    case 'common-directory':
      return '共有目录'
    case 'uncompared':
      if (has('skipped-symlink')) return '跳过链接'
      if (has('special-type')) return '特殊类型'
      if (has('limit-depth') || has('limit-entries') || has('limit-bytes')) return '达到限制'
      if (has('timeout')) return '读取超时'
      if (has('directory-changed')) return '目录已变化'
      if (has('directory-unreadable')) return '无法读取'
      if (
        has('invalid-name') ||
        has('invalid-encoding') ||
        has('windows-reserved-name') ||
        has('unrepresentable-name')
      ) {
        return '名称无效'
      }
      if (has('duplicate-name')) return '重复名称'
      if (has('index-incomplete')) return '索引不完整'
      if (has('unknown-type')) return '类型未知'
      if (has('unknown-attributes')) return '属性未知'
      return '未比较'
  }
}

export function compareRowTone(
  result: SftpCompareResultKind
): 'diff' | 'local' | 'far' | 'conflict' | 'skip' | 'same' {
  switch (result) {
    case 'name-conflict':
    case 'type-conflict':
      return 'conflict'
    case 'attributes-different':
      return 'diff'
    case 'only-local':
      return 'local'
    case 'only-remote':
      return 'far'
    case 'attributes-same':
    case 'common-directory':
      return 'same'
    case 'uncompared':
      return 'skip'
  }
}

const COMPARE_REASON_ORDER: SftpCompareReasonCode[] = [
  'name-case-collision',
  'same-side-collision',
  'size-different',
  'mtime-different',
  'missing-remote',
  'missing-local',
  'content-not-checked',
  'not-recursive',
  'skipped-symlink',
  'special-type',
  'unknown-type',
  'unknown-attributes',
  'unreadable',
  'timeout',
  'limit-depth',
  'limit-entries',
  'limit-bytes',
  'directory-unreadable',
  'directory-changed',
  'invalid-name',
  'invalid-encoding',
  'windows-reserved-name',
  'unrepresentable-name',
  'duplicate-name',
  'index-incomplete'
]

export function orderCompareReasons(codes: SftpCompareReasonCode[]): SftpCompareReasonCode[] {
  const set = new Set(codes)
  return COMPARE_REASON_ORDER.filter((code) => set.has(code))
}

export function hasLimitOrTimeoutReason(codes: SftpCompareReasonCode[]): boolean {
  return codes.some(
    (code) =>
      code === 'timeout' ||
      code === 'limit-depth' ||
      code === 'limit-entries' ||
      code === 'limit-bytes'
  )
}

export function formatCompareTime(
  seconds: number | null,
  options: { detail?: boolean } = {}
): string {
  if (seconds === null || !Number.isFinite(seconds)) return ''
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(Math.abs(value)).padStart(2, '0')
  const yyyy = String(date.getFullYear()).padStart(4, '0')
  const mm = pad(date.getMonth() + 1)
  const dd = pad(date.getDate())
  const hh = pad(date.getHours())
  const mi = pad(date.getMinutes())
  const ss = pad(date.getSeconds())
  if (!options.detail) return `${mm}-${dd} ${hh}:${mi}:${ss}`
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const tz = `UTC${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} ${tz}`
}

export function formatCompactCompareSize(size: number | null): string {
  if (size === null || !Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(2)} KiB`
  return `${(size / (1024 * 1024)).toFixed(2)} MiB`
}

export const COMPARE_RENDER_PAGE_SIZE = 200

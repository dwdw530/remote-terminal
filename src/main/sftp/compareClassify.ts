import type {
  SftpCompareKind,
  SftpCompareReasonCode,
  SftpCompareResultKind,
  SftpCompareRow,
  SftpCompareSideEntry,
  SftpCompareSummary
} from '@shared/types'

/** One already-read directory entry. Adapters never follow symlinks. */
export interface RawCompareEntry {
  name: string
  kind: SftpCompareKind
  size: number | null
  mtimeSec: number | null
  /** True when the original name bytes could not be decoded reliably. */
  undecodable?: boolean
  /** Attribute lookup failed for this known name. */
  statError?: 'unreadable' | 'timeout'
  /** Local stat identity used only to detect replacement before recursion. */
  dev?: number | null
  ino?: number | null
}

export interface NameValidation {
  valid: boolean
  /** Structural problems mean the name cannot be indexed or matched reliably. */
  unindexable: boolean
  reasons: SftpCompareReasonCode[]
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const WINDOWS_BAD_CHARS = /[\x00-\x1f<>:"|?*]/

function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

/**
 * Validates an original entry name without "repairing" it. Names that are
 * unrepresentable on Windows or cannot be decoded are rejected rather than
 * normalized into another legal name.
 */
export function validateCompareName(rawName: string, undecodable = false): NameValidation {
  const reasons: SftpCompareReasonCode[] = []
  if (
    typeof rawName !== 'string' ||
    rawName.length === 0 ||
    rawName.includes('\0') ||
    rawName.includes('/') ||
    rawName.includes('\\')
  ) {
    return { valid: false, unindexable: true, reasons: ['invalid-name'] }
  }
  if (undecodable || rawName.includes('\uFFFD') || hasUnpairedSurrogate(rawName)) {
    reasons.push('invalid-encoding')
  }
  if (rawName === '.' || rawName === '..') {
    reasons.push('invalid-name')
    return { valid: false, unindexable: true, reasons }
  }
  if (reasons.length > 0) {
    return { valid: false, unindexable: true, reasons }
  }
  if (WINDOWS_RESERVED.test(rawName)) reasons.push('windows-reserved-name')
  if (
    WINDOWS_BAD_CHARS.test(rawName) ||
    /[. ]$/.test(rawName) ||
    rawName.endsWith(' ')
  ) {
    reasons.push('unrepresentable-name')
  }
  return { valid: reasons.length === 0, unindexable: false, reasons }
}

/** Conservative ambiguity index; never used to construct paths. */
export function compareCollisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[. ]+$/g, '')
}

export function normalizeCompareSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function normalizeCompareMtime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)
    ? value
    : null
}

function sortCodeUnits(values: string[]): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function joinRelative(parentRel: string, name: string): string {
  return parentRel ? `${parentRel}/${name}` : name
}

function joinSafePath(parentPath: string, name: string, sep: string): string {
  if (!parentPath) return name
  if (parentPath === sep) return `${sep}${name}`
  if (parentPath.endsWith(sep)) return `${parentPath}${name}`
  return `${parentPath}${sep}${name}`
}

interface IndexedEntry {
  raw: RawCompareEntry
  validation: NameValidation
  key: string
  side: 'local' | 'remote'
  relativePath: string
  safePath: string | null
}

export interface DirectoryRowContext {
  parentRel: string
  localParentPath: string
  remoteParentPath: string
  recursive: boolean
}

export interface DirectoryRowBuildResult {
  rows: SftpCompareRow[]
}

function sideEntryFor(entry: IndexedEntry, _parentRel: string): SftpCompareSideEntry {
  const usable =
    entry.raw.kind === 'file' && !entry.raw.statError
      ? { size: normalizeCompareSize(entry.raw.size), mtimeSec: normalizeCompareMtime(entry.raw.mtimeSec) }
      : { size: null, mtimeSec: null }
  return {
    name: entry.raw.name,
    path: entry.safePath,
    relativePath: entry.relativePath,
    kind: entry.raw.kind,
    size: usable.size,
    mtimeSec: usable.mtimeSec
  }
}

function uniqueReasons(codes: SftpCompareReasonCode[]): SftpCompareReasonCode[] {
  return [...new Set(codes)]
}

interface GroupBucket {
  local: IndexedEntry[]
  remote: IndexedEntry[]
}

function makeRow(
  result: SftpCompareResultKind,
  localEntries: IndexedEntry[],
  remoteEntries: IndexedEntry[],
  context: DirectoryRowContext,
  options: {
    localMissing?: boolean
    remoteMissing?: boolean
    localUnknown?: boolean
    remoteUnknown?: boolean
    localReasons?: SftpCompareReasonCode[]
    remoteReasons?: SftpCompareReasonCode[]
    rowReasons?: SftpCompareReasonCode[]
    localSideEntryOverrides?: Partial<SftpCompareSideEntry>
    remoteSideEntryOverrides?: Partial<SftpCompareSideEntry>
  } = {}
): SftpCompareRow {
  const localSideEntries = localEntries.map((entry) => ({
    ...sideEntryFor(entry, context.parentRel),
    ...options.localSideEntryOverrides
  }))
  const remoteSideEntries = remoteEntries.map((entry) => ({
    ...sideEntryFor(entry, context.parentRel),
    ...options.remoteSideEntryOverrides
  }))
  const localStatus = localSideEntries.length
    ? 'present'
    : options.localUnknown
      ? 'unknown'
      : 'missing'
  const remoteStatus = remoteSideEntries.length
    ? 'present'
    : options.remoteUnknown
      ? 'unknown'
      : 'missing'
  const relativePaths = sortCodeUnits([
    ...new Set([
      ...localSideEntries.map((entry) => entry.relativePath),
      ...remoteSideEntries.map((entry) => entry.relativePath)
    ])
  ])
  if (relativePaths.length === 0) relativePaths.push(joinRelative(context.parentRel, ''))
  const primary = relativePaths[0]
  const localReasons = options.localReasons ?? []
  const remoteReasons = options.remoteReasons ?? []
  const rowReasons = uniqueReasons([
    ...(options.rowReasons ?? []),
    ...localReasons,
    ...remoteReasons
  ])
  return {
    id: `row:${primary}`,
    result,
    relativePath: primary,
    relativePaths,
    local: {
      status: localStatus,
      entries: localSideEntries,
      reasonCodes: localReasons
    },
    remote: {
      status: remoteStatus,
      entries: remoteSideEntries,
      reasonCodes: remoteReasons
    },
    reasonCodes: rowReasons
  }
}

function classifyPair(
  local: IndexedEntry,
  remote: IndexedEntry,
  context: DirectoryRowContext
): SftpCompareRow {
  const localReasons: SftpCompareReasonCode[] = []
  const remoteReasons: SftpCompareReasonCode[] = []
  if (local.raw.statError) localReasons.push(local.raw.statError)
  if (remote.raw.statError) remoteReasons.push(remote.raw.statError)

  const localKind = local.raw.kind
  const remoteKind = remote.raw.kind
  const rowReasons: SftpCompareReasonCode[] = []

  if (localKind === 'symlink' || remoteKind === 'symlink') {
    if (localKind === 'symlink') localReasons.push('skipped-symlink')
    if (remoteKind === 'symlink') remoteReasons.push('skipped-symlink')
    rowReasons.push('skipped-symlink')
    return makeRow('uncompared', [local], [remote], context, {
      localReasons,
      remoteReasons,
      rowReasons
    })
  }
  if (localKind === 'special' || remoteKind === 'special') {
    if (localKind === 'special') localReasons.push('special-type')
    if (remoteKind === 'special') remoteReasons.push('special-type')
    rowReasons.push('special-type')
    return makeRow('uncompared', [local], [remote], context, {
      localReasons,
      remoteReasons,
      rowReasons
    })
  }
  if (localKind === 'unknown' || remoteKind === 'unknown') {
    if (localKind === 'unknown' && localReasons.length === 0) {
      localReasons.push('unknown-type')
    }
    if (remoteKind === 'unknown' && remoteReasons.length === 0) {
      remoteReasons.push('unknown-type')
    }
    rowReasons.push('unknown-type')
    return makeRow('uncompared', [local], [remote], context, {
      localReasons,
      remoteReasons,
      rowReasons
    })
  }
  if (localKind === 'directory' && remoteKind === 'directory') {
    return makeRow('common-directory', [local], [remote], context, {
      rowReasons: context.recursive ? [] : ['not-recursive']
    })
  }
  if (localKind !== remoteKind) {
    return makeRow('type-conflict', [local], [remote], context)
  }

  // Both ordinary files.
  const localSize = normalizeCompareSize(local.raw.size)
  const remoteSize = normalizeCompareSize(remote.raw.size)
  const localMtime = normalizeCompareMtime(local.raw.mtimeSec)
  const remoteMtime = normalizeCompareMtime(remote.raw.mtimeSec)
  if (localSize === null || localMtime === null) localReasons.push('unknown-attributes')
  if (remoteSize === null || remoteMtime === null) remoteReasons.push('unknown-attributes')
  if (
    localSize === null ||
    remoteSize === null ||
    localMtime === null ||
    remoteMtime === null
  ) {
    return makeRow('uncompared', [local], [remote], context, {
      localReasons,
      remoteReasons,
      rowReasons: ['unknown-attributes']
    })
  }
  if (localSize !== remoteSize) rowReasons.push('size-different')
  if (localMtime !== remoteMtime) rowReasons.push('mtime-different')
  if (rowReasons.length > 0) {
    return makeRow('attributes-different', [local], [remote], context, {
      localReasons,
      remoteReasons,
      rowReasons
    })
  }
  return makeRow('attributes-same', [local], [remote], context, {
    localReasons,
    remoteReasons,
    rowReasons: ['content-not-checked']
  })
}

function classifyInvalidPair(
  local: IndexedEntry,
  remote: IndexedEntry,
  context: DirectoryRowContext
): SftpCompareRow {
  const localReasons = [...local.validation.reasons]
  const remoteReasons = [...remote.validation.reasons]
  return makeRow('uncompared', [local], [remote], context, {
    localReasons,
    remoteReasons,
    rowReasons: [...localReasons, ...remoteReasons]
  })
}

function classifySingleSide(
  entry: IndexedEntry,
  side: 'local' | 'remote',
  context: DirectoryRowContext,
  indexIncomplete: boolean
): SftpCompareRow {
  const sideReasons: SftpCompareReasonCode[] = []
  const invalid = !entry.validation.valid
  if (entry.raw.statError) sideReasons.push(entry.raw.statError)
  if (invalid) sideReasons.push(...entry.validation.reasons)
  const rowReasons: SftpCompareReasonCode[] = [...sideReasons]
  const isLocal = side === 'local'
  const missingOptions = isLocal
    ? { remoteUnknown: invalid || indexIncomplete }
    : { localUnknown: invalid || indexIncomplete }
  const sideReasonOptions = isLocal ? { localReasons: sideReasons } : { remoteReasons: sideReasons }
  const present = isLocal ? [entry] : []
  const other = isLocal ? [] : [entry]

  const makeSingle = (
    result: SftpCompareResultKind,
    extraReasons: SftpCompareReasonCode[]
  ): SftpCompareRow =>
    makeRow(result, present, other, context, {
      ...missingOptions,
      ...sideReasonOptions,
      rowReasons: [...rowReasons, ...extraReasons]
    })

  if (invalid) {
    return makeSingle('uncompared', [])
  }
  if (entry.raw.kind === 'symlink') {
    sideReasons.push('skipped-symlink')
    rowReasons.push('skipped-symlink')
    return makeSingle('uncompared', [])
  }
  if (entry.raw.kind === 'special') {
    sideReasons.push('special-type')
    rowReasons.push('special-type')
    return makeSingle('uncompared', [])
  }
  if (entry.raw.kind === 'unknown') {
    rowReasons.push('unknown-type')
    return makeSingle('uncompared', ['unknown-type'])
  }
  if (indexIncomplete) {
    return makeSingle('uncompared', ['index-incomplete'])
  }
  if (entry.raw.kind === 'file') {
    const size = normalizeCompareSize(entry.raw.size)
    const mtime = normalizeCompareMtime(entry.raw.mtimeSec)
    if (size === null || mtime === null) {
      sideReasons.push('unknown-attributes')
      rowReasons.push('unknown-attributes')
    }
  }
  const missingReasons = isLocal ? ['missing-remote' as const] : ['missing-local' as const]
  return makeSingle(isLocal ? 'only-local' : 'only-remote', missingReasons)
}

/**
 * Builds one row per relative path or conflict group for a directory pair.
 * Both listings must already be complete; unreadable subdirectories are
 * handled by the traversal before this function runs.
 */
export function buildDirectoryRows(
  localEntries: RawCompareEntry[],
  remoteEntries: RawCompareEntry[],
  context: DirectoryRowContext
): DirectoryRowBuildResult {
  const toIndexed = (
    raw: RawCompareEntry,
    side: 'local' | 'remote',
    parentPath: string,
    sep: string
  ): IndexedEntry => {
    const validation = validateCompareName(raw.name, raw.undecodable === true)
    const structuralInvalid = validation.reasons.some(
      (code) => code === 'invalid-name' || code === 'invalid-encoding'
    )
    return {
      raw,
      validation,
      key: compareCollisionKey(raw.name),
      side,
      relativePath: joinRelative(context.parentRel, raw.name),
      safePath: structuralInvalid ? null : joinSafePath(parentPath, raw.name, sep)
    }
  }

  const localSep = context.localParentPath.includes('/') ? '/' : '\\'
  const local = localEntries
    .filter((entry) => entry.name !== '.' && entry.name !== '..')
    .map((entry) => toIndexed(entry, 'local', context.localParentPath, localSep))
  const remote = remoteEntries
    .filter((entry) => entry.name !== '.' && entry.name !== '..')
    .map((entry) => toIndexed(entry, 'remote', context.remoteParentPath, '/'))

  const localDupCounts = new Map<string, number>()
  for (const entry of local) localDupCounts.set(entry.raw.name, (localDupCounts.get(entry.raw.name) ?? 0) + 1)
  const remoteDupCounts = new Map<string, number>()
  for (const entry of remote) remoteDupCounts.set(entry.raw.name, (remoteDupCounts.get(entry.raw.name) ?? 0) + 1)

  const indexIncomplete = [...local, ...remote].some((entry) => entry.validation.unindexable)

  const buckets = new Map<string, GroupBucket>()
  const bucketFor = (key: string): GroupBucket => {
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { local: [], remote: [] }
      buckets.set(key, bucket)
    }
    return bucket
  }
  for (const entry of local) bucketFor(entry.key).local.push(entry)
  for (const entry of remote) bucketFor(entry.key).remote.push(entry)

  const rows: SftpCompareRow[] = []
  for (const bucket of buckets.values()) {
    const all = [...bucket.local, ...bucket.remote]
    if (all.length === 0) continue

    const localNames = bucket.local.map((entry) => entry.raw.name)
    const remoteNames = bucket.remote.map((entry) => entry.raw.name)
    const distinctNames = new Set([...localNames, ...remoteNames])
    const exactSinglePair =
      bucket.local.length === 1 &&
      bucket.remote.length === 1 &&
      bucket.local[0].raw.name === bucket.remote[0].raw.name

    if (exactSinglePair) {
      const l = bucket.local[0]
      const r = bucket.remote[0]
      if (!l.validation.valid || !r.validation.valid) {
        rows.push(classifyInvalidPair(l, r, context))
      } else {
        rows.push(classifyPair(l, r, context))
      }
      continue
    }

    if (all.length === 1) {
      const entry = all[0]
      rows.push(classifySingleSide(entry, entry.side, context, indexIncomplete))
      continue
    }

    const allSameName = distinctNames.size === 1
    const allInvalidOnly = all.every((entry) => !entry.validation.valid)
    if (allSameName || allInvalidOnly) {
      // Duplicate identical names (or only unusable names): cannot confirm
      // entries, so keep them uncompared with explicit reasons.
      const rowReasons: SftpCompareReasonCode[] = []
      const localReasons: SftpCompareReasonCode[] = []
      const remoteReasons: SftpCompareReasonCode[] = []
      const addReasons = (target: SftpCompareReasonCode[], codes: SftpCompareReasonCode[]): void => {
        for (const code of codes) {
          if (!target.includes(code)) target.push(code)
          if (!rowReasons.includes(code)) rowReasons.push(code)
        }
      }
      for (const entry of bucket.local) {
        if (!entry.validation.valid) addReasons(localReasons, entry.validation.reasons)
        if (entry.raw.statError) addReasons(localReasons, [entry.raw.statError])
      }
      for (const entry of bucket.remote) {
        if (!entry.validation.valid) addReasons(remoteReasons, entry.validation.reasons)
        if (entry.raw.statError) addReasons(remoteReasons, [entry.raw.statError])
      }
      if (allSameName && distinctNames.size === 1) {
        const name = [...distinctNames][0]
        const repeated =
          (localDupCounts.get(name) ?? 0) > 1 || (remoteDupCounts.get(name) ?? 0) > 1
        if (repeated) {
          addReasons(localReasons, bucket.local.some((e) => (localDupCounts.get(e.raw.name) ?? 0) > 1) ? ['duplicate-name'] : [])
          addReasons(remoteReasons, bucket.remote.some((e) => (remoteDupCounts.get(e.raw.name) ?? 0) > 1) ? ['duplicate-name'] : [])
          if (!rowReasons.includes('duplicate-name')) rowReasons.push('duplicate-name')
        }
      }
      if (rowReasons.length === 0) rowReasons.push('duplicate-name')
      rows.push(
        makeRow('uncompared', bucket.local, bucket.remote, context, {
          localReasons,
          remoteReasons,
          rowReasons,
          localUnknown: bucket.local.length === 0 ? true : undefined,
          remoteUnknown: bucket.remote.length === 0 ? true : undefined
        })
      )
      continue
    }

    // Distinct original names sharing a collision key: name conflict.
    const localReasons: SftpCompareReasonCode[] = []
    const remoteReasons: SftpCompareReasonCode[] = []
    const rowReasons: SftpCompareReasonCode[] = ['name-case-collision']
    if (bucket.local.length > 1 || bucket.remote.length > 1) rowReasons.push('same-side-collision')
    for (const entry of bucket.local) {
      for (const code of entry.validation.reasons) {
        if (!localReasons.includes(code)) localReasons.push(code)
        if (!rowReasons.includes(code)) rowReasons.push(code)
      }
      if (entry.raw.statError && !localReasons.includes(entry.raw.statError)) {
        localReasons.push(entry.raw.statError)
        rowReasons.push(entry.raw.statError)
      }
    }
    for (const entry of bucket.remote) {
      for (const code of entry.validation.reasons) {
        if (!remoteReasons.includes(code)) remoteReasons.push(code)
        if (!rowReasons.includes(code)) rowReasons.push(code)
      }
      if (entry.raw.statError && !remoteReasons.includes(entry.raw.statError)) {
        remoteReasons.push(entry.raw.statError)
        rowReasons.push(entry.raw.statError)
      }
    }
    rows.push(
      makeRow('name-conflict', bucket.local, bucket.remote, context, {
        localReasons,
        remoteReasons,
        rowReasons,
        localUnknown: bucket.local.length === 0 ? indexIncomplete : undefined,
        remoteUnknown: bucket.remote.length === 0 ? indexIncomplete : undefined
      })
    )
  }

  return { rows }
}

export function isCompareDifference(result: SftpCompareResultKind): boolean {
  return (
    result === 'name-conflict' ||
    result === 'type-conflict' ||
    result === 'attributes-different' ||
    result === 'only-local' ||
    result === 'only-remote'
  )
}

export function summarizeCompareRows(rows: SftpCompareRow[]): SftpCompareSummary {
  const summary: SftpCompareSummary = {
    total: rows.length,
    differences: 0,
    uncompared: 0,
    same: 0,
    directories: 0
  }
  for (const row of rows) {
    if (isCompareDifference(row.result)) summary.differences += 1
    else if (row.result === 'uncompared') summary.uncompared += 1
    else if (row.result === 'attributes-same') summary.same += 1
    else if (row.result === 'common-directory') summary.directories += 1
  }
  return summary
}

function compareSegmentArrays(a: string, b: string): number {
  const as = a.split('/')
  const bs = b.split('/')
  const len = Math.min(as.length, bs.length)
  for (let i = 0; i < len; i += 1) {
    if (as[i] < bs[i]) return -1
    if (as[i] > bs[i]) return 1
  }
  return as.length - bs.length
}

/** Stable ordering: original relative path, prefix directories before children. */
export function sortCompareRows(rows: SftpCompareRow[]): SftpCompareRow[] {
  return [...rows].sort((a, b) => {
    const byPath = compareSegmentArrays(a.relativePath, b.relativePath)
    if (byPath !== 0) return byPath
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

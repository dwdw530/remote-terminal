import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  SftpCompareReasonCode,
  SftpCompareResult,
  SftpCompareRow,
  SftpCompareSide
} from '@shared/types'
import { useLanguage, t } from '../i18n'
import {
  COMPARE_FILTERS,
  COMPARE_FILTER_LABELS,
  COMPARE_RENDER_PAGE_SIZE,
  compareFilterCounts,
  compareRowDisplayName,
  compareRowLabelCode,
  compareRowTone,
  filterCompareRows,
  formatCompactCompareSize,
  formatCompareTime,
  hasLimitOrTimeoutReason,
  orderCompareReasons,
  type CompareFilterKey
} from '../workspace/sftpCompareView'

export interface SftpCompareTarget {
  sessionId: string
  sessionName: string
  userHostPort: string
  localRoot: string
  remoteRoot: string
  targetFingerprint: string
}

interface SftpCompareDialogProps {
  target: SftpCompareTarget
  /** False as soon as the session/connection/root pair backing the dialog changes. */
  targetValid: boolean
  /** Another modal (for example a transfer conflict) is currently on top. */
  blockedByOtherModal: boolean
  onClose: () => void
}

type Phase = 'ready' | 'busy' | 'done' | 'failed' | 'stale'

interface CompareFailure {
  message: string
  code?: string
  side?: 'local' | 'remote'
  path?: string
}

const ICON_PATHS: Record<string, string> = {
  compare:
    'M3 5h7v14H3ZM14 5h7v14h-7ZM5.5 9h2m-2 4h2m10-4h2m-2 6h2',
  lock: 'M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3',
  close: 'M5 5l14 14M19 5 5 19',
  local: 'M2 4h20v13H2ZM12 17v4m-5 0h10',
  remote: 'M3 3h18v7H3ZM3 14h18v7H3ZM7 6h1m-1 11h1',
  chevron: 'M9 5l7 7-7 7',
  file: 'M5 2h9l5 5v15H5ZM14 2v6h5M9 13h6m-6 4h5',
  folder: 'M2 6V4h8l2 3h10v13H2ZM2 10h20',
  refresh: 'M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 15 3M4 13a8 8 0 0 0 15 3',
  stop: 'M6 6h12v12H6Z',
  diff: 'M5 8h14M5 16h14M15 4 9 20',
  localRow: 'M4 12h16M9 7l-5 5 5 5',
  farRow: 'M4 12h16m-5-5 5 5-5 5',
  conflict: 'M12 3 2 21h20L12 3Zm0 6v5m0 3v.5',
  skip: 'M4 4l16 16M9 3H3v6m12 12h6v-6',
  same: 'M5 9h14M5 15h14',
  search: 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15 15l6 6'
}

function Icon({ name, className }: { name: string; className?: string }): React.JSX.Element {
  return (
    <svg
      className={className ? `cmp-icon ${className}` : 'cmp-icon'}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICON_PATHS[name] ?? ICON_PATHS.file} />
    </svg>
  )
}

const KIND_LABEL: Record<string, string> = {
  file: '文件',
  directory: '目录',
  symlink: '符号链接',
  special: '特殊类型',
  unknown: '类型未知'
}

const REASON_TEXT: Record<SftpCompareReasonCode, string> = {
  'name-case-collision': '名称仅大小写、规范形式或尾点尾空格不同，未自动配对。',
  'same-side-collision': '同一侧存在多个共享冲突名称的条目，整组保留各个原名。',
  'size-different': '文件字节数不同。',
  'mtime-different': '修改时间（秒级）不同。',
  'missing-remote': '远端目录已完整列出，未找到同名条目。',
  'missing-local': '本地目录已完整列出，未找到同名条目。',
  'content-not-checked': '大小与秒级修改时间相同，未校验文件内容。',
  'not-recursive': '未勾选“包含双方共有的子目录”，未检查目录内部。',
  'skipped-symlink': '比较跳过符号链接或接合点，未读取链接目标。',
  'special-type': '跳过特殊文件类型（设备、管道或套接字）。',
  'unknown-type': '无法确认条目类型，未进行比较。',
  'unknown-attributes': '属性缺失或不可靠，未知值不填零，未进行比较。',
  unreadable: '该侧无法读取此条目。',
  timeout: '读取超时，未完成该范围。',
  'limit-depth': '超过遍历深度上限（16 层），未读取更深层。',
  'limit-entries': '超过条目上限（10,000 项），未读取该范围。',
  'limit-bytes': '结果超过大小上限（8 MiB），未读取该范围。',
  'directory-unreadable': '无法读取该子目录，子项未参与比较。',
  'directory-changed': '目录在比较过程中被替换或发生变化，已停止该分支。',
  'invalid-name': '名称包含不允许的字符或路径片段，未进行比较。',
  'invalid-encoding': '名称解码损坏，无法确认原名。',
  'windows-reserved-name': '名称为 Windows 保留名称，不能安全比较。',
  'unrepresentable-name': '名称包含 Windows 不可表示的字符（如尾点、尾空格或特殊符号）。',
  'duplicate-name': '同一侧存在重复原名，无法确认条目。',
  'index-incomplete': '该目录存在无法确认的原名，未推断另一侧缺失。'
}

function reasonText(code: SftpCompareReasonCode): string {
  return t(REASON_TEXT[code] ?? '未比较')
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `cmp-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function sideSummaryText(side: SftpCompareSide): React.JSX.Element {
  if (side.status === 'missing') return <span>{t('—')}</span>
  if (side.status === 'unknown') return <span>{t('未知')}</span>
  return (
    <>
      {side.entries.map((entry, index) => (
        <div key={`${entry.name}-${index}`} className="cmp-data-line">
          {entry.kind === 'file' ? (
            <>
              <span>
                {entry.size !== null ? formatCompactCompareSize(entry.size) : t('大小未知')}
              </span>
              <small>
                {entry.mtimeSec !== null ? formatCompareTime(entry.mtimeSec) : t('时间未知')}
              </small>
            </>
          ) : (
            <span>{t(KIND_LABEL[entry.kind] ?? '未知')}</span>
          )}
        </div>
      ))}
    </>
  )
}

const DIRECTIONAL_REASONS: SftpCompareReasonCode[] = [
  'unreadable',
  'timeout',
  'limit-entries',
  'limit-bytes',
  'directory-changed',
  'unknown-attributes'
]

function SideDetail({ side }: { side: SftpCompareSide }): React.JSX.Element {
  if (side.status === 'missing') {
    return <small className="cmp-detail-missing">{t('未找到')}</small>
  }
  if (side.status === 'unknown') {
    return <small className="cmp-detail-missing">{t('无法确认')}</small>
  }
  const sideReasons = orderCompareReasons(side.reasonCodes).filter((code) =>
    DIRECTIONAL_REASONS.includes(code)
  )
  return (
    <div className="cmp-detail-entries">
      {sideReasons.length > 0 && (
        <small className="cmp-detail-missing" data-side-reason={sideReasons.join(' ')}>
          {t('该侧原因：{reason}', {
            reason: sideReasons.map((code) => reasonText(code)).join('；')
          })}
        </small>
      )}
      {side.entries.map((entry, index) => (
        <div key={`${entry.name}-${index}`} className="cmp-detail-entry">
          <code>{entry.path ?? entry.name}</code>
          <span className="cmp-detail-kind">
            {t(KIND_LABEL[entry.kind] ?? '未知')}
            {entry.kind === 'file' && entry.size !== null
              ? ` · ${t('{n} 字节', { n: entry.size.toLocaleString() })}`
              : ''}
          </span>
          {entry.kind === 'file' && entry.size === null && (
            <small className="cmp-detail-missing">{t('大小未知')}</small>
          )}
          {entry.kind === 'file' && (
            <small className="cmp-detail-time">
              {entry.mtimeSec !== null
                ? formatCompareTime(entry.mtimeSec, { detail: true })
                : t('时间未知')}
            </small>
          )}
          {entry.kind === 'symlink' && (
            <small className="cmp-detail-missing">{t('未读取链接目标')}</small>
          )}
          {entry.kind === 'directory' && (
            <small className="cmp-detail-missing">{t('目录自身大小与修改时间不参与比较')}</small>
          )}
        </div>
      ))}
    </div>
  )
}

export function SftpCompareDialog({
  target,
  targetValid,
  blockedByOtherModal,
  onClose
}: SftpCompareDialogProps): React.JSX.Element {
  useLanguage()
  const [phase, setPhase] = useState<Phase>('ready')
  const [recursive, setRecursive] = useState(false)
  const [result, setResult] = useState<SftpCompareResult | null>(null)
  const [failure, setFailure] = useState<CompareFailure | null>(null)
  const [justStopped, setJustStopped] = useState(false)
  const [filter, setFilter] = useState<CompareFilterKey>('focus')
  const [search, setSearch] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [renderLimit, setRenderLimit] = useState(COMPARE_RENDER_PAGE_SIZE)

  const mountedRef = useRef(true)
  const sequenceRef = useRef(0)
  const activeRequestRef = useRef<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const startButtonRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const filterRef = useRef<HTMLSelectElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const detailsRef = useRef<HTMLTableRowElement>(null)

  const resetView = useCallback((): void => {
    setFilter('focus')
    setSearch('')
    setExpandedId(null)
    setRenderLimit(COMPARE_RENDER_PAGE_SIZE)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [])

  const cancelActive = useCallback((): void => {
    const active = activeRequestRef.current
    activeRequestRef.current = null
    sequenceRef.current += 1
    if (active) {
      void window.remoteApi.sftp.cancelCompare(active).catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const id = requestAnimationFrame(() => startButtonRef.current?.focus())
    return () => {
      mountedRef.current = false
      cancelAnimationFrame(id)
      cancelActive()
    }
  }, [cancelActive])

  useEffect(() => {
    if (targetValid) return
    cancelActive()
    setResult(null)
    setFailure(null)
    setJustStopped(false)
    setPhase('stale')
    setExpandedId(null)
  }, [targetValid, cancelActive])

  useEffect(() => {
    if (!expandedId) return
    const id = requestAnimationFrame(() => {
      const details = detailsRef.current
      if (details) details.scrollIntoView({ block: 'nearest' })
      const button = scrollRef.current?.querySelector<HTMLButtonElement>(
        `button[data-cmp-row="${CSS.escape(expandedId)}"]`
      )
      button?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(id)
  }, [expandedId])

  const handleClose = useCallback((): void => {
    cancelActive()
    onClose()
  }, [cancelActive, onClose])

  const stopCompare = useCallback((): void => {
    if (phase !== 'busy') return
    cancelActive()
    setPhase('ready')
    setJustStopped(true)
    setResult(null)
    setFailure(null)
    resetView()
    requestAnimationFrame(() => startButtonRef.current?.focus())
  }, [phase, cancelActive, resetView])

  const startCompare = useCallback(async (): Promise<void> => {
    if (phase === 'busy' || phase === 'stale') return
    const requestId = makeRequestId()
    const sequence = ++sequenceRef.current
    activeRequestRef.current = requestId
    setPhase('busy')
    setResult(null)
    setFailure(null)
    setJustStopped(false)
    resetView()
    try {
      const res = await window.remoteApi.sftp.compareDirectories({
        requestId,
        sessionId: target.sessionId,
        localRoot: target.localRoot,
        remoteRoot: target.remoteRoot,
        recursive,
        targetFingerprint: target.targetFingerprint
      })
      if (
        !mountedRef.current ||
        sequence !== sequenceRef.current ||
        activeRequestRef.current !== requestId
      ) {
        return
      }
      activeRequestRef.current = null
      if (!res.ok) {
        if (res.code === 'cancelled') return
        if (res.code === 'target-invalid') {
          setPhase('stale')
          setResult(null)
          setFailure(null)
          return
        }
        setPhase('failed')
        setFailure({
          message: res.error,
          code: res.code,
          side: res.side,
          path: res.path
        })
        return
      }
      const data = res.data
      if (
        data.requestId !== requestId ||
        data.scope.sessionId !== target.sessionId ||
        data.scope.localRoot !== target.localRoot ||
        data.scope.remoteRoot !== target.remoteRoot ||
        data.scope.targetFingerprint !== target.targetFingerprint
      ) {
        return
      }
      setResult(data)
      setPhase('done')
      resetView()
    } catch (err) {
      if (
        !mountedRef.current ||
        sequence !== sequenceRef.current ||
        activeRequestRef.current !== requestId
      ) {
        return
      }
      activeRequestRef.current = null
      setPhase('failed')
      setFailure({ message: err instanceof Error ? err.message : t('目录比较失败，请重试') })
    }
  }, [phase, recursive, target, resetView])

  const handleRunClick = (): void => {
    if (phase === 'busy') stopCompare()
    else void startCompare()
  }

  const handleScopeChange = (checked: boolean): void => {
    if (phase === 'busy' || phase === 'stale') return
    setRecursive(checked)
    setResult(null)
    setFailure(null)
    setJustStopped(false)
    setPhase('ready')
    resetView()
  }

  const counts = useMemo(
    () => (result ? compareFilterCounts(result.rows) : null),
    [result]
  )
  const filtered = useMemo(
    () => (result ? filterCompareRows(result.rows, filter, search) : []),
    [result, filter, search]
  )
  const visible = filtered.slice(0, renderLimit)

  const handleFilterChange = (next: CompareFilterKey): void => {
    setFilter(next)
    setExpandedId(null)
    setRenderLimit(COMPARE_RENDER_PAGE_SIZE)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  const handleSearchChange = (next: string): void => {
    setSearch(next)
    setExpandedId(null)
    setRenderLimit(COMPARE_RENDER_PAGE_SIZE)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  const resetFiltersAndFocus = (): void => {
    handleFilterChange('all')
    handleSearchChange('')
    requestAnimationFrame(() => filterRef.current?.focus())
  }

  const toggleRow = (id: string): void => {
    setExpandedId((prev) => (prev === id ? null : id))
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (blockedByOtherModal) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation()
      return
    }
    if (event.key === 'Escape') {
      const targetEl = event.target
      if (targetEl instanceof HTMLSelectElement) {
        // Let the native select popup handle its own Escape first.
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (phase === 'busy') {
        stopCompare()
      } else if (expandedId !== null) {
        setExpandedId(null)
      } else if (search) {
        handleSearchChange('')
        searchRef.current?.focus()
      } else {
        handleClose()
      }
      return
    }
    if (event.key === 'Tab') {
      const root = dialogRef.current
      if (!root) return
      const focusable = [
        ...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ].filter((el) => el.getClientRects().length > 0)
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault()
        first.focus()
      }
      event.stopPropagation()
      return
    }
    event.stopPropagation()
  }

  const runBusy = phase === 'busy'
  const runDisabled = phase === 'stale'
  const runLabel = runBusy
    ? t('停止比较')
    : phase === 'done'
      ? t('重新比较')
      : phase === 'failed'
        ? t('重试')
        : t('开始比较')
  const scopeText = recursive ? t('包含共有子目录') : t('仅当前层')
  const showTools = phase === 'done' && result !== null

  const failureTitle = (): string => {
    if (!failure) return t('比较失败')
    if (failure.code === 'root-unreadable') return t('无法读取根目录')
    if (failure.code === 'timeout') return t('读取超时')
    if (failure.code === 'root-limit') return t('目录过大或条目过多')
    return t('比较失败')
  }

  const failureDetail = (): string => {
    if (!failure) return ''
    if (failure.side && failure.path) {
      const side = failure.side === 'local' ? t('本地') : t('远端')
      return `${side} ${failure.path}：${failure.message}`
    }
    return failure.message
  }

  return (
    <div
      className="modal-backdrop sftp-compare-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !blockedByOtherModal) handleClose()
      }}
    >
      <div
        ref={dialogRef}
        className={`sftp-compare-dialog${blockedByOtherModal ? ' is-blocked' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sftp-compare-title"
        onKeyDown={handleKeyDown}
        style={blockedByOtherModal ? { pointerEvents: 'none' } : undefined}
      >
        <header className="cmp-header">
          <Icon name="compare" className="cmp-head-icon" />
          <h1 id="sftp-compare-title">{t('目录比较')}</h1>
          <span className="cmp-readonly">
            <Icon name="lock" />
            {t('只读预览')}
          </span>
          <button
            type="button"
            className="cmp-icon-btn"
            aria-label={t('关闭目录比较')}
            title={t('关闭 (Esc)')}
            onClick={handleClose}
            data-testid="sftp-compare-close"
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="cmp-targets">
          <div className="cmp-source">
            <b>
              <Icon name="local" />
              {t('本地')}
            </b>
            <code>{target.localRoot}</code>
          </div>
          <div className="cmp-source cmp-source-remote">
            <b>
              <Icon name="remote" />
              {t('远端 · {session}　{userHostPort}', {
                session: target.sessionName,
                userHostPort: target.userHostPort
              })}
            </b>
            <code>{target.remoteRoot}</code>
          </div>
        </div>

        <div className="cmp-scope">
          <label>
            <input
              type="checkbox"
              checked={recursive}
              disabled={phase === 'busy' || phase === 'stale'}
              onChange={(event) => handleScopeChange(event.target.checked)}
              data-testid="sftp-compare-recursive"
            />
            {t('包含双方共有的子目录')}
          </label>
          <span className="cmp-sub">{t('只比较名称、类型、大小和修改时间，不读取文件内容。')}</span>
          <button
            ref={startButtonRef}
            type="button"
            className={`cmp-run${runBusy ? ' is-busy' : ''}`}
            disabled={runDisabled}
            onClick={handleRunClick}
            data-testid="sftp-compare-run"
          >
            <Icon name={runBusy ? 'stop' : 'refresh'} />
            {runLabel}
          </button>
        </div>

        {showTools && result.partial && (
          <div className="cmp-notice" role="status" data-testid="sftp-compare-partial">
            <strong>{t('部分结果')}</strong>
            {' · '}
            {result.partialReasons.map((code) => reasonText(code)).join('；')}
            {hasLimitOrTimeoutReason(result.partialReasons) &&
              ` ${t('可尝试关闭“包含双方共有的子目录”或缩小目录范围后重试。')}`}
          </div>
        )}

        <div className="cmp-tools" hidden={!showTools}>
          {showTools && result && counts && (
            <>
              <div className="cmp-count" aria-live="polite" data-testid="sftp-compare-summary">
                {t('{differences} 项差异 · {uncompared} 项未比较 · 共 {total} 项', {
                  differences: result.summary.differences,
                  uncompared: result.summary.uncompared,
                  total: result.summary.total
                })}
              </div>
              <select
                ref={filterRef}
                className="cmp-filter"
                aria-label={t('筛选结果')}
                value={filter}
                data-testid="sftp-compare-filter"
                onChange={(event) => handleFilterChange(event.target.value as CompareFilterKey)}
              >
                {COMPARE_FILTERS.map((key) => (
                  <option key={key} value={key}>
                    {t(COMPARE_FILTER_LABELS[key])} {counts[key]}
                  </option>
                ))}
              </select>
              <label className="cmp-search">
                <Icon name="search" />
                <input
                  ref={searchRef}
                  type="search"
                  value={search}
                  placeholder={t('搜索相对路径')}
                  aria-label={t('搜索相对路径')}
                  data-testid="sftp-compare-search"
                  onChange={(event) => handleSearchChange(event.target.value)}
                />
              </label>
            </>
          )}
        </div>

        <div
          className="cmp-scroll"
          ref={scrollRef}
          tabIndex={0}
          aria-label={t('比较结果')}
          data-testid="sftp-compare-scroll"
        >
          {phase !== 'done' || !result ? (
            <div className="cmp-blank" role="status" data-testid="sftp-compare-blank">
              {phase === 'busy' ? (
                <>
                  <strong>{t('正在比较…')}</strong>
                  <span>{t('正在读取两侧目录，可以随时停止。')}</span>
                </>
              ) : phase === 'stale' ? (
                <>
                  <strong>{t('目标已失效')}</strong>
                  <span>{t('请关闭此窗口，重新连接或核对两侧目录后再试。')}</span>
                </>
              ) : phase === 'failed' ? (
                <>
                  <strong>{failureTitle()}</strong>
                  <span>{failureDetail()}</span>
                </>
              ) : justStopped ? (
                <>
                  <strong>{t('已停止比较')}</strong>
                  <span>{t('本次结果已丢弃。')}</span>
                </>
              ) : (
                <>
                  <strong>{t('核对两侧目录后开始')}</strong>
                  <span>{t('只读取目录和属性，不传输或修改文件。')}</span>
                </>
              )}
            </div>
          ) : result.rows.length === 0 ? (
            <div className="cmp-blank" role="status" data-testid="sftp-compare-blank">
              <strong>{t('两侧目录均为空')}</strong>
              <span>{t('只读取目录和属性，不传输或修改文件。')}</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="cmp-blank" role="status" data-testid="sftp-compare-blank">
              <strong>
                {filter === 'focus' && !search && (counts?.focus ?? 0) === 0
                  ? t('未发现属性差异')
                  : t('没有匹配的条目')}
              </strong>
              <button
                type="button"
                className="cmp-reset"
                data-testid="sftp-compare-reset"
                onClick={resetFiltersAndFocus}
              >
                {t('查看全部')}
              </button>
            </div>
          ) : (
            <>
              <table className="cmp-table" aria-label={t('两侧文件属性')}>
                <thead>
                  <tr>
                    <th>{t('相对路径')}</th>
                    <th>{t('比较结果')}</th>
                    <th>{t('本地 · 大小 / 修改时间')}</th>
                    <th>{t('远端 · 大小 / 修改时间')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => {
                    const open = expandedId === row.id
                    const tone = compareRowTone(row.result)
                    const hasDirectory = [...row.local.entries, ...row.remote.entries].some(
                      (entry) => entry.kind === 'directory'
                    )
                    return (
                      <RowPair
                        key={row.id}
                        row={row}
                        open={open}
                        tone={tone}
                        hasDirectory={hasDirectory}
                        detailsRef={open ? detailsRef : undefined}
                        onToggle={() => toggleRow(row.id)}
                      />
                    )
                  })}
                </tbody>
              </table>
              {filtered.length > visible.length && (
                <div className="cmp-more">
                  <button
                    type="button"
                    className="cmp-reset"
                    data-testid="sftp-compare-more"
                    onClick={() =>
                      setRenderLimit((prev) => Math.min(filtered.length, prev + COMPARE_RENDER_PAGE_SIZE))
                    }
                  >
                    {t('再显示 {n} 项', {
                      n: Math.min(COMPARE_RENDER_PAGE_SIZE, filtered.length - visible.length)
                    })}
                  </button>
                  <span className="cmp-sub">
                    {t('已显示 {shown} / {total} 项', { shown: visible.length, total: filtered.length })}
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        <footer className="cmp-footer">
          <span aria-live="polite" data-testid="sftp-compare-scope">
            {scopeText}
            {showTools && result && counts
              ? ` · ${t('显示 {shown} / {total} 项', {
                  shown: filtered.length,
                  total: result.summary.total
                })}`
              : ''}
          </span>
          <span className="cmp-footer-note">{t('修改时间按秒比较 · 未校验文件内容')}</span>
        </footer>
      </div>
    </div>
  )
}

function RowPair({
  row,
  open,
  tone,
  hasDirectory,
  detailsRef,
  onToggle
}: {
  row: SftpCompareRow
  open: boolean
  tone: string
  hasDirectory: boolean
  detailsRef?: React.RefObject<HTMLTableRowElement | null>
  onToggle: () => void
}): React.JSX.Element {
  const reasons = orderCompareReasons(row.reasonCodes)
  const displayName = compareRowDisplayName(row)
  const label = t(compareRowLabelCode(row))
  return (
    <>
      <tr
        className={`cmp-row${open ? ' is-expanded' : ''}`}
        data-row-id={row.id}
        data-result={row.result}
        onClick={onToggle}
      >
        <td>
          <button
            type="button"
            className="cmp-file"
            aria-expanded={open}
            data-cmp-row={row.id}
          >
            <Icon name="chevron" className="cmp-chevron" />
            <Icon name={hasDirectory ? 'folder' : 'file'} className={hasDirectory ? 'cmp-folder' : undefined} />
            <span title={displayName}>{displayName}</span>
          </button>
        </td>
        <td>
          <span className={`cmp-kind tone-${tone}`}>
            <Icon name={tone === 'conflict' ? 'conflict' : tone === 'skip' ? 'skip' : tone === 'same' ? 'same' : tone === 'diff' ? 'diff' : tone === 'local' ? 'localRow' : 'farRow'} />
            {label}
          </span>
        </td>
        <td className="cmp-data" data-side={t('本地')}>
          {sideSummaryText(row.local)}
        </td>
        <td className="cmp-data" data-side={t('远端')}>
          {sideSummaryText(row.remote)}
        </td>
      </tr>
      {open && (
        <tr className="cmp-details" ref={detailsRef}>
          <td colSpan={4}>
            <div className="cmp-reasons">
              {reasons.map((code) => (
                <p key={code}>{reasonText(code)}</p>
              ))}
              {row.result === 'type-conflict' && (
                <p>{t('两侧类型不同（一侧为普通文件，另一侧为目录），未进入该目录。')}</p>
              )}
              {row.result === 'name-conflict' && (
                <p>{t('整组保留各个原名，未自动配对，也不下钻。')}</p>
              )}
            </div>
            <div className="cmp-pair">
              <div>
                <b>{t('本地')}</b>
                <SideDetail side={row.local} />
              </div>
              <div>
                <b>{t('远端')}</b>
                <SideDetail side={row.remote} />
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

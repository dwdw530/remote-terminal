import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConnectionState,
  MonitorProcess,
  MonitorSnapshot,
  SessionRecord
} from '@shared/types'
import { t, useLanguage } from '../i18n'

interface MonitorPanelProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  /** Sessions whose only restored pane is still waiting for a manual connect. */
  pendingOnlySessionIds?: string[]
  menuTarget?: { id: string } | null
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
  /** Explicit user action: attach the selected session's current monitor snapshot to the Agent. */
  onAttachToAgent?: (sessionId: string) => void
  /** Hidden by the unified bottom tool area; stays mounted so state survives switching. */
  hidden?: boolean
}

interface ChartSeries {
  values: Array<number | null>
  stroke: string
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '--'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`
}

function formatRate(bps: number | null): string {
  if (bps === null || !Number.isFinite(bps)) return '--'
  return `${formatBytes(bps)}/s`
}

function formatUptime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '--'
  const total = Math.floor(seconds)
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  return `${d}d ${h}h ${m}m`
}

function formatClock(ms: number | null): string {
  if (!ms || ms <= 0) return '--'
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function SparklineChart({
  series,
  max,
  min = 0,
  height = 44
}: {
  series: ChartSeries[]
  max?: number
  min?: number
  height?: number
}): React.JSX.Element {
  const width = 240
  const padY = 3
  const allValues = series
    .flatMap((s) => s.values)
    .filter((v): v is number => v !== null && Number.isFinite(v))
  const computedMax = max !== undefined ? max : allValues.length > 0 ? Math.max(...allValues) * 1.15 : 1
  const scaleMax = computedMax > min ? computedMax : min + 1
  const span = scaleMax - min

  const toX = (index: number, length: number): number =>
    length <= 1 ? width / 2 : (index / (length - 1)) * width
  const toY = (value: number): number => {
    const ratio = clamp((value - min) / span, 0, 1)
    return padY + (1 - ratio) * (height - padY * 2)
  }

  return (
    <svg
      className="monitor-chart"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
    >
      <line
        x1="0"
        y1={height - padY}
        x2={width}
        y2={height - padY}
        className="monitor-chart-baseline"
      />
      {series.map((s, seriesIndex) => {
        // Null points break the line: each contiguous segment is drawn separately.
        const segments: Array<Array<{ x: number; y: number }>> = []
        let current: Array<{ x: number; y: number }> = []
        s.values.forEach((value, index) => {
          if (value === null || !Number.isFinite(value)) {
            if (current.length > 0) {
              segments.push(current)
              current = []
            }
            return
          }
          current.push({
            x: toX(index, s.values.length),
            y: toY(value)
          })
        })
        if (current.length > 0) segments.push(current)
        return (
          <g key={seriesIndex}>
            {segments.map((segment, segmentIndex) => {
              if (segment.length === 1) {
                const point = segment[0]
                return (
                  <circle
                    key={segmentIndex}
                    cx={point.x}
                    cy={point.y}
                    r={1.6}
                    style={{ fill: s.stroke }}
                  />
                )
              }
              const d = segment
                .map((point, index) =>
                  `${index === 0 ? 'M' : 'L'} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`
                )
                .join(' ')
              return (
                <path
                  key={segmentIndex}
                  d={d}
                  fill="none"
                  style={{ stroke: s.stroke }}
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              )
            })}
          </g>
        )
      })}
    </svg>
  )
}

type ProcessSortKey = 'cpu' | 'mem' | 'pid'

const STATUS_TONE: Record<string, string> = {
  idle: 'tone-muted',
  sampling: 'tone-info',
  ready: 'tone-ok',
  stale: 'tone-warn',
  disconnected: 'tone-muted',
  unsupported: 'tone-warn',
  error: 'tone-danger'
}

export function MonitorPanel({
  sessions,
  states,
  preferredSessionId,
  pendingOnlySessionIds,
  menuTarget,
  onClose,
  onNotice,
  onAttachToAgent,
  hidden = false
}: MonitorPanelProps): React.JSX.Element {
  useLanguage()
  const sshSessions = useMemo(() => sessions.filter((s) => s.type === 'ssh'), [sessions])
  const pendingOnlySet = useMemo(
    () => new Set(pendingOnlySessionIds ?? []),
    [pendingOnlySessionIds]
  )
  const [selectedSessionId, setSelectedSessionId] = useState('')
  const [snapshot, setSnapshot] = useState<MonitorSnapshot | null>(null)
  const [height, setHeight] = useState(400)
  const [refreshing, setRefreshing] = useState(false)
  const [lowerView, setLowerView] = useState<'processes' | 'mounts'>('processes')
  const [processQuery, setProcessQuery] = useState('')
  const [sortKey, setSortKey] = useState<ProcessSortKey>('cpu')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  const subscriberId = useMemo(
    () => `monitor-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    []
  )
  const selectedRef = useRef('')
  const mountedRef = useRef(true)
  const lastPreferredRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Follow the active terminal session only when it actually changes; keep a
  // manual selection across unrelated session-list refreshes.
  useEffect(() => {
    const preferredChanged = lastPreferredRef.current !== preferredSessionId
    lastPreferredRef.current = preferredSessionId
    setSelectedSessionId((current) => {
      if (
        preferredChanged &&
        preferredSessionId &&
        sshSessions.some((s) => s.id === preferredSessionId)
      ) {
        return preferredSessionId
      }
      if (sshSessions.some((s) => s.id === current)) return current
      return (sshSessions.find((s) => !pendingOnlySet.has(s.id)) ?? sshSessions[0])?.id || ''
    })
  }, [preferredSessionId, sshSessions, pendingOnlySet])

  useEffect(() => {
    if (menuTarget) setSelectedSessionId(menuTarget.id)
  }, [menuTarget])

  selectedRef.current = selectedSessionId

  // Push events from the shared sampling manager.
  useEffect(() => {
    const off = window.remoteApi.monitor.onUpdate((next) => {
      if (next.sessionId === selectedRef.current) setSnapshot(next)
    })
    return off
  }, [])

  const pendingOnlySelected = Boolean(selectedSessionId && pendingOnlySet.has(selectedSessionId))

  // Visibility-gated subscription: only sample while visible and this drawer is open.
  // A pending restored pane is not connected: do not subscribe and never auto-connect.
  useEffect(() => {
    const sessionId = selectedSessionId
    if (!sessionId || pendingOnlySet.has(sessionId)) {
      setSnapshot(null)
      return
    }
    // Keep the last snapshot while hidden, but stop sampling until visible again.
    if (hidden) return
    let active = true
    const start = (): void => {
      if (!active || document.visibilityState !== 'visible') return
      void window.remoteApi.monitor.start({ sessionId, subscriberId }).then((res) => {
        if (!active || !mountedRef.current) return
        if (res.ok) setSnapshot(res.data)
      })
    }
    const stop = (): void => {
      void window.remoteApi.monitor.stop({ sessionId, subscriberId })
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    setSnapshot((prev) => (prev && prev.sessionId === sessionId ? prev : null))
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibility)
      stop()
    }
  }, [selectedSessionId, subscriberId, pendingOnlySet, hidden])

  async function handleRefresh(): Promise<void> {
    if (!selectedSessionId || refreshing) return
    setRefreshing(true)
    const res = await window.remoteApi.monitor.refresh(selectedSessionId)
    if (!mountedRef.current) return
    setRefreshing(false)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    if (selectedRef.current === selectedSessionId) setSnapshot(res.data)
  }

  async function handleConnect(): Promise<void> {
    if (!selectedSessionId) return
    const res = await window.remoteApi.ssh.connect(selectedSessionId)
    if (!res.ok) onNotice?.(res.error, 'error')
  }

  function startHeightDrag(e: React.MouseEvent): void {
    e.preventDefault()
    const startY = e.clientY
    const startHeight = height
    const onMove = (ev: MouseEvent): void => {
      const max = Math.max(280, window.innerHeight * 0.78)
      setHeight(Math.min(max, Math.max(220, startHeight + (startY - ev.clientY))))
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const status = snapshot?.status ?? 'idle'
  const latest = snapshot?.latest ?? null
  const history = snapshot?.history ?? []
  const selectedState = selectedSessionId
    ? states[selectedSessionId] ?? 'disconnected'
    : 'disconnected'

  let badgeLabel = t('等待采样')
  if (status === 'ready') {
    badgeLabel = snapshot?.deltaReady ? t('实时 · 2s') : t('首次采样（等待速率基线）')
  } else if (status === 'sampling') {
    badgeLabel = t('采样中…')
  } else if (status === 'stale') {
    badgeLabel = t('数据过期')
  } else if (status === 'disconnected') {
    badgeLabel = t('未连接')
  } else if (status === 'unsupported') {
    badgeLabel = t('不支持')
  } else if (status === 'error') {
    badgeLabel = t('采集失败')
  }
  const badgeTone =
    status === 'ready' && snapshot?.deltaReady === false ? 'tone-info' : STATUS_TONE[status] ?? 'tone-muted'

  const loadAvg = latest?.loadAvg ?? null
  const loadText = loadAvg
    ? `${loadAvg[0].toFixed(2)} / ${loadAvg[1].toFixed(2)} / ${loadAvg[2].toFixed(2)}`
    : '--'

  const filteredProcesses = useMemo<MonitorProcess[]>(() => {
    const source = latest?.processes ?? []
    const q = processQuery.trim().toLowerCase()
    const filtered = q
      ? source.filter(
          (p) =>
            String(p.pid).includes(q) ||
            p.user.toLowerCase().includes(q) ||
            p.command.toLowerCase().includes(q) ||
            p.args.toLowerCase().includes(q)
        )
      : source
    return filtered.slice().sort((a, b) => {
      if (sortKey === 'pid') return (a.pid - b.pid) * (sortDir === 'asc' ? 1 : -1)
      const av = sortKey === 'cpu' ? a.cpuPercent : a.memPercent
      const bv = sortKey === 'cpu' ? b.cpuPercent : b.memPercent
      if (av === null && bv === null) return a.pid - b.pid
      if (av === null) return 1
      if (bv === null) return -1
      const diff = av - bv
      if (diff === 0) return a.pid - b.pid
      return sortDir === 'asc' ? diff : -diff
    })
  }, [latest, processQuery, sortKey, sortDir])

  function toggleSort(key: ProcessSortKey): void {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
      return
    }
    setSortKey(key)
    setSortDir(key === 'pid' ? 'asc' : 'desc')
  }

  function sortMark(key: ProcessSortKey): string {
    if (sortKey !== key) return ''
    return sortDir === 'asc' ? ' ▲' : ' ▼'
  }

  const primaryInterfaces = (latest?.interfaces ?? [])
    .slice()
    .sort((a, b) => (b.rxBps ?? 0) + (b.txBps ?? 0) - ((a.rxBps ?? 0) + (a.txBps ?? 0)))
    .slice(0, 2)
    .map((i) => i.name)
    .join(', ')

  const showEmptyView = status === 'disconnected' || status === 'unsupported'

  return (
    <section
      className={`monitor-drawer${hidden ? ' is-dock-hidden' : ''}`}
      style={{ height: `${height}px` }}
    >
      <div
        className="monitor-resize-handle"
        onMouseDown={startHeightDrag}
        title={t('拖动调整监控面板高度')}
      />
      <div className="drawer-header monitor-header">
        <div className="drawer-title">
          <strong>{t('实时监控')}</strong>
          <span className="drawer-sub">{t('共享采样 · 2 秒刷新 · 仅内存历史')}</span>
        </div>
        <div className="monitor-head-tools">
          <select
            className="sftp-session-select"
            value={selectedSessionId}
            onChange={(e) => setSelectedSessionId(e.target.value)}
            disabled={sshSessions.length === 0}
          >
            {sshSessions.length === 0 ? (
              <option value="">{t('无可用 SSH 会话')}</option>
            ) : (
              sshSessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.host}:{s.port})
                  {states[s.id] === 'connected' ? t(' · 已连接') : ''}
                </option>
              ))
            )}
          </select>
          <span className={`monitor-badge ${badgeTone}`}>{badgeLabel}</span>
          <span className="monitor-meta mono" title={t('1 / 5 / 15 分钟平均负载')}>
            {t('负载')} {loadText}
          </span>
          <span className="monitor-meta mono">
            {t('运行时间')} {formatUptime(latest?.uptimeSeconds ?? null)}
          </span>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!selectedSessionId || refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? t('刷新中…') : t('刷新')}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!selectedSessionId}
            title={t('附加一次当前监控快照到 Agent；不会启动持续监控或自动连接')}
            onClick={() => onAttachToAgent?.(selectedSessionId)}
          >
            {t('附加到 Agent')}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title={t('收起监控面板')}>
            {t('收起 ×')}
          </button>
        </div>
      </div>

      {!selectedSessionId ? (
        <div className="monitor-empty">{t('请选择一个 SSH 会话')}</div>
      ) : pendingOnlySelected ? (
        <div className="monitor-empty monitor-pending">
          <div className="monitor-empty-title">{t('该窗格待连接')}</div>
          <div className="monitor-empty-text">
            {t('请先点击窗格中的“连接此窗格”，连接后自动开始监控。')}
          </div>
        </div>
      ) : showEmptyView ? (
        <div className="monitor-empty">
          {status === 'unsupported' ? (
            <>
              <div className="monitor-empty-title">{t('当前主机不支持完整监控')}</div>
              <div className="monitor-empty-text">
                {t('仅 Linux 主机提供完整监控数据，当前系统：{os}', {
                  os: snapshot?.osName ?? 'unknown'
                })}
              </div>
            </>
          ) : (
            <>
              <div className="monitor-empty-title">{t('当前会话未连接')}</div>
              <div className="monitor-empty-text">{t('当前会话未连接，连接后自动开始监控')}</div>
              <button
                type="button"
                className="btn-primary btn-xs"
                disabled={selectedState === 'connecting' || selectedState === 'awaiting-hostkey'}
                onClick={() => void handleConnect()}
              >
                {selectedState === 'connecting' ? t('连接中…') : t('连接会话')}
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="monitor-body">
          {status === 'stale' && snapshot && (
            <div className="monitor-banner tone-warn">
              {t('数据已过期（最后成功：{time}）：{error}', {
                time: formatClock(snapshot.lastSampledAt),
                error: snapshot.error ? t(snapshot.error) : '--'
              })}
            </div>
          )}
          {status === 'error' && snapshot && (
            <div className="monitor-banner tone-danger">
              {t('采集失败：{error}', {
                error: snapshot.error ? t(snapshot.error) : '--'
              })}
            </div>
          )}

          <div className="monitor-metrics">
            <div className="monitor-card">
              <div className="monitor-card-head">
                <span>{t('CPU 使用率')}</span>
                <span className="monitor-card-sub">
                  {latest?.cpuCores != null ? t('{count} 核', { count: latest.cpuCores }) : '--'}
                </span>
              </div>
              <div className="monitor-value">
                {latest?.cpuPercent != null ? `${latest.cpuPercent.toFixed(1)}%` : '--'}
              </div>
              <SparklineChart
                series={[
                  { values: history.map((p) => p.cpuPercent), stroke: 'var(--chart-cpu)' }
                ]}
                max={100}
              />
            </div>

            <div className="monitor-card">
              <div className="monitor-card-head">
                <span>{t('内存使用率')}</span>
                <span className="monitor-card-sub">
                  {t('Swap')} {formatBytes(latest?.swapUsedBytes ?? null)} /{' '}
                  {formatBytes(latest?.swapTotalBytes ?? null)}
                </span>
              </div>
              <div className="monitor-value">
                {latest?.memPercent != null ? `${latest.memPercent.toFixed(1)}%` : '--'}
              </div>
              <div className="monitor-card-sub mono">
                {formatBytes(latest?.memUsedBytes ?? null)} / {formatBytes(latest?.memTotalBytes ?? null)}
              </div>
              <SparklineChart
                series={[
                  { values: history.map((p) => p.memPercent), stroke: 'var(--chart-mem)' }
                ]}
                max={100}
              />
            </div>

            <div className="monitor-card">
              <div className="monitor-card-head">
                <span>{t('网络吞吐')}</span>
                <span className="monitor-card-sub" title={primaryInterfaces || undefined}>
                  {primaryInterfaces || '--'}
                </span>
              </div>
              <div className="monitor-value monitor-value-dual">
                <span className="monitor-net-rx">↓ {formatRate(latest?.netRxBps ?? null)}</span>
                <span className="monitor-net-tx">↑ {formatRate(latest?.netTxBps ?? null)}</span>
              </div>
              <SparklineChart
                series={[
                  { values: history.map((p) => p.netRxBps), stroke: 'var(--chart-net-rx)' },
                  { values: history.map((p) => p.netTxBps), stroke: 'var(--chart-net-tx)' }
                ]}
              />
            </div>

            <div className="monitor-card">
              <div className="monitor-card-head">
                <span>{t('磁盘 I/O')}</span>
                <span className="monitor-card-sub">
                  {t('读 / 写')}
                </span>
              </div>
              <div className="monitor-value monitor-value-dual">
                <span className="monitor-disk-read">
                  R {formatRate(latest?.diskReadBps ?? null)}
                </span>
                <span className="monitor-disk-write">
                  W {formatRate(latest?.diskWriteBps ?? null)}
                </span>
              </div>
              <SparklineChart
                series={[
                  { values: history.map((p) => p.diskReadBps), stroke: 'var(--chart-disk-read)' },
                  { values: history.map((p) => p.diskWriteBps), stroke: 'var(--chart-disk-write)' }
                ]}
              />
            </div>
          </div>

          <div className="monitor-lower">
            <div className="monitor-tabs">
              <button
                type="button"
                className={`monitor-tab ${lowerView === 'processes' ? 'is-active' : ''}`}
                onClick={() => setLowerView('processes')}
              >
                {t('进程列表')}
              </button>
              <button
                type="button"
                className={`monitor-tab ${lowerView === 'mounts' ? 'is-active' : ''}`}
                onClick={() => setLowerView('mounts')}
              >
                {t('磁盘挂载')}
              </button>
              {lowerView === 'processes' && (
                <input
                  className="monitor-search"
                  value={processQuery}
                  onChange={(e) => setProcessQuery(e.target.value)}
                  placeholder={t('筛选命令、参数、用户或 PID…')}
                />
              )}
            </div>

            {lowerView === 'processes' ? (
              <div className="monitor-table-wrap">
                <table className="monitor-table">
                  <thead>
                    <tr>
                      <th
                        className={`sortable ${sortKey === 'pid' ? 'is-sorted' : ''}`}
                        onClick={() => toggleSort('pid')}
                      >
                        {t('PID')}
                        {sortMark('pid')}
                      </th>
                      <th>{t('用户')}</th>
                      <th
                        className={`sortable ${sortKey === 'cpu' ? 'is-sorted' : ''}`}
                        onClick={() => toggleSort('cpu')}
                      >
                        {t('CPU%')}
                        {sortMark('cpu')}
                      </th>
                      <th
                        className={`sortable ${sortKey === 'mem' ? 'is-sorted' : ''}`}
                        onClick={() => toggleSort('mem')}
                      >
                        {t('MEM%')}
                        {sortMark('mem')}
                      </th>
                      <th>{t('命令')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredProcesses.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="monitor-td-empty">
                          {t('暂无进程数据')}
                        </td>
                      </tr>
                    ) : (
                      filteredProcesses.map((p) => (
                        <tr key={p.pid}>
                          <td className="mono">{p.pid}</td>
                          <td>{p.user}</td>
                          <td className="mono">
                            {p.cpuPercent !== null ? `${p.cpuPercent.toFixed(1)}%` : '--'}
                          </td>
                          <td className="mono">
                            {p.memPercent !== null ? `${p.memPercent.toFixed(1)}%` : '--'}
                          </td>
                          <td className="monitor-cmd" title={p.args || p.command}>
                            {p.args || p.command}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="monitor-table-wrap">
                <table className="monitor-table">
                  <thead>
                    <tr>
                      <th>{t('挂载点')}</th>
                      <th>{t('文件系统')}</th>
                      <th>{t('已用 / 总量')}</th>
                      <th>{t('可用')}</th>
                      <th>{t('使用率')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(latest?.mounts ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={5} className="monitor-td-empty">
                          {t('暂无磁盘挂载数据')}
                        </td>
                      </tr>
                    ) : (
                      (latest?.mounts ?? []).map((m) => (
                        <tr key={m.mountPoint}>
                          <td className="mono">{m.mountPoint}</td>
                          <td className="mono">{m.filesystem}</td>
                          <td className="mono">
                            {formatBytes(m.usedBytes)} / {formatBytes(m.totalBytes)}
                          </td>
                          <td className="mono">{formatBytes(m.availableBytes)}</td>
                          <td>
                            <div className="monitor-usage">
                              <div className="monitor-usage-bar">
                                <div
                                  className={`monitor-usage-fill ${
                                    m.usedPercent >= 85 ? 'is-warn' : ''
                                  }`}
                                  style={{ width: `${clamp(m.usedPercent, 0, 100)}%` }}
                                />
                              </div>
                              <span className="mono">{m.usedPercent.toFixed(1)}%</span>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

import type { MonitorProcess, MonitorSnapshot } from '@shared/types'

/** Pure formatting helpers for the get_monitor_snapshot tool output. */

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'N/A'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)}${units[idx]}`
}

function formatRate(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec)) {
    return 'N/A'
  }
  return `${formatBytes(bytesPerSec)}/s`
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'N/A'
  return `${value.toFixed(1)}%`
}

function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'N/A'
  return value.toFixed(digits)
}

function sortProcesses(processes: MonitorProcess[]): MonitorProcess[] {
  return processes
    .slice()
    .sort((a, b) => {
      const ac = a.cpuPercent ?? -1
      const bc = b.cpuPercent ?? -1
      if (bc !== ac) return bc - ac
      return (b.memPercent ?? -1) - (a.memPercent ?? -1)
    })
    .slice(0, 10)
}

/**
 * Renders a MonitorSnapshot into a compact, structured, human-readable summary:
 * OS name, sampling status, CPU%, load, memory/swap, disk/network rates,
 * mount usage and the top 10 processes by CPU.
 */
export function formatMonitorSnapshot(snapshot: MonitorSnapshot): string {
  const latest = snapshot.latest
  const osName = latest?.osName ?? snapshot.osName ?? 'unknown'
  const lines: string[] = []
  lines.push(`系统: ${osName}`)
  lines.push(
    `采样状态: ${snapshot.status}${snapshot.deltaReady ? '（速率基线已就绪）' : '（等待速率基线）'}`
  )
  if (snapshot.error) lines.push(`采集错误: ${snapshot.error}`)
  if (!latest) {
    lines.push('暂无采样数据（可传入 refresh=true 触发一次采样）')
    return lines.join('\n')
  }
  lines.push(
    `CPU: ${formatPercent(latest.cpuPercent)}（${latest.cpuCores ?? 'N/A'} 核）`
  )
  const load = latest.loadAvg
  lines.push(
    load
      ? `负载(1/5/15): ${formatNumber(load[0])} / ${formatNumber(load[1])} / ${formatNumber(load[2])}`
      : '负载(1/5/15): N/A'
  )
  lines.push(
    `内存: ${formatBytes(latest.memUsedBytes)} / ${formatBytes(latest.memTotalBytes)}（${formatPercent(latest.memPercent)}）`
  )
  lines.push(
    `Swap: ${formatBytes(latest.swapUsedBytes)} / ${formatBytes(latest.swapTotalBytes)}（${formatPercent(latest.swapPercent)}）`
  )
  lines.push(
    `磁盘 I/O: 读 ${formatRate(latest.diskReadBps)} · 写 ${formatRate(latest.diskWriteBps)}`
  )
  lines.push(
    `网络吞吐: 接收 ${formatRate(latest.netRxBps)} · 发送 ${formatRate(latest.netTxBps)}`
  )
  if (latest.mounts.length > 0) {
    lines.push('磁盘挂载:')
    for (const mount of latest.mounts.slice(0, 12)) {
      lines.push(
        `- ${mount.mountPoint} (${mount.filesystem}) 使用率 ${formatPercent(mount.usedPercent)} ` +
          `${formatBytes(mount.usedBytes)} / ${formatBytes(mount.totalBytes)}，可用 ${formatBytes(mount.availableBytes)}`
      )
    }
  } else {
    lines.push('磁盘挂载: N/A')
  }
  const top = sortProcesses(latest.processes)
  if (top.length > 0) {
    lines.push('Top 10 进程:')
    for (const proc of top) {
      lines.push(
        `- PID ${proc.pid} 用户 ${proc.user} CPU ${formatPercent(proc.cpuPercent)} ` +
          `MEM ${formatPercent(proc.memPercent)} ${proc.command}`
      )
    }
  } else {
    lines.push('Top 10 进程: N/A')
  }
  return lines.join('\n')
}

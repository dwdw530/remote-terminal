import type {
  MonitorDiskMount,
  MonitorNetInterface,
  MonitorProcess,
  MonitorSample
} from '../../shared/types'
import { MONITOR_BUSYBOX_PS_MARKER } from './probe.ts'

export interface CpuTimes {
  total: number
  idle: number
}

export interface NetInterfaceCounters {
  name: string
  rxBytes: number
  txBytes: number
}

export interface ParsedProbe {
  osName: string
  cpu: CpuTimes | null
  cpuCores: number | null
  loadAvg: [number, number, number] | null
  uptimeSeconds: number | null
  memTotalBytes: number | null
  memUsedBytes: number | null
  memAvailableBytes: number | null
  memPercent: number | null
  swapTotalBytes: number | null
  swapUsedBytes: number | null
  swapPercent: number | null
  diskReadSectors: number | null
  diskWriteSectors: number | null
  netRxBytes: number | null
  netTxBytes: number | null
  netInterfaces: NetInterfaceCounters[]
  mounts: MonitorDiskMount[]
  processes: MonitorProcess[]
}

export interface MonitorRateBaseline {
  sampledAt: number
  cpu: CpuTimes | null
  diskReadSectors: number | null
  diskWriteSectors: number | null
  netRxBytes: number | null
  netTxBytes: number | null
  netInterfaces: Record<string, { rxBytes: number; txBytes: number }>
}

const SECTION_MARKER_RE = /^===RM_([A-Z]+)===$/

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function splitSections(stdout: string): Record<string, string[]> {
  const sections: Record<string, string[]> = {}
  let current: string | null = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    const match = SECTION_MARKER_RE.exec(line)
    if (match) {
      current = match[1]
      sections[current] = []
      continue
    }
    if (current) sections[current].push(line)
  }
  return sections
}

function parseUname(lines: string[] | undefined): string {
  if (!lines) return 'unknown'
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return 'unknown'
}

function parseCpu(lines: string[] | undefined): { cpu: CpuTimes | null; cores: number | null } {
  if (!lines) return { cpu: null, cores: null }
  let cpu: CpuTimes | null = null
  let cores = 0
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length === 0) continue
    if (/^cpu\d+$/.test(tokens[0])) {
      cores += 1
      continue
    }
    if (tokens[0] === 'cpu' && cpu === null) {
      const values = tokens.slice(1).map((v) => Number(v))
      if (values.length < 4 || values.some((v) => !Number.isFinite(v))) continue
      const user = values[0] ?? 0
      const nice = values[1] ?? 0
      const system = values[2] ?? 0
      const idleRaw = values[3] ?? 0
      const iowait = values[4] ?? 0
      const irq = values[5] ?? 0
      const softirq = values[6] ?? 0
      const steal = values[7] ?? 0
      cpu = {
        idle: idleRaw + iowait,
        total: user + nice + system + idleRaw + iowait + irq + softirq + steal
      }
    }
  }
  return { cpu, cores: cores > 0 ? cores : null }
}

function parseLoadAvg(lines: string[] | undefined): [number, number, number] | null {
  if (!lines) return null
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < 3) continue
    const nums = tokens.slice(0, 3).map((v) => Number(v))
    if (nums.some((n) => !Number.isFinite(n))) continue
    return [nums[0], nums[1], nums[2]]
  }
  return null
}

function parseUptime(lines: string[] | undefined): number | null {
  if (!lines) return null
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length === 0) continue
    const value = Number(tokens[0])
    if (Number.isFinite(value) && value >= 0) return value
  }
  return null
}

interface MemInfo {
  memTotalBytes: number | null
  memUsedBytes: number | null
  memAvailableBytes: number | null
  memPercent: number | null
  swapTotalBytes: number | null
  swapUsedBytes: number | null
  swapPercent: number | null
}

function parseMem(lines: string[] | undefined): MemInfo {
  const empty: MemInfo = {
    memTotalBytes: null,
    memUsedBytes: null,
    memAvailableBytes: null,
    memPercent: null,
    swapTotalBytes: null,
    swapUsedBytes: null,
    swapPercent: null
  }
  if (!lines) return empty

  const values = new Map<string, number>()
  for (const line of lines) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const rest = line.slice(idx + 1).trim().split(/\s+/)
    const raw = Number(rest[0])
    if (!Number.isFinite(raw) || raw < 0) continue
    values.set(key, raw * 1024)
  }

  const total = values.get('MemTotal')
  if (total === undefined || total <= 0) return empty

  let available: number | null = null
  if (values.has('MemAvailable')) {
    available = values.get('MemAvailable') ?? null
  } else {
    const fallbackKeys = ['MemFree', 'Buffers', 'Cached', 'SReclaimable']
    const present = fallbackKeys.filter((k) => values.has(k))
    if (present.length > 0) {
      available = present.reduce((sum, key) => sum + (values.get(key) ?? 0), 0)
    }
  }
  if (available === null) {
    return {
      ...empty,
      memTotalBytes: total
    }
  }
  available = clamp(available, 0, total)
  const used = Math.max(0, total - available)
  const percent = round1((used / total) * 100)

  let swapTotalBytes: number | null = null
  let swapUsedBytes: number | null = null
  let swapPercent: number | null = null
  if (values.has('SwapTotal')) {
    swapTotalBytes = Math.max(0, values.get('SwapTotal') ?? 0)
    const swapFree = Math.max(0, values.get('SwapFree') ?? 0)
    swapUsedBytes = Math.max(0, swapTotalBytes - swapFree)
    swapPercent = swapTotalBytes > 0 ? round1((swapUsedBytes / swapTotalBytes) * 100) : null
  }

  return {
    memTotalBytes: total,
    memUsedBytes: used,
    memAvailableBytes: available,
    memPercent: percent,
    swapTotalBytes,
    swapUsedBytes,
    swapPercent
  }
}

const DISK_IGNORE_RE = /^(loop|ram|zram|sr|fd)/
const DISK_PARTITION_RES = [
  /^(sd|vd|xvd|hd)[a-z]+\d+$/,
  /^nvme\d+n\d+p\d+$/,
  /^mmcblk\d+p\d+$/
]
const DISK_WHOLE_RES = [
  /^(sd|vd|xvd|hd)[a-z]+$/,
  /^nvme\d+n\d+$/,
  /^mmcblk\d+$/,
  /^md\d+$/
]
const DISK_DM_RE = /^dm-\d+$/

function parseDiskSectors(
  lines: string[] | undefined
): { readSectors: number | null; writeSectors: number | null } {
  if (!lines) return { readSectors: null, writeSectors: null }
  let primaryRead = 0
  let primaryWrite = 0
  let primaryCount = 0
  let dmRead = 0
  let dmWrite = 0
  let dmCount = 0

  for (const line of lines) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < 10) continue
    const name = tokens[2]
    if (!name || DISK_IGNORE_RE.test(name)) continue
    if (DISK_PARTITION_RES.some((re) => re.test(name))) continue
    const readSectors = Number(tokens[5])
    const writeSectors = Number(tokens[9])
    if (!Number.isFinite(readSectors) || !Number.isFinite(writeSectors)) continue
    if (DISK_WHOLE_RES.some((re) => re.test(name))) {
      primaryRead += readSectors
      primaryWrite += writeSectors
      primaryCount += 1
    } else if (DISK_DM_RE.test(name)) {
      dmRead += readSectors
      dmWrite += writeSectors
      dmCount += 1
    }
  }

  if (primaryCount > 0) return { readSectors: primaryRead, writeSectors: primaryWrite }
  if (dmCount > 0) return { readSectors: dmRead, writeSectors: dmWrite }
  return { readSectors: null, writeSectors: null }
}

function parseNetDev(lines: string[] | undefined): {
  rxBytes: number | null
  txBytes: number | null
  interfaces: NetInterfaceCounters[]
} {
  if (!lines) return { rxBytes: null, txBytes: null, interfaces: [] }
  const interfaces: NetInterfaceCounters[] = []
  let rxTotal = 0
  let txTotal = 0
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    if (!name || name === 'lo') continue
    const tokens = line.slice(colon + 1).trim().split(/\s+/)
    if (tokens.length < 9) continue
    const rxBytes = Number(tokens[0])
    const txBytes = Number(tokens[8])
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue
    interfaces.push({ name, rxBytes, txBytes })
    rxTotal += rxBytes
    txTotal += txBytes
  }
  return { rxBytes: rxTotal, txBytes: txTotal, interfaces }
}

const PSEUDO_FS_RE =
  /^(tmpfs|devtmpfs|squashfs|overlay|proc|sysfs|cgroup\d*|devpts|mqueue|hugetlbfs|debugfs|tracefs|securityfs|pstore|bpf|autofs|fusectl|nsfs)$/
const PSEUDO_MOUNT_RE = /^\/(proc|sys|dev|run)(\/|$)/

function parseDf(lines: string[] | undefined): MonitorDiskMount[] {
  if (!lines) return []
  const mounts: MonitorDiskMount[] = []
  const seenMounts = new Set<string>()
  let pendingFs: string | null = null

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (pendingFs === null && /^Filesystem\s+/.test(line)) continue
    let tokens = line.split(/\s+/)
    if (tokens.length === 1) {
      pendingFs = tokens[0]
      continue
    }
    if (pendingFs !== null) {
      tokens = [pendingFs, ...tokens]
      pendingFs = null
    }
    if (tokens.length < 6) continue
    const [filesystem, blocksRaw, usedRaw, availRaw, , ...mountTokens] = tokens
    if (filesystem === 'Filesystem') continue
    if (PSEUDO_FS_RE.test(filesystem)) continue
    const mountPoint = mountTokens.join(' ')
    if (!mountPoint || PSEUDO_MOUNT_RE.test(mountPoint)) continue
    if (seenMounts.has(mountPoint)) continue
    const blocks = Number(blocksRaw)
    const used = Number(usedRaw)
    const avail = Number(availRaw)
    if (![blocks, used, avail].every((n) => Number.isFinite(n) && n >= 0)) continue
    seenMounts.add(mountPoint)
    const totalBytes = blocks * 1024
    const usedBytes = used * 1024
    const availableBytes = avail * 1024
    mounts.push({
      filesystem,
      mountPoint,
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent: totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0
    })
  }
  return mounts
}

function parseFloatLoose(value: string): number {
  return Number(value.replace(',', '.'))
}

function parsePs(lines: string[] | undefined): MonitorProcess[] {
  if (!lines) return []
  const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0)
  if (nonEmpty.length === 0) return []
  const busyboxIndex = nonEmpty.findIndex((l) => l === MONITOR_BUSYBOX_PS_MARKER)
  const processes: MonitorProcess[] = []

  if (busyboxIndex !== -1) {
    for (const line of nonEmpty.slice(busyboxIndex + 1)) {
      const tokens = line.split(/\s+/)
      if (tokens.length < 4 || !/^\d+$/.test(tokens[0])) continue
      const pid = Number(tokens[0])
      const ppid = Number(tokens[1])
      if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
      const user = tokens[2]
      const command = tokens[3]
      const args = tokens.slice(4).join(' ') || command
      processes.push({
        pid,
        ppid,
        user,
        cpuPercent: null,
        memPercent: null,
        command,
        args
      })
    }
  } else {
    const re =
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([0-9.,]+)\s+([0-9.,]+)\s+(\S+)(?:\s+(.*))?$/
    for (const line of nonEmpty) {
      const match = re.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      const cpuPercent = parseFloatLoose(match[4])
      const memPercent = parseFloatLoose(match[5])
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(cpuPercent) || !Number.isFinite(memPercent)) {
        continue
      }
      processes.push({
        pid,
        ppid,
        user: match[3],
        cpuPercent,
        memPercent,
        command: match[6],
        args: (match[7] ?? '').trim() || match[6]
      })
    }
  }

  return sortProcesses(processes).slice(0, 30)
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return b - a
}

export function sortProcesses(processes: MonitorProcess[]): MonitorProcess[] {
  return processes.slice().sort((a, b) => {
    return (
      compareNullableDesc(a.cpuPercent, b.cpuPercent) ||
      compareNullableDesc(a.memPercent, b.memPercent) ||
      a.pid - b.pid
    )
  })
}

export function parseProbeOutput(stdout: string): ParsedProbe {
  const sections = splitSections(stdout)
  const osName = parseUname(sections.UNAME)
  const { cpu, cores } = parseCpu(sections.STAT)
  const loadAvg = parseLoadAvg(sections.LOAD)
  const uptimeSeconds = parseUptime(sections.UPTIME)
  const mem = parseMem(sections.MEM)
  const disk = parseDiskSectors(sections.DISK)
  const net = parseNetDev(sections.NET)
  const mounts = parseDf(sections.DF)
  const processes = parsePs(sections.PS)

  return {
    osName,
    cpu,
    cpuCores: cores,
    loadAvg,
    uptimeSeconds,
    memTotalBytes: mem.memTotalBytes,
    memUsedBytes: mem.memUsedBytes,
    memAvailableBytes: mem.memAvailableBytes,
    memPercent: mem.memPercent,
    swapTotalBytes: mem.swapTotalBytes,
    swapUsedBytes: mem.swapUsedBytes,
    swapPercent: mem.swapPercent,
    diskReadSectors: disk.readSectors,
    diskWriteSectors: disk.writeSectors,
    netRxBytes: net.rxBytes,
    netTxBytes: net.txBytes,
    netInterfaces: net.interfaces,
    mounts,
    processes
  }
}

export function createRateBaseline(parsed: ParsedProbe, sampledAt: number): MonitorRateBaseline {
  const netInterfaces: Record<string, { rxBytes: number; txBytes: number }> = {}
  for (const iface of parsed.netInterfaces) {
    netInterfaces[iface.name] = { rxBytes: iface.rxBytes, txBytes: iface.txBytes }
  }
  return {
    sampledAt,
    cpu: parsed.cpu,
    diskReadSectors: parsed.diskReadSectors,
    diskWriteSectors: parsed.diskWriteSectors,
    netRxBytes: parsed.netRxBytes,
    netTxBytes: parsed.netTxBytes,
    netInterfaces
  }
}

function computeBps(
  curr: number | null,
  prev: number | null,
  elapsedSec: number,
  scale = 1
): number | null {
  if (curr === null || prev === null) return null
  if (!(elapsedSec > 0)) return null
  if (curr < prev) return null
  return round1(((curr - prev) * scale) / elapsedSec)
}

export function buildMonitorSample(
  parsed: ParsedProbe,
  prev: MonitorRateBaseline | null,
  sampledAt: number
): MonitorSample {
  const elapsedSec = prev ? (sampledAt - prev.sampledAt) / 1000 : 0
  const timingValid = prev !== null && elapsedSec > 0

  let cpuPercent: number | null = null
  if (timingValid && prev && parsed.cpu && prev.cpu) {
    const deltaTotal = parsed.cpu.total - prev.cpu.total
    const deltaIdle = parsed.cpu.idle - prev.cpu.idle
    if (deltaTotal > 0 && deltaIdle >= 0) {
      cpuPercent = round1(clamp((1 - deltaIdle / deltaTotal) * 100, 0, 100))
    }
  }

  const diskReadBps = timingValid && prev
    ? computeBps(parsed.diskReadSectors, prev.diskReadSectors, elapsedSec, 512)
    : null
  const diskWriteBps = timingValid && prev
    ? computeBps(parsed.diskWriteSectors, prev.diskWriteSectors, elapsedSec, 512)
    : null
  const netRxBps = timingValid && prev
    ? computeBps(parsed.netRxBytes, prev.netRxBytes, elapsedSec)
    : null
  const netTxBps = timingValid && prev
    ? computeBps(parsed.netTxBytes, prev.netTxBytes, elapsedSec)
    : null

  const interfaces: MonitorNetInterface[] = parsed.netInterfaces.map((iface) => {
    const prevIface = prev?.netInterfaces[iface.name]
    let rxBps: number | null = null
    let txBps: number | null = null
    if (timingValid && prevIface) {
      rxBps = computeBps(iface.rxBytes, prevIface.rxBytes, elapsedSec)
      txBps = computeBps(iface.txBytes, prevIface.txBytes, elapsedSec)
    }
    return { name: iface.name, rxBps, txBps }
  })

  return {
    sampledAt,
    osName: parsed.osName,
    cpuPercent,
    cpuCores: parsed.cpuCores,
    loadAvg: parsed.loadAvg,
    uptimeSeconds: parsed.uptimeSeconds,
    memTotalBytes: parsed.memTotalBytes,
    memUsedBytes: parsed.memUsedBytes,
    memAvailableBytes: parsed.memAvailableBytes,
    memPercent: parsed.memPercent,
    swapTotalBytes: parsed.swapTotalBytes,
    swapUsedBytes: parsed.swapUsedBytes,
    swapPercent: parsed.swapPercent,
    diskReadBps,
    diskWriteBps,
    netRxBps,
    netTxBps,
    interfaces,
    mounts: parsed.mounts,
    processes: parsed.processes
  }
}

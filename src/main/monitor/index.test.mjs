import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMonitorSample, createRateBaseline, parseProbeOutput } from './parser.ts'
import { MonitorManager } from './manager.ts'
import { MONITOR_PROBE_COMMAND } from './probe.ts'

const ok = (stdout, overrides = {}) => ({
  exitCode: 0,
  signal: null,
  stdout,
  stderr: '',
  truncated: false,
  timedOut: false,
  cancelled: false,
  ...overrides
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

class FakePool {
  constructor() {
    this.connections = new Map()
    this.listeners = new Map()
    this.execCalls = []
    this.cancelled = []
    this.disconnectCalls = 0
    this.execImpl = null
  }

  setConnection(sessionId, connId) {
    if (connId === null) this.connections.delete(sessionId)
    else this.connections.set(sessionId, connId)
  }

  connectionId(sessionId) {
    return this.connections.get(sessionId) ?? null
  }

  execIfConnected(input) {
    this.execCalls.push(input)
    if (this.execImpl) return this.execImpl(input)
    return Promise.resolve({
      connectionId: this.connections.get(input.sessionId) ?? null,
      result: ok(linuxOutput())
    })
  }

  cancelExec(execId) {
    this.cancelled.push(execId)
    return true
  }

  disconnect() {
    this.disconnectCalls += 1
  }

  on(event, listener) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  off(event, listener) {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(
      event,
      list.filter((l) => l !== listener)
    )
    return this
  }

  emitState(sessionId, state) {
    for (const listener of this.listeners.get('state') ?? []) listener(sessionId, state)
  }
}

class FakeScheduler {
  constructor() {
    this.tasks = new Map()
    this.nextId = 1
    this.delays = []
  }

  setTimeout(callback, ms) {
    const id = this.nextId++
    this.tasks.set(id, callback)
    this.delays.push(ms)
    return id
  }

  clearTimeout(handle) {
    this.tasks.delete(handle)
  }

  get pending() {
    return this.tasks.size
  }

  runNext() {
    const first = this.tasks.entries().next()
    if (first.done) return false
    const [id, callback] = first.value
    this.tasks.delete(id)
    callback()
    return true
  }
}

const DEFAULT_CPU = {
  user: 100,
  nice: 0,
  system: 50,
  idle: 850,
  iowait: 0,
  irq: 0,
  softirq: 0,
  steal: 0
}

const DEFAULT_DISK = {
  sdaRead: 1000,
  sdaWrite: 2000,
  vdaRead: 500,
  vdaWrite: 600,
  nvmeRead: 200,
  nvmeWrite: 300
}

const DEFAULT_NET = {
  eth0Rx: 1000,
  eth0Tx: 2000,
  wlan0Rx: 500,
  wlan0Tx: 700
}

function linuxOutput(options = {}) {
  const cpu = options.cpu ?? DEFAULT_CPU
  const cores = options.cores ?? 2
  const disk = options.disk ?? DEFAULT_DISK
  const net = options.net ?? DEFAULT_NET
  const load = options.load ?? '0.42 0.35 0.28 1/234 5678'
  const uptime = options.uptime ?? '12345.67 20000.00'
  const statLines = [
    `cpu  ${cpu.user} ${cpu.nice} ${cpu.system} ${cpu.idle} ${cpu.iowait} ${cpu.irq} ${cpu.softirq} ${cpu.steal}`,
    ...Array.from({ length: cores }, (_, i) => `cpu${i} 10 0 5 85 0 0 0 0`)
  ]
  const diskLines = [
    `8 0 sda 100 0 ${disk.sdaRead} 100 20 0 ${disk.sdaWrite} 100 0 100 0 0 0 0 0 0`,
    '8 1 sda1 100 0 999999 100 20 0 999999 100 0 100 0 0 0 0 0 0',
    '7 0 loop0 100 0 888888 100 20 0 888888 100 0 100 0 0 0 0 0 0',
    `252 0 vda 10 0 ${disk.vdaRead} 5 10 0 ${disk.vdaWrite} 5 0 5 0 0 0 0 0 0`,
    `259 0 nvme0n1 1 0 ${disk.nvmeRead} 2 1 0 ${disk.nvmeWrite} 2 0 1 0 0 0 0 0 0`,
    '259 1 nvme0n1p1 1 0 777777 2 1 0 777777 2 0 1 0 0 0 0 0 0',
    '253 0 dm-0 0 0 666666 0 0 0 666666 0 0 0 0 0 0 0 0 0'
  ]
  const netLines = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 999999 0 0 0 0 0 0 0 999999 0 0 0 0 0 0 0',
    `  eth0: ${net.eth0Rx} 0 0 0 0 0 0 0 ${net.eth0Tx} 0 0 0 0 0 0 0`,
    ` wlan0: ${net.wlan0Rx} 0 0 0 0 0 0 0 ${net.wlan0Tx} 0 0 0 0 0 0 0`
  ]
  const dfLines = [
    'Filesystem 1024-blocks      Used Available Capacity Mounted on',
    '/dev/sda1    1000000    400000    600000      40% /',
    'tmpfs         100000      1000     99000       2% /run',
    'devtmpfs       50000         0     50000       0% /dev',
    'proc               0         0         0        - /proc',
    '/dev/mapper/very-long-volume-name',
    '             2000000   1000000   1000000      50% /data',
    'overlay       100000     20000     80000      20% /var/lib/docker'
  ]
  const psLines = [
    '  101     1 root      12.5  3.2 nginx    nginx: master process /usr/sbin/nginx',
    '  102     1 www        5.0  1.0 nginx    nginx: worker process',
    '  103   101 root       0.0  0.0 bash     -bash',
    '  104     1 root       0.0  0.0 sshd     /usr/sbin/sshd -D'
  ]
  return (
    [
      '===RM_UNAME===',
      'Linux',
      '===RM_STAT===',
      ...statLines,
      '===RM_LOAD===',
      load,
      '===RM_UPTIME===',
      uptime,
      '===RM_MEM===',
      'MemTotal:        8000000 kB',
      'MemFree:         2000000 kB',
      'MemAvailable:    5000000 kB',
      'Buffers:          100000 kB',
      'Cached:          1000000 kB',
      'SwapTotal:       2000000 kB',
      'SwapFree:        1500000 kB',
      '===RM_DISK===',
      ...diskLines,
      '===RM_NET===',
      ...netLines,
      '===RM_DF===',
      ...dfLines,
      '===RM_PS===',
      ...psLines
    ].join('\n') + '\n'
  )
}

function incrementedOutput() {
  return linuxOutput({
    cpu: {
      user: 200,
      nice: 0,
      system: 50,
      idle: 950,
      iowait: 0,
      irq: 0,
      softirq: 0,
      steal: 0
    },
    disk: {
      sdaRead: 2000,
      sdaWrite: 4000,
      vdaRead: 500,
      vdaWrite: 600,
      nvmeRead: 200,
      nvmeWrite: 300
    },
    net: { eth0Rx: 2000, eth0Tx: 4000, wlan0Rx: 500, wlan0Tx: 1700 }
  })
}

/* ------------------------------------------------------------------ */
/* 1. Parser                                                           */
/* ------------------------------------------------------------------ */

test('parses complete Linux probe output', () => {
  const parsed = parseProbeOutput(linuxOutput())
  assert.equal(parsed.osName, 'Linux')
  assert.equal(parsed.cpuCores, 2)
  assert.equal(parsed.cpu.total, 1000)
  assert.equal(parsed.cpu.idle, 850)
  assert.deepEqual(parsed.loadAvg, [0.42, 0.35, 0.28])
  assert.equal(parsed.uptimeSeconds, 12345.67)

  assert.equal(parsed.memTotalBytes, 8000000 * 1024)
  assert.equal(parsed.memAvailableBytes, 5000000 * 1024)
  assert.equal(parsed.memUsedBytes, 3000000 * 1024)
  assert.equal(parsed.memPercent, 37.5)
  assert.equal(parsed.swapTotalBytes, 2000000 * 1024)
  assert.equal(parsed.swapUsedBytes, 500000 * 1024)
  assert.equal(parsed.swapPercent, 25)

  // sda1 / loop0 / dm-0 / nvme0n1p1 ignored; whole disks summed.
  assert.equal(parsed.diskReadSectors, 1000 + 500 + 200)
  assert.equal(parsed.diskWriteSectors, 2000 + 600 + 300)

  assert.equal(parsed.netRxBytes, 1500)
  assert.equal(parsed.netTxBytes, 2700)
  assert.deepEqual(
    parsed.netInterfaces.map((i) => i.name),
    ['eth0', 'wlan0']
  )

  assert.equal(parsed.mounts.length, 2)
  const root = parsed.mounts.find((m) => m.mountPoint === '/')
  assert.ok(root)
  assert.equal(root.filesystem, '/dev/sda1')
  assert.equal(root.totalBytes, 1000000 * 1024)
  assert.equal(root.usedBytes, 400000 * 1024)
  assert.equal(root.usedPercent, 40)
  const data = parsed.mounts.find((m) => m.mountPoint === '/data')
  assert.ok(data)
  assert.equal(data.filesystem, '/dev/mapper/very-long-volume-name')
  assert.equal(data.totalBytes, 2000000 * 1024)
  assert.equal(data.usedPercent, 50)
  assert.ok(parsed.mounts.every((m) => !/^\/(proc|sys|dev|run)(\/|$)/.test(m.mountPoint)))
  assert.ok(parsed.mounts.every((m) => !['tmpfs', 'devtmpfs', 'overlay'].includes(m.filesystem)))

  assert.deepEqual(
    parsed.processes.map((p) => p.pid),
    [101, 102, 103, 104]
  )
  assert.equal(parsed.processes[0].cpuPercent, 12.5)
  assert.equal(parsed.processes[0].memPercent, 3.2)
  assert.equal(parsed.processes[0].user, 'root')
  assert.match(parsed.processes[0].args, /nginx: master/)
})

test('memory fallback for old kernels without MemAvailable', () => {
  const output = [
    '===RM_UNAME===',
    'Linux',
    '===RM_MEM===',
    'MemTotal:       1000 kB',
    'MemFree:         200 kB',
    'Buffers:          50 kB',
    'Cached:          300 kB',
    'SReclaimable:     50 kB',
    'SwapTotal:         0 kB',
    'SwapFree:          0 kB'
  ].join('\n')
  const parsed = parseProbeOutput(output)
  assert.equal(parsed.memTotalBytes, 1000 * 1024)
  assert.equal(parsed.memAvailableBytes, 600 * 1024)
  assert.equal(parsed.memUsedBytes, 400 * 1024)
  assert.equal(parsed.memPercent, 40)
  assert.equal(parsed.swapTotalBytes, 0)
  assert.equal(parsed.swapUsedBytes, 0)
  assert.equal(parsed.swapPercent, null)
})

test('diskstats falls back to device-mapper when no whole disks exist', () => {
  const output = [
    '===RM_UNAME===',
    'Linux',
    '===RM_DISK===',
    '253 0 dm-0 0 0 300 0 0 0 500 0 0 0 0 0 0 0 0 0',
    '253 1 dm-1 0 0 200 0 0 0 100 0 0 0 0 0 0 0 0 0',
    '7 0 loop0 0 0 999 0 0 0 999 0 0 0 0 0 0 0 0 0'
  ].join('\n')
  const parsed = parseProbeOutput(output)
  assert.equal(parsed.diskReadSectors, 500)
  assert.equal(parsed.diskWriteSectors, 600)
})

test('parses BusyBox ps fallback with null rates, sorting and truncation', () => {
  const lines = ['===RM_UNAME===', 'Linux', '===RM_PS===', '__BUSYBOX_PS__']
  for (let pid = 1; pid <= 35; pid += 1) {
    lines.push(`${pid} 0 root proc${pid} /usr/bin/proc${pid} --flag`)
  }
  const parsed = parseProbeOutput(lines.join('\n'))
  assert.equal(parsed.processes.length, 30)
  assert.equal(parsed.processes[0].pid, 1)
  assert.equal(parsed.processes[1].pid, 2)
  assert.equal(parsed.processes[0].cpuPercent, null)
  assert.equal(parsed.processes[0].memPercent, null)
  assert.equal(parsed.processes[0].command, 'proc1')
  assert.equal(parsed.processes[0].args, '/usr/bin/proc1 --flag')
})

test('parses GNU ps sorting and truncates to 30 processes', () => {
  const lines = ['===RM_UNAME===', 'Linux', '===RM_PS===']
  for (let pid = 1; pid <= 35; pid += 1) {
    lines.push(`  ${pid}     1 root      ${pid}  0.0 cmd${pid}    /bin/cmd${pid} --x`)
  }
  const parsed = parseProbeOutput(lines.join('\n'))
  assert.equal(parsed.processes.length, 30)
  assert.equal(parsed.processes[0].pid, 35)
  assert.equal(parsed.processes[29].pid, 6)
})

test('missing sections degrade only their own fields', () => {
  const parsed = parseProbeOutput('===RM_UNAME===\nLinux\n')
  assert.equal(parsed.osName, 'Linux')
  assert.equal(parsed.cpu, null)
  assert.equal(parsed.cpuCores, null)
  assert.equal(parsed.loadAvg, null)
  assert.equal(parsed.uptimeSeconds, null)
  assert.equal(parsed.memTotalBytes, null)
  assert.equal(parsed.memPercent, null)
  assert.equal(parsed.diskReadSectors, null)
  assert.equal(parsed.netRxBytes, null)
  assert.deepEqual(parsed.netInterfaces, [])
  assert.deepEqual(parsed.mounts, [])
  assert.deepEqual(parsed.processes, [])
})

/* ------------------------------------------------------------------ */
/* 2. First sample & abnormal deltas never fake zero                   */
/* ------------------------------------------------------------------ */

test('first sample has null rate fields; second derives positive rates', () => {
  const parsedA = parseProbeOutput(linuxOutput())
  const sampleA = buildMonitorSample(parsedA, null, 100_000)
  assert.equal(sampleA.cpuPercent, null)
  assert.equal(sampleA.diskReadBps, null)
  assert.equal(sampleA.diskWriteBps, null)
  assert.equal(sampleA.netRxBps, null)
  assert.equal(sampleA.netTxBps, null)
  assert.ok(sampleA.interfaces.every((i) => i.rxBps === null && i.txBps === null))
  assert.equal(sampleA.memPercent, 37.5)
  assert.equal(sampleA.mounts.length, 2)
  assert.equal(sampleA.processes.length, 4)

  const baseline = createRateBaseline(parsedA, 100_000)
  const parsedB = parseProbeOutput(incrementedOutput())
  const sampleB = buildMonitorSample(parsedB, baseline, 102_000)
  assert.equal(sampleB.cpuPercent, 50)
  assert.equal(sampleB.diskReadBps, (1000 * 512) / 2)
  assert.equal(sampleB.diskWriteBps, (2000 * 512) / 2)
  assert.equal(sampleB.netRxBps, 500)
  assert.equal(sampleB.netTxBps, 1500)
  const eth0 = sampleB.interfaces.find((i) => i.name === 'eth0')
  assert.ok(eth0)
  assert.equal(eth0.rxBps, 500)
  assert.equal(eth0.txBps, 1000)
})

test('counter regression and non-positive elapsed time return null, never negative or zero', () => {
  const parsedA = parseProbeOutput(linuxOutput())
  const baseline = createRateBaseline(parsedA, 100_000)

  const parsedLower = parseProbeOutput(
    linuxOutput({
      cpu: {
        user: 50,
        nice: 0,
        system: 50,
        idle: 850,
        iowait: 0,
        irq: 0,
        softirq: 0,
        steal: 0
      },
      disk: {
        sdaRead: 900,
        sdaWrite: 1900,
        vdaRead: 500,
        vdaWrite: 600,
        nvmeRead: 200,
        nvmeWrite: 300
      },
      net: { eth0Rx: 900, eth0Tx: 1900, wlan0Rx: 500, wlan0Tx: 700 }
    })
  )
  const regressed = buildMonitorSample(parsedLower, baseline, 102_000)
  assert.equal(regressed.cpuPercent, null)
  assert.equal(regressed.diskReadBps, null)
  assert.equal(regressed.diskWriteBps, null)
  assert.equal(regressed.netRxBps, null)
  assert.equal(regressed.netTxBps, null)
  assert.ok(regressed.interfaces.every((i) => i.rxBps === null || i.rxBps >= 0))
  assert.ok(regressed.interfaces.every((i) => i.txBps === null || i.txBps >= 0))

  const parsedB = parseProbeOutput(incrementedOutput())
  for (const timestamp of [100_000, 99_000]) {
    const invalid = buildMonitorSample(parsedB, baseline, timestamp)
    assert.equal(invalid.cpuPercent, null)
    assert.equal(invalid.diskReadBps, null)
    assert.equal(invalid.diskWriteBps, null)
    assert.equal(invalid.netRxBps, null)
    assert.equal(invalid.netTxBps, null)
  }

  const parsedIdleDrop = parseProbeOutput(
    linuxOutput({
      cpu: {
        user: 300,
        nice: 0,
        system: 50,
        idle: 800,
        iowait: 0,
        irq: 0,
        softirq: 0,
        steal: 0
      }
    })
  )
  const idleDrop = buildMonitorSample(parsedIdleDrop, baseline, 102_000)
  assert.equal(idleDrop.cpuPercent, null)
})

/* ------------------------------------------------------------------ */
/* 3. Non-Linux host degradation                                       */
/* ------------------------------------------------------------------ */

test('non-Linux host reports unsupported, stops polling and allows manual refresh', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  pool.setConnection('s1', 1)
  pool.execImpl = () =>
    Promise.resolve({
      connectionId: 1,
      result: ok('===RM_UNAME===\nDarwin\n')
    })
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND
  })

  manager.start('s1', 'sub-1')
  await flush()
  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'unsupported')
  assert.equal(snap.osName, 'Darwin')
  assert.equal(snap.latest, null)
  assert.equal(snap.history.length, 0)
  assert.equal(pool.execCalls.length, 1)
  assert.equal(scheduler.pending, 0)

  // Polling stays stopped even after all subscribers leave and a new one joins.
  manager.stop('s1', 'sub-1')
  manager.start('s1', 'sub-2')
  await flush()
  assert.equal(pool.execCalls.length, 1)
  assert.equal(scheduler.pending, 0)

  // Manual refresh re-detects the host.
  pool.execImpl = () =>
    Promise.resolve({ connectionId: 1, result: ok(linuxOutput()) })
  const refreshed = await manager.refresh('s1')
  assert.equal(refreshed.status, 'ready')
  assert.equal(refreshed.osName, 'Linux')
  assert.equal(refreshed.deltaReady, false)
  assert.equal(scheduler.pending, 1)
  manager.dispose()
})

/* ------------------------------------------------------------------ */
/* 4. Shared sampling, single-flight, stop never disconnects           */
/* ------------------------------------------------------------------ */

test('shared sampling uses one probe per cycle and stop never disconnects SSH', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  pool.setConnection('s1', 1)
  let clock = 100_000
  const first = deferred()
  const second = deferred()
  let call = 0
  pool.execImpl = () => {
    call += 1
    return call === 1 ? first.promise : second.promise
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  const initial = manager.start('s1', 'a')
  assert.equal(initial.status, 'sampling')
  assert.equal(pool.execCalls.length, 1)
  assert.equal(pool.execCalls[0].command, MONITOR_PROBE_COMMAND)
  assert.ok(pool.execCalls[0].timeoutMs > 0)
  assert.ok(pool.execCalls[0].maxOutputBytes > 0)

  // Second subscriber shares the in-flight probe.
  manager.start('s1', 'b')
  assert.equal(pool.execCalls.length, 1)
  assert.equal(scheduler.pending, 0)

  first.resolve({ connectionId: 1, result: ok(linuxOutput()) })
  await flush()
  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, false)
  assert.equal(pool.execCalls.length, 1)
  assert.equal(scheduler.pending, 1)
  assert.equal(scheduler.delays.at(-1), 2000)

  // Next tick starts exactly one in-flight probe and does not overlap.
  clock += 2000
  assert.equal(scheduler.runNext(), true)
  assert.equal(pool.execCalls.length, 2)
  assert.equal(scheduler.pending, 0)
  manager.start('s1', 'c')
  assert.equal(pool.execCalls.length, 2)
  assert.equal(scheduler.pending, 0)

  second.resolve({ connectionId: 1, result: ok(incrementedOutput()) })
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  assert.equal(scheduler.pending, 1)

  // Removing one subscriber keeps polling; removing the last stops it.
  assert.equal(manager.stop('s1', 'a'), true)
  assert.equal(scheduler.pending, 1)
  assert.equal(manager.stop('s1', 'b'), true)
  assert.equal(scheduler.pending, 1)
  assert.equal(manager.stop('s1', 'c'), true)
  assert.equal(scheduler.pending, 0)
  assert.equal(scheduler.runNext(), false)
  await flush()
  assert.equal(pool.execCalls.length, 2)
  assert.equal(pool.disconnectCalls, 0)
  assert.equal(pool.cancelled.length, 0)

  // Stopping the last subscriber while a probe is in flight cancels the exec.
  pool.setConnection('s2', 3)
  const pendingProbe = deferred()
  pool.execImpl = () => pendingProbe.promise
  manager.start('s2', 'x')
  assert.equal(pool.execCalls.length, 3)
  assert.equal(manager.stop('s2', 'x'), true)
  assert.equal(pool.cancelled.length, 1)
  assert.equal(pool.disconnectCalls, 0)
  pendingProbe.resolve({ connectionId: 3, result: ok(linuxOutput()) })
  await flush()
  assert.equal(manager.getSnapshot('s2').latest, null)
  assert.equal(pool.disconnectCalls, 0)
  manager.dispose()
})

/* ------------------------------------------------------------------ */
/* 5. Reconnect anti-cross-contamination                               */
/* ------------------------------------------------------------------ */

test('late probe from old connection is discarded after reconnect', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  let clock = 100_000
  pool.setConnection('s1', 1)
  const oldProbe = deferred()
  let call = 0
  pool.execImpl = () => {
    call += 1
    if (call === 1) return oldProbe.promise
    if (call === 2) {
      return Promise.resolve({ connectionId: 2, result: ok(linuxOutput()) })
    }
    return Promise.resolve({ connectionId: 2, result: ok(incrementedOutput()) })
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  manager.start('s1', 'sub')
  assert.equal(pool.execCalls.length, 1)

  // Reconnect: old connection 1 closes, new connection 2 opens.
  pool.setConnection('s1', 2)
  pool.emitState('s1', 'disconnected')
  pool.emitState('s1', 'connected')
  await flush()

  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, false)
  assert.equal(snap.history.length, 1)
  assert.equal(snap.latest.cpuPercent, null)
  assert.equal(snap.latest.osName, 'Linux')
  const freshLatest = snap.latest
  assert.ok(pool.cancelled.length >= 1)
  assert.equal(pool.execCalls.length, 2)

  // Old probe resolves late with very different counters; must be ignored.
  oldProbe.resolve({
    connectionId: 1,
    result: ok(
      linuxOutput({
        cpu: {
          user: 900000,
          nice: 0,
          system: 0,
          idle: 0,
          iowait: 0,
          irq: 0,
          softirq: 0,
          steal: 0
        }
      })
    )
  })
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.history.length, 1)
  assert.equal(snap.latest, freshLatest)
  assert.equal(snap.latest.cpuPercent, null)
  assert.equal(snap.deltaReady, false)

  // Next sample on connection 2 uses only the new baseline.
  clock += 2000
  assert.equal(scheduler.runNext(), true)
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  assert.equal(snap.history.length, 2)
  manager.dispose()
})

/* ------------------------------------------------------------------ */
/* 6. Stale on failure and recovery                                    */
/* ------------------------------------------------------------------ */

test('probe failure after data marks stale, keeps latest/history and recovers', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  pool.setConnection('s1', 1)
  let clock = 200_000
  let call = 0
  pool.execImpl = () => {
    call += 1
    if (call === 1) {
      return Promise.resolve({ connectionId: 1, result: ok(linuxOutput()) })
    }
    if (call === 2) {
      return Promise.resolve({
        connectionId: 1,
        result: ok('', { exitCode: null, timedOut: true })
      })
    }
    return Promise.resolve({ connectionId: 1, result: ok(incrementedOutput()) })
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  manager.start('s1', 'sub')
  await flush()
  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.history.length, 1)
  assert.equal(snap.deltaReady, false)
  const firstLatest = snap.latest

  clock += 2000
  assert.equal(scheduler.runNext(), true)
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'stale')
  assert.equal(snap.latest, firstLatest)
  assert.equal(snap.history.length, 1)
  assert.ok(snap.history.every((point) => point.cpuPercent !== 0))
  assert.equal(snap.error, '采集超时')
  assert.ok(snap.staleSince !== null && snap.staleSince > 0)
  assert.equal(scheduler.pending, 1)
  assert.equal(scheduler.delays.at(-1), 4000)

  clock += 4000
  assert.equal(scheduler.runNext(), true)
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.error, null)
  assert.equal(snap.staleSince, null)
  assert.equal(snap.history.length, 2)
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  manager.dispose()
})

test('initial probe failure reports error and retries at backoff interval', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  pool.setConnection('s1', 1)
  pool.execImpl = () =>
    Promise.resolve({ connectionId: 1, result: ok('', { timedOut: true }) })
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND
  })

  manager.start('s1', 'sub')
  await flush()
  const snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'error')
  assert.equal(snap.latest, null)
  assert.equal(snap.error, '采集超时')
  assert.equal(snap.history.length, 0)
  assert.equal(scheduler.pending, 1)
  assert.equal(scheduler.delays.at(-1), 4000)
  manager.dispose()
})

/* ------------------------------------------------------------------ */
/* 7. Bounded ring buffer                                              */
/* ------------------------------------------------------------------ */

test('history is bounded to 60 in-memory points', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  let clock = 1_000_000
  pool.setConnection('s1', 1)
  let call = 0
  pool.execImpl = () => {
    call += 1
    clock += 2500
    const stdout = call % 2 === 0 ? incrementedOutput() : linuxOutput()
    return Promise.resolve({ connectionId: 1, result: ok(stdout) })
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  manager.start('s1', 'sub')
  await flush()
  assert.equal(pool.execCalls.length, 1)
  assert.equal(manager.getSnapshot('s1').history.length, 1)

  for (let i = 2; i <= 65; i += 1) {
    assert.equal(scheduler.runNext(), true)
    await flush()
    assert.equal(pool.execCalls.length, i)
  }

  const snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.history.length, 60)
  assert.equal(snap.deltaReady, true)
  assert.ok(snap.latest)
  const timestamps = snap.history.map((p) => p.sampledAt)
  for (let i = 1; i < timestamps.length; i += 1) {
    assert.ok(timestamps[i] > timestamps[i - 1])
  }
  manager.dispose()
})

test('stopping then resuming resets baseline and inserts a null gap point', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  let clock = 300_000
  pool.setConnection('s1', 1)
  let call = 0
  pool.execImpl = () => {
    call += 1
    const stdout = call % 2 === 1 ? linuxOutput() : incrementedOutput()
    return Promise.resolve({ connectionId: 1, result: ok(stdout) })
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  manager.start('s1', 'sub-1')
  await flush()
  clock += 2000
  assert.equal(scheduler.runNext(), true)
  await flush()
  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  assert.equal(snap.history.length, 2)

  assert.equal(manager.stop('s1', 'sub-1'), true)
  snap = manager.getSnapshot('s1')
  assert.equal(snap.deltaReady, false)
  assert.equal(snap.history.length, 3)
  const gap = snap.history[2]
  assert.equal(gap.cpuPercent, null)
  assert.equal(gap.memPercent, null)
  assert.equal(gap.netRxBps, null)
  assert.equal(gap.netTxBps, null)
  assert.equal(gap.diskReadBps, null)
  assert.equal(gap.diskWriteBps, null)

  // Resume after a long pause: first sample rebuilds the baseline (rates null).
  clock += 60_000
  manager.start('s1', 'sub-2')
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, false)
  assert.equal(snap.latest.cpuPercent, null)
  assert.equal(snap.latest.netRxBps, null)
  assert.equal(snap.history.length, 4)
  assert.equal(snap.history[2].cpuPercent, null)
  assert.equal(snap.history[3].cpuPercent, null)
  assert.equal(snap.history[3].memPercent, 37.5)

  // Next sample derives from the resumed baseline, not the old one.
  clock += 2000
  assert.equal(scheduler.runNext(), true)
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  assert.equal(snap.history.length, 5)
  assert.equal(snap.history[4].cpuPercent, 50)
  manager.dispose()
})

test('long pause between polls inserts a gap and rebuilds baseline', async () => {
  const pool = new FakePool()
  const scheduler = new FakeScheduler()
  let clock = 400_000
  pool.setConnection('s1', 1)
  let call = 0
  pool.execImpl = () => {
    call += 1
    if (call === 1) {
      return Promise.resolve({ connectionId: 1, result: ok(linuxOutput()) })
    }
    if (call === 2) {
      return Promise.resolve({ connectionId: 1, result: ok(incrementedOutput()) })
    }
    const third = linuxOutput({
      cpu: {
        user: 300,
        nice: 0,
        system: 50,
        idle: 1050,
        iowait: 0,
        irq: 0,
        softirq: 0,
        steal: 0
      }
    })
    return Promise.resolve({ connectionId: 1, result: ok(third) })
  }
  const manager = new MonitorManager({
    pool,
    intervalMs: 2000,
    retryIntervalMs: 4000,
    scheduler,
    probeCommand: MONITOR_PROBE_COMMAND,
    now: () => clock
  })

  manager.start('s1', 'sub')
  await flush()
  assert.equal(manager.getSnapshot('s1').history.length, 1)

  // 7s gap > 3 * intervalMs: old baseline must be discarded.
  clock += 7000
  assert.equal(scheduler.runNext(), true)
  await flush()
  let snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, false)
  assert.equal(snap.latest.cpuPercent, null)
  assert.equal(snap.history.length, 3)
  assert.equal(snap.history[1].cpuPercent, null)
  assert.equal(snap.history[1].memPercent, null)
  assert.equal(snap.history[2].memPercent, 37.5)

  clock += 2000
  assert.equal(scheduler.runNext(), true)
  await flush()
  snap = manager.getSnapshot('s1')
  assert.equal(snap.status, 'ready')
  assert.equal(snap.deltaReady, true)
  assert.equal(snap.latest.cpuPercent, 50)
  assert.equal(snap.history.length, 4)
  assert.equal(snap.history[3].cpuPercent, 50)
  manager.dispose()
})

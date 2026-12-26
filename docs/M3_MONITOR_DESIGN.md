# M3 服务器实时监控设计文档（共享采样与性能面板）

> 版本：v1.0（2026-12-24）
> 状态：已实现（2026-12-24）
> 适用范围：Linux SSH 主机完整监控；非 Linux 主机明确降级提示；曲线仅存内存环形缓冲，不落 SQLite

## 1. 目标与边界

### 1.1 目标

完成 `docs/DESIGN.md` 第 4.4 节与第 9 节规划的 **M3 服务器实时监控**，并吸收 Netcatty `sharedStats.cjs` 的连接绑定与共享采样实践：

1. **零远端插件、单命令合批采集**：复用已连接的 `ssh2.Client`，每个采样周期只开 **1 个只读 exec 通道**批量采集 `uname`、`/proc/stat`、`/proc/loadavg`、`/proc/uptime`、`/proc/meminfo`、`/proc/diskstats`、`/proc/net/dev`、`df -Pk`、`ps`，不占满 OpenSSH `MaxSessions`（默认 10）。
2. **连接绑定 + 共享采样**：同一 SSH 会话的多个订阅方共享唯一采样定时器、唯一在途探测（single-flight）与有界内存历史（最近 60 个点 ≈ 2 分钟）；差值基线与在途探测严格绑定当前物理连接实例（`connectionId`），断线重连后立即清空旧基线并丢弃旧连接的迟到结果，绝不产生负值或跨连接尖峰。
3. **显式状态语义，绝不把缺失值画成 `0`**：严格区分“首次采样（差值指标为 `null`）”“正常实时”“数据过期（`stale`）”“未连接”“非 Linux 不支持”“异常”，图表遇到 `null` 必须断线留白而非掉零。
4. **面板可见才采集、停止监控不断开终端**：仅在监控面板打开且窗口可见时按默认 2 秒间隔采集；关闭面板、切换会话或窗口隐藏时立即停止轮询并中止在途监控命令，**绝对不触发 `sshPool.disconnect()`**，也不主动对未连接会话静默发起 SSH 连接。
5. **纯 SVG 轻量可视化**：零新增重量级图表依赖，使用自研轻量 SVG 趋势图展示 CPU / 内存 / 网络 / 磁盘 I/O 曲线，并提供可排序可筛选的进程列表与磁盘挂载表。

### 1.2 明确的非目标

- **不落库历史曲线**：监控数据仅保留在内存有界环形缓冲（上限 60 点），不写入 SQLite，不新增数据库表迁移。
- **不自动重连未连接主机**：选中未连接会话时展示明确提示与“连接会话”手动按钮，监控器不背着用户自动建立 SSH 连接或触发主机指纹弹窗。
- **不在监控面板直接杀进程（`kill`）**：首版监控严格只读；后续若做进程操作需复用审批/确认机制，不在 M3 范围内。
- **不保证非 Linux 主机完整指标**：macOS / FreeBSD / Windows SSH 服务器统一返回 `unsupported` 与操作系统名，不强行解析报错。

---

## 2. SSH 连接池扩展（`src/main/ssh/pool.ts`）

当前 `SshPool.exec()` 会调用 `acquire()`，在会话未连接时会自动新建 SSH 连接。监控采样不能走这条路径，必须在 `SshPool` 上补充两个只读/连接受限接口：

1. **物理连接代际号 `connectionId`**：
   - 在 `SshPool` 中维护自增整数 `nextConnectionId`，每次 `openConnection()` 创建新 `ssh2.Client` 时分配唯一 `entry.connectionId`。
   - 新增 `connectionId(sessionId: string): number | null`：仅在 `entry.state === 'connected'` 时返回 `entry.connectionId`，否则返回 `null`。
2. **仅在已连接会话上执行只读探测 `execIfConnected(input: ExecInput)`**：
   - 检查 `const entry = this.entries.get(input.sessionId)`；若 `!entry || entry.state !== 'connected'`，直接返回 `null`（不调用 `openConnection`、不改 `refs`、不改 `manualHold`）。
   - 记录 `const connId = entry.connectionId` 与 `client = entry.client`，将 `AbortController` 登记到 `this.activeExecs`（因此 `disconnect()` 或 `cancelExec(execId)` 可立即中止在途监控探测）。
   - 调用 `client.exec(input.command, ...)` + `execOnChannel(stream, ...)`，返回 `{ connectionId: connId, result }`。
   - **生命周期保证**：`execIfConnected` 结束或被取消时只清理 `activeExecs`，绝不递减其他消费者（终端/SFTP）的引用计数，也绝不调用 `disconnect()`。

---

## 3. 远端单次只读探测脚本与纯函数解析器

### 3.1 探测命令（`src/main/monitor/probe.ts`）

每个周期通过 `execIfConnected` 执行 **1 条**兼容 POSIX `sh`（覆盖 Ubuntu/Debian/RHEL/CentOS/Alpine BusyBox）的只读命令，单次超时 `8000ms`、输出上限 `256KB`：

```sh
sh -c '
LC_ALL=C; export LC_ALL
UNAME=$(uname -s 2>/dev/null || echo unknown)
printf "===RM_UNAME===\n%s\n" "$UNAME"
[ "$UNAME" = "Linux" ] || exit 0
printf "===RM_STAT===\n"; grep "^cpu" /proc/stat 2>/dev/null || true
printf "===RM_LOAD===\n"; cat /proc/loadavg 2>/dev/null || true
printf "===RM_UPTIME===\n"; cat /proc/uptime 2>/dev/null || true
printf "===RM_MEM===\n"; cat /proc/meminfo 2>/dev/null || true
printf "===RM_DISK===\n"; cat /proc/diskstats 2>/dev/null || true
printf "===RM_NET===\n"; cat /proc/net/dev 2>/dev/null || true
printf "===RM_DF===\n"; df -Pk 2>/dev/null || true
printf "===RM_PS===\n"
if ps -p $$ -o pid=,ppid=,user:32=,pcpu=,pmem=,comm=,args= --sort=-pcpu >/dev/null 2>&1; then
  ps -eo pid=,ppid=,user:32=,pcpu=,pmem=,comm=,args= --sort=-pcpu 2>/dev/null | head -n 30
elif ps -eo pid=,ppid=,user=,pcpu=,pmem=,comm=,args= >/dev/null 2>&1; then
  ps -eo pid=,ppid=,user=,pcpu=,pmem=,comm=,args= 2>/dev/null | head -n 200
else
  printf "__BUSYBOX_PS__\n"
  ps -o pid,ppid,user,comm,args 2>/dev/null | tail -n +2 | head -n 200
fi
'
```

> 设计说明：
> - 非 Linux 主机在第一行判定后立刻 `exit 0`，避免刷错误日志和浪费远端开销。
> - `df -Pk` 同时兼容 GNU coreutils 与 BusyBox/Alpine（不依赖 GNU 专属 `-B1`）。
> - `ps` 在不支持 `--sort=-pcpu` 的极简环境（如 Alpine BusyBox）自动降级，并在本地 JS 排序后截取前 30 条。

### 3.2 纯函数解析与差值计算（`src/main/monitor/parser.ts`）

该模块**禁止导入 `electron` 或 `ssh2`**，保持纯 TypeScript 便于 `node --test` 单元测试。

1. **分段提取**：按固定标记 `===RM_*===` 切分各段文本，缺失某一段时仅对应字段降级为 `null` / 空数组，不拖垮整体解析。
2. **CPU 解析（`/proc/stat`）**：
   - 解析首行 `cpu  user nice system idle iowait irq softirq steal ...`：
     - `idle = idle + iowait`
     - `total = user + nice + system + idle + iowait + irq + softirq + steal`
   - 统计 `^cpu\d+` 行数作为 `cpuCores`（若缺失则为 `null`）。
   - 差值公式（需同连接上一次基线）：
     - `deltaTotal = curr.total - prev.total`
     - `deltaIdle = curr.idle - prev.idle`
     - 若无基线、`deltaTotal <= 0` 或 `deltaIdle < 0` → `cpuPercent = null`；否则 `clamp(0, 100, (1 - deltaIdle / deltaTotal) * 100)`，保留 1 位小数。
3. **负载与运行时间（`/proc/loadavg`、`/proc/uptime`）**：
   - `loadAvg: [number, number, number] | null`
   - `uptimeSeconds: number | null`
4. **内存与 Swap（`/proc/meminfo`）**：
   - 单位统一换算为字节（`kB * 1024`）。
   - `memTotalBytes = MemTotal`
   - `memAvailableBytes = MemAvailable`（老内核无 `MemAvailable` 时回退 `MemFree + Buffers + Cached + SReclaimable`，且不超过 `MemTotal`）
   - `memUsedBytes = max(0, memTotalBytes - memAvailableBytes)`
   - `memPercent = memTotalBytes > 0 ? round1((memUsedBytes / memTotalBytes) * 100) : null`
   - `swapTotalBytes` / `swapUsedBytes = max(0, SwapTotal - SwapFree)` / `swapPercent`（无 Swap 时为 `null`）。
5. **磁盘 I/O（`/proc/diskstats`）**：
   - 第 3 列为设备名，第 6 列（索引 5）为已读扇区数，第 10 列（索引 9）为已写扇区数（1 扇区 = 512 字节）。
   - **去重策略（避免 `sda` 与 `sda1` 重复累加）**：
     - 始终忽略 `loop*`、`ram*`、`zram*`、`sr*`、`fd*`。
     - 忽略分区名（`^(sd|vd|xvd|hd)[a-z]+\d+$`、`^nvme\d+n\d+p\d+$`、`^mmcblk\d+p\d+$`）。
     - 优先汇总物理整盘与 RAID（`^(sd|vd|xvd|hd)[a-z]+$`、`^nvme\d+n\d+$`、`^mmcblk\d+$`、`^md\d+$`）；若没有任何整盘命中（例如部分容器/虚拟化仅暴露 `dm-*`），再回退汇总 `^dm-\d+$`。
   - 差值计算：无基线、`elapsedSec <= 0` 或任意计数器倒退（`curr < prev`）时返回 `null`，否则 `(curr - prev) * 512 / elapsedSec`。
6. **网络吞吐（`/proc/net/dev`）**：
   - 跳过表头行与 `lo` 回环网卡；解析 `iface: rxBytes ... txBytes ...`（第 1 个数值为 `rxBytes`，第 9 个数值为 `txBytes`）。
   - 汇总全部非 `lo` 网卡字节数计算总 `netRxBps` / `netTxBps`；同时保留按网卡的当前速率摘要（`interfaces: MonitorNetInterface[]`）。
   - 无基线、`elapsedSec <= 0` 或计数器倒退时速率字段返回 `null`（**绝不返回负数或伪造 `0`**）。
7. **磁盘挂载（`df -Pk`）**：
   - 跳过表头，兼容长文件系统名换行折行（如 NFS/LVM 两行折成一行）。
   - 过滤虚拟/伪文件系统（`tmpfs`、`devtmpfs`、`squashfs`、`overlay`、`proc`、`sysfs`、`cgroup*`、`devpts`、`mqueue`、`hugetlbfs`、`debugfs`、`tracefs`、`securityfs`、`pstore`、`bpf`、`autofs`、`fusectl`、`nsfs`）以及挂载在 `/proc`、`/sys`、`/dev`、`/run` 下的项。
   - 按挂载点去重，将 1K 块转换为字节，输出 `filesystem`、`mountPoint`、`totalBytes`、`usedBytes`、`availableBytes`、`usedPercent`。
8. **进程列表（`ps`）**：
   - 解析为 `{ pid, ppid, user, cpuPercent, memPercent, command, args }`；BusyBox 降级格式下 `cpuPercent` 与 `memPercent` 为 `null`。
   - 按 `cpuPercent` 降序（`null` 排后）→ `memPercent` 降序 → `pid` 升序排列，截取前 30 条。

---

## 4. 共享采样管理器（`src/main/monitor/manager.ts`）

### 4.1 共享数据类型（`src/shared/types.ts`）

```ts
export type MonitorStatus =
  | 'idle'
  | 'sampling'
  | 'ready'
  | 'stale'
  | 'disconnected'
  | 'unsupported'
  | 'error'

export interface MonitorNetInterface {
  name: string
  rxBps: number | null
  txBps: number | null
}

export interface MonitorDiskMount {
  filesystem: string
  mountPoint: string
  totalBytes: number
  usedBytes: number
  availableBytes: number
  usedPercent: number
}

export interface MonitorProcess {
  pid: number
  ppid: number
  user: string
  cpuPercent: number | null
  memPercent: number | null
  command: string
  args: string
}

export interface MonitorSample {
  sampledAt: number
  osName: string
  cpuPercent: number | null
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
  diskReadBps: number | null
  diskWriteBps: number | null
  netRxBps: number | null
  netTxBps: number | null
  interfaces: MonitorNetInterface[]
  mounts: MonitorDiskMount[]
  processes: MonitorProcess[]
}

export interface MonitorHistoryPoint {
  sampledAt: number
  cpuPercent: number | null
  memPercent: number | null
  netRxBps: number | null
  netTxBps: number | null
  diskReadBps: number | null
  diskWriteBps: number | null
}

export interface MonitorSnapshot {
  sessionId: string
  status: MonitorStatus
  intervalMs: number
  osName: string | null
  /** True once at least two samples on the same connection established rate deltas. */
  deltaReady: boolean
  latest: MonitorSample | null
  history: MonitorHistoryPoint[]
  lastSampledAt: number | null
  staleSince: number | null
  error: string | null
}
```

### 4.2 核心状态与并发约束（必须单元测试覆盖）

1. **订阅引用计数（共享采样）**：
   - 每个 `sessionId` 维护 `subscribers: Set<string>`。
   - `start(sessionId, subscriberId)`：加入订阅集合；若是首个订阅者则立即启动一次采样；若已有订阅者且正在轮询，**不重复创建定时器、不并发发起第二次探测**，直接返回当前 `MonitorSnapshot`。
   - `stop(sessionId, subscriberId)`：移除订阅者；仅当集合清空时清除定时器并调用 `pool.cancelExec(activeExecId)` 中止在途监控探测；**绝不调用 `pool.disconnect(sessionId)`**。
2. **单飞 + 完成后调度（防堆积）**：
   - 同一 `sessionId` 任意时刻最多 1 个在途探测 `inFlight`。
   - 本次探测完成后再 `setTimeout(nextTick, intervalMs)`（默认 `2000ms`，调用 `unref()`），不使用会堆积并发命令的 `setInterval`。
3. **物理连接代际校验（防跨重连串线）**：
   - 每次探测前读取 `connId = pool.connectionId(sessionId)`；若为 `null`，不发命令，立即置 `status = 'disconnected'`、清空基线与历史并推送。
   - 探测返回后再次检查 `pool.connectionId(sessionId) === connId` 且订阅集合非空；若连接已断开或已换新 `connId`，**直接丢弃该过期结果**，绝不污染新连接的基线与历史。
   - 若新 `connId !== entry.connectionId`，重置 `baseline = null`、`history = []`、`deltaReady = false`。
4. **连接状态事件联动**：
   - 监听 `pool.on('state', (sessionId, state) => ...)`：
     - `state === 'disconnected'`：立即取消在途监控 exec、清定时器、清基线和历史，若存在订阅者则推送 `status: 'disconnected'`。
     - `state === 'connected'`：若该会话仍有活跃订阅者，自动复位并立即触发新一轮采样，无需用户手动刷新。
5. **失败与过期降级**：
   - 首次采样前失败/超时：`status = 'error'`，`latest = null`，记录 `error`，继续按退避间隔（如 `4000ms`）重试直到成功或停止订阅。
   - 已有正常快照（`latest !== null`）后单次探测失败/超时：切为 `status = 'stale'`，保留 `latest` 和 `history`，记录 `staleSince` 与 `error`，**不向 `history` 写入全 `0` 假数据**（可追加一个带时间戳的 `null` 缺口点，或让 UI 明确标注数据过期时间）。
   - 非 Linux 主机：置 `status = 'unsupported'`、`osName = parsed.osName`，**停止自动轮询**避免每 2 秒无意义探测；允许用户点击手动刷新再次检测。
6. **有界环形缓冲**：
   - `history` 长度严格不超过 `MAX_HISTORY_POINTS = 60`（超出时丢弃最旧点），不落库。
7. **应用退出清理**：
   - `dispose()` 停止全部定时器、中止所有在途监控探测、解除 `sshPool` 监听；在 `src/main/index.ts` 的 `before-quit` 中调用（位于 `sshPool.disconnectAll()` 之前）。

---

## 5. IPC 与 Preload 接口

遵循现有白名单规范（`src/shared/ipc.ts`、`src/main/ipc/index.ts`、`src/preload/index.ts`）：

### 5.1 新增 `IPC` 通道
- `monitorStart: 'monitor:start'` — 入参 `{ sessionId: string; subscriberId: string }`，校验两个非空字符串（长度限制 ≤ 128），返回 `MonitorSnapshot`。
- `monitorStop: 'monitor:stop'` — 入参 `{ sessionId: string; subscriberId: string }`，返回 `boolean`。
- `monitorRefresh: 'monitor:refresh'` — 入参 `{ sessionId: string }`，返回 `MonitorSnapshot`。
- `monitorGetSnapshot: 'monitor:getSnapshot'` — 入参 `{ sessionId: string }`，返回 `MonitorSnapshot`。

### 5.2 新增 `IPC_EVENTS` 推送事件
- `monitorUpdate: 'monitor:event:update'` — 主进程广播 `MonitorSnapshot`。

### 5.3 Preload（`window.remoteApi.monitor`）
```ts
monitor: {
  start: (input: MonitorSubscribeInput) => Promise<Result<MonitorSnapshot>>
  stop: (input: MonitorSubscribeInput) => Promise<Result<boolean>>
  refresh: (sessionId: string) => Promise<Result<MonitorSnapshot>>
  getSnapshot: (sessionId: string) => Promise<Result<MonitorSnapshot>>
  onUpdate: (listener: (snapshot: MonitorSnapshot) => void) => () => void
}
```

---

## 6. 界面与交互设计（`MonitorPanel.tsx`）

### 6.1 入口与布局
- 在 `src/renderer/src/App.tsx` 顶栏工具区（`文件` 与 `Agent` 之间）新增 `监控`（`Monitor`）切换按钮，控制 `monitorOpen` 状态。
- 打开后在底部以可调整高度抽屉展示 `MonitorPanel`（复用项目现有 Obsidian 深色控制台风格与拖拽高度条交互，不阻塞上方终端输入）。

### 6.2 可见性门控（严格遵守“可见才采集”）
- `MonitorPanel` 生成组件级 `subscriberId`：
  - 仅在 `selectedSessionId` 存在、对应会话已连接（或刚切换到该会话需要拿快照）且 `document.visibilityState === 'visible'` 时调用 `monitor.start`；
  - 监听 `document` 的 `visibilitychange` 事件：页面隐藏时立即 `monitor.stop`，重新可见时自动 `monitor.start`；
  - 切换会话或关闭抽屉/卸载组件时，清理函数立即对上一个 `sessionId` 调用 `monitor.stop`。

### 6.3 展示内容
1. **顶栏状态条**：
   - SSH 会话下拉选择器（默认跟随当前激活终端窗格的会话，也可手动切换）。
   - 状态徽标：
     - `ready` + `deltaReady === true`：绿色 `实时 · 2s`
     - `ready` + `deltaReady === false`：蓝色 `首次采样（等待速率基线）`
     - `sampling`：蓝色 `采样中…`
     - `stale`：琥珀色 `数据过期`（悬停或同行显示错误原因与最后成功时间）
     - `disconnected`：灰色 `未连接`
     - `unsupported`：琥珀色 `不支持`
     - `error`：红色 `采集失败`
   - 展示 `Load`（1m / 5m / 15m）与 `Uptime`（格式化为 `Xd Xh Xm`）。
   - `刷新` 按钮与 `×` 关闭按钮。
2. **异常/降级态空视图**：
   - `disconnected`：提示“当前会话未连接，连接后自动开始监控”，提供一键 `连接会话` 按钮（调用现有 `window.remoteApi.ssh.connect`）。
   - `unsupported`：明确展示“仅 Linux 主机提供完整监控数据，当前系统：{osName}”。
3. **4 张核心指标卡（均含纯 SVG 趋势图）**：
   - **CPU**：当前使用率（首次采样显示 `--`，不显示 `0%`）、核心数、0–100% 趋势线。
   - **内存**：使用率、已用 / 总量、Swap 已用 / 总量、0–100% 趋势线。
   - **网络**：总下行 Rx / 上行 Tx 速率（首次采样显示 `--`）、双色趋势线，卡片底部显示主要网卡名。
   - **磁盘 I/O**：总读取 / 写入速率（首次采样显示 `--`）、双色趋势线。
   - **SVG 图表规则**：封装轻量 `SparklineChart` 组件；遇到 `null` 点必须**断开折线段**（独立 `<path>` 分段），绝不把 `null` 填成 `0`。
4. **下部视图切换（`进程列表` / `磁盘挂载`）**：
   - **进程列表**：关键字搜索框（过滤命令/参数/用户/PID）+ 点击表头切换排序（`CPU%` / `MEM%` / `PID`），展示 `PID`、`用户`、`CPU%`、`MEM%`、`命令`（缺省值显示 `--`）。
   - **磁盘挂载**：表格展示 `挂载点`、`文件系统`、`已用 / 总量`、`可用`、`使用率`（带颜色进度条，≥ 85% 预警色）。

### 6.4 国际化（i18n）
- 在 `src/main/i18n.ts` 与 `src/renderer/src/i18n.ts` 同步补齐全部新增中英文文案。

---

## 7. 涉及文件清单

### 新增文件
- `src/main/monitor/probe.ts` — 远端单次只读探测命令定义与常量
- `src/main/monitor/parser.ts` — 纯函数输出解析器与差值计算器
- `src/main/monitor/manager.ts` — 共享采样管理器（DI 可测试，含订阅计数、单飞、连接代际防串线、有界历史）
- `src/main/monitor/index.test.mjs` — `node --test` 单元测试（解析器、差值边界、共享采样、断线重连防串线、停止不断开 SSH、非 Linux 降级）
- `src/renderer/src/components/MonitorPanel.tsx` — 监控抽屉面板与轻量 SVG 趋势图组件

### 修改文件
- `package.json` — 新增脚本 `test:monitor`（以及聚合脚本 `test` 运行 `test:updater` + `test:monitor`）
- `src/shared/types.ts` — 新增监控相关类型定义
- `src/shared/ipc.ts` — 新增 `monitor:*` 白名单通道与 `monitor:event:update`
- `src/main/ssh/pool.ts` — 新增物理连接 `connectionId(sessionId)` 与 `execIfConnected(input)`
- `src/main/ipc/index.ts` — 注册 `monitor:*` IPC 处理器并广播 `monitorUpdate`
- `src/main/index.ts` — 初始化 `monitorManager`，在 `before-quit` 中 `dispose()`
- `src/main/i18n.ts` — 补充主进程监控错误与状态英文翻译
- `src/preload/index.ts` — 暴露 `window.remoteApi.monitor`
- `src/renderer/src/App.tsx` — 顶栏新增“监控”开关，挂载 `MonitorPanel`
- `src/renderer/src/styles.css` — 补充监控抽屉、指标卡、SVG 图表、进程/磁盘表样式
- `src/renderer/src/i18n.ts` — 补充渲染端监控中英文翻译
- `docs/DESIGN.md`、`docs/README.md` — 完成后同步 M3 状态（实现完后再更新）

---

## 8. 验收标准

### 8.1 自动化测试（交付前必须全部通过）
1. `pnpm run test:monitor` 全部通过，至少覆盖以下用例：
   - **完整 Linux 输出解析**：正确解析 CPU、核心数、LoadAvg、Uptime、MemAvailable / 老内核回退、Swap、`diskstats`（忽略 `sda1`/`loop0` 避免重复计算）、`net/dev`（跳过 `lo`）、`df -Pk`（跳过 `tmpfs`/伪文件系统、处理折行）、`ps`（含 GNU 与 BusyBox 降级格式排序截断）。
   - **首次采样与异常差值不产生伪造 0**：首次采样的 `cpuPercent`/`diskReadBps`/`diskWriteBps`/`netRxBps`/`netTxBps` 全为 `null`（`deltaReady === false`）；第二次采样得出合理正值（`deltaReady === true`）；计数器倒退或时间差 ≤ 0 时返回 `null` 而非负数或 0。
   - **非 Linux 主机降级**：返回 `status: 'unsupported'`、`osName: 'Darwin'`（或 `'FreeBSD'`），并停止后续自动轮询。
   - **共享采样与单飞**：同一 `sessionId` 两个订阅方并发 `start()` 只发起一次探测；前一次探测未完成时不会重叠发起第二次；移除第一个订阅方仍继续采样，移除最后一个订阅方才停止轮询，且 **绝不调用 `disconnect()`**。
   - **断线重连防串线**：旧 `connectionId = 1` 的在途探测慢返回时，若连接已重连到 `connectionId = 2`，旧探测结果被丢弃，新连接基线和历史不被污染。
   - **故障过期（`stale`）**：已有正常样本后探测超时/失败，状态切为 `stale`、保留 `latest` 和历史且不写入全 `0` 假点；恢复后回到 `ready`。
   - **有界环形缓冲**：超过 60 次采样后 `history.length === 60`。
2. `pnpm run test:updater`（回归通过）。
3. `pnpm run typecheck`（`typecheck:node` + `typecheck:web`）零报错。
4. `pnpm run build` 成功构建 `out/main`、`out/preload`、`out/renderer`。

### 8.2 可选端到端冒烟
- 使用本地 mock `ssh2.Server` 模拟 Linux `/proc` 探测输出（或连接测试 Linux 主机），验证监控抽屉打开 2 秒内出数据、曲线正常绘制、切走隐藏窗口后停止轮询、关闭监控不影响已有 SSH 终端会话。

# M4-B 终端高级网络与会话能力设计（跳板机、端口转发、SSH 代理、会话导入导出）

> 日期：2026-12-25
> 范围：在现有 Electron 45 + React 19 + `ssh2` + `node:sqlite` + `safeStorage` 架构下，落地 M4 第二切片（M4-B）：**跳板机（Jump Host 连接链）、SSH 代理（HTTP CONNECT / SOCKS5）、端口转发（本地 / 远程 / 动态 SOCKS5）、会话导入导出（`~/.ssh/config` 与安全 JSON）**，并配套完整自动化单测与本机闭环验证。
> 原则：零新增第三方依赖（纯 Node `net`/`tls` + 官方 `ssh2`）；安全优先（凭据不出主进程、每跳独立 TOFU 指纹校验、端口转发默认仅绑定回环、导入数据视为不可信输入）。

---

## 1. 目标与边界

1. **SSH 代理（Proxy）**：支持单个 SSH 会话通过 `HTTP CONNECT` 或 `SOCKS5`（无认证 / 用户名密码认证）连接远端主机；代理密码使用 `safeStorage` 加密存库，渲染层仅见 `hasProxySecret`。
2. **跳板机（Jump Host）**：支持为 SSH 会话指定上游跳板会话（`jumpSessionId`），基于 `ssh2` 的 `forwardOut` 建立 TCP 转发流并在其上启动下一跳 `ssh2.Client`；支持多级串接（上限 5 跳），保存与连接双端防环；每一跳独立执行 `known_hosts` TOFU 确认与指纹变化硬阻断；上游跳板断开时自动级联断开下游依赖会话。
3. **端口转发（Port Forwarding）**：支持在会话维度持久化配置并运行时启停三类转发规则：
   - **本地转发（Local / `-L`）**：本机监听 TCP → `client.forwardOut` 到远端目标。
   - **远程转发（Remote / `-R`）**：`client.forwardIn` 远端监听 → 监听 `tcp connection` 事件转发到本机目标。
   - **动态转发（Dynamic / `-D`）**：本机启动极简标准 RFC 1928 SOCKS5 代理（支持 IPv4 / 域名 / IPv6 `CONNECT`）→ `client.forwardOut` 到请求目标。
   - 支持单条规则 `autoStart`（会话连接后自动启动）与手动启停；所属 SSH 会话断开或应用退出时自动清理所有监听与在途连接。
4. **会话导入导出**：
   - **JSON 导出/导入**：导出全部或选中会话及关联端口转发规则，**严禁导出任何明文密码、`secrets` 密文、`proxy_secret_ciphertext` 密文或私钥文件内容**；导入支持预览、冲突策略（跳过 / 新建副本 / 按名称覆盖）与跳板机引用重映射。
   - **`~/.ssh/config` 导入**：支持从默认 `~/.ssh/config` 或用户选择的文件解析标准 SSH 配置块（`Host`、`HostName`、`Port`、`User`、`IdentityFile`、`ProxyJump`、`LocalForward`、`RemoteForward`、`DynamicForward`），提供导入前预览勾选与警告提示（如跳过通配符、不支持的 `ProxyCommand` 明确提示而非执行）。
5. **明确非目标**：
   - 不执行 `~/.ssh/config` 中的任意 `ProxyCommand` / `LocalCommand` / `Match exec`（命令执行风险高，直接忽略并在预览中提示原因）。
   - 不支持 UDP 转发（SOCKS5 `UDP ASSOCIATE` 返回 `0x07 Command not supported`）。
   - 不改动既有 M1/M2/M3/M4-A/M1.8 行为；无跳板、无代理的普通会话连接路径保持零回归。

---

## 2. 数据模型与 SQLite 迁移（v4）

在 `src/main/store/db.ts` 中新增 **Migration v4**（沿用单事务迁移机制）：

```sql
-- 1. sessions 表扩展跳板机与 SSH 代理字段（旧数据自动获得无跳板/无代理默认值）
ALTER TABLE sessions ADD COLUMN jump_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN proxy_type TEXT NOT NULL DEFAULT 'none' CHECK (proxy_type IN ('none', 'http', 'socks5'));
ALTER TABLE sessions ADD COLUMN proxy_host TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN proxy_port INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN proxy_username TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN proxy_secret_ciphertext BLOB;

-- 2. 新增端口转发规则表（随所属会话级联删除）
CREATE TABLE IF NOT EXISTS port_forwards (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('local', 'remote', 'dynamic')),
  bind_host TEXT NOT NULL DEFAULT '127.0.0.1',
  bind_port INTEGER NOT NULL,
  target_host TEXT NOT NULL DEFAULT '',
  target_port INTEGER NOT NULL DEFAULT 0,
  auto_start INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_port_forwards_session ON port_forwards(session_id);
```

### 字段语义与约束

- `jump_session_id`：可空，仅当 `type === 'ssh'` 时允许设置；目标必须是已存在的 `type === 'ssh'` 会话且不能指向自己或构成环路；若删除被依赖的跳板会话，数据库 `ON DELETE SET NULL` 自动置空，且删除前 UI 可提示“有 N 个会话以此为跳板”。
- `proxy_type` / `proxy_host` / `proxy_port` / `proxy_username` / `proxy_secret_ciphertext`：
  - `proxy_type === 'none'` 时强制清空 `proxy_host`、`proxy_port = 0`、`proxy_username`、`proxy_secret_ciphertext = NULL`。
  - `proxy_type` 为 `'http'` 或 `'socks5'` 时：`proxy_host` 必填且禁止空白/控制字符，`proxy_port` 必须为 `1..65535` 整数。
  - **组合规则**：跳板机与代理可独立配置；若会话设置了 `jumpSessionId`，该会话自身通过跳板机的 `forwardOut` 隧道连接，不直接使用本会话自己的直连代理（避免语义歧义，UI 提示“使用跳板机时将沿用跳板链的网络/代理配置”）；跳板链的首跳（无上级跳板的入口机）可配置 HTTP/SOCKS5 代理。
- `port_forwards`：
  - `bind_host` 默认 `'127.0.0.1'`；校验仅允许合法 IP/主机名（禁止空白和控制字符）。若设置为非回环地址（如 `0.0.0.0`、`::`），UI 显示显式安全警告。
  - `bind_port`：`1..65535`（`local`/`dynamic` 允许 `0`？为避免持久化歧义，保存规则要求 `1..65535` 明确端口）。
  - `local` / `remote`：`target_host` 非空且 `target_port` 在 `1..65535`。
  - `dynamic`：`target_host = ''`、`target_port = 0`。

---

## 3. 共享类型定义（`src/shared/types.ts`）

### 3.1 会话类型扩展

```ts
export type SshProxyType = 'none' | 'http' | 'socks5'

export interface SessionRecord {
  id: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath: string | null
  hasSecret: boolean
  // M4-B 新增
  jumpSessionId: string | null
  proxyType: SshProxyType
  proxyHost: string
  proxyPort: number
  proxyUsername: string
  hasProxySecret: boolean
  createdAt: string
  updatedAt: string
}

export interface SessionInput {
  id?: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath?: string | null
  password?: string | null
  // M4-B 新增
  jumpSessionId?: string | null
  proxyType?: SshProxyType
  proxyHost?: string
  proxyPort?: number
  proxyUsername?: string
  /** 仅创建/修改代理密码时传入；编辑留空保留原密文；传 clearProxySecret=true 显式清除 */
  proxyPassword?: string | null
  clearProxySecret?: boolean
}
```

### 3.2 端口转发类型

```ts
export type PortForwardType = 'local' | 'remote' | 'dynamic'
export type PortForwardStatus = 'stopped' | 'starting' | 'active' | 'error'

export interface PortForwardRecord {
  id: string
  sessionId: string
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
  createdAt: string
  updatedAt: string
}

export interface PortForwardInput {
  id?: string
  sessionId: string
  name?: string
  type: PortForwardType
  bindHost?: string
  bindPort: number
  targetHost?: string
  targetPort?: number
  autoStart?: boolean
}

export interface PortForwardRuntimeState {
  ruleId: string
  sessionId: string
  status: PortForwardStatus
  activeConnections: number
  bytesIn: number
  bytesOut: number
  error: string | null
  startedAt: number | null
}
```

### 3.3 会话导入导出类型

```ts
export type SessionImportConflictMode = 'skip' | 'duplicate' | 'overwrite'

export interface SessionExportPayload {
  schemaVersion: 1
  exportedAt: string
  appVersion: string
  sessions: Array<{
    exportKey: string
    name: string
    type: SessionType
    host: string
    port: number
    username: string
    authType: 'password' | 'key'
    keyPath: string | null
    jumpExportKey: string | null
    proxyType: SshProxyType
    proxyHost: string
    proxyPort: number
    proxyUsername: string
    portForwards: Array<{
      name: string
      type: PortForwardType
      bindHost: string
      bindPort: number
      targetHost: string
      targetPort: number
      autoStart: boolean
    }>
  }>
}

export interface SessionImportCandidate {
  exportKey: string
  name: string
  type: SessionType
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  keyPath: string | null
  jumpExportKey: string | null
  proxyType: SshProxyType
  proxyHost: string
  proxyPort: number
  proxyUsername: string
  portForwards: Array<{
    name: string
    type: PortForwardType
    bindHost: string
    bindPort: number
    targetHost: string
    targetPort: number
    autoStart: boolean
  }>
  /** 与现有会话同名或同 host:port 时的提示 */
  conflictWithSessionId?: string | null
  warnings: string[]
}

export interface SessionImportPreview {
  source: 'json' | 'ssh-config'
  filePath: string
  candidates: SessionImportCandidate[]
  warnings: string[]
}

export interface SessionImportCommitInput {
  candidates: SessionImportCandidate[]
  selectedKeys: string[]
  conflictMode: SessionImportConflictMode
}

export interface SessionImportResult {
  created: number
  updated: number
  skipped: number
  portForwardsCreated: number
  warnings: string[]
}
```

---

## 4. 核心模块设计

### 4.1 SSH 代理隧道模块（`src/main/ssh/proxy.ts`）

零第三方依赖，纯 Node `net.createConnection` 实现，对外暴露统一函数：

```ts
export interface ProxyConnectOptions {
  type: 'http' | 'socks5'
  proxyHost: string
  proxyPort: number
  proxyUsername?: string
  proxyPassword?: string | null
  targetHost: string
  targetPort: number
  timeoutMs?: number // 默认 15_000
}

export function openProxySocket(options: ProxyConnectOptions): Promise<net.Socket>
```

1. **HTTP CONNECT 隧道**：
   - 连接 `proxyHost:proxyPort`。
   - 发送 `CONNECT <host>:<port> HTTP/1.1\r\nHost: <host>:<port>\r\nProxy-Connection: Keep-Alive\r\n`（若目标为 IPv6 字面量则包 `[...]`）；若有 `proxyUsername`，附加 `Proxy-Authorization: Basic <base64(user:pass)>`。
   - 安全校验：`targetHost`、`proxyUsername`、`proxyPassword` 严禁包含 `\r`/`\n`/`\0`（防止 HTTP 请求走私/头部注入）。
   - 缓冲响应头直至 `\r\n\r\n`（响应头上限 16KB，超限直接销毁 socket 报错）；解析状态行确认 `200`；若响应头之后已粘包读到 SSH banner 字节，通过 `socket.unshift(remainder)` 完整退回流中，**绝不丢包**。
2. **SOCKS5 隧道（RFC 1928 + RFC 1929）**：
   - 协商阶段：有凭据发送 `[0x05, 0x02, 0x00, 0x02]`（支持无认证或用户名密码），无凭据发送 `[0x05, 0x01, 0x00]`。
   - 若服务端选 `0x02`：执行 RFC 1929 子协商 `[0x01, ulen, ...userBytes, plen, ...passBytes]`（校验 UTF-8 字节长度 ≤ 255），确认返回 `[0x01, 0x00]`。
   - `CONNECT` 请求：按 `net.isIP(targetHost)` 分支编码 IPv4（`0x01`）、IPv6（`0x04`）或域名（`0x03`，长度 ≤ 255）+ 大端 2 字节端口。
   - 完整读取服务端应答帧（按 `ATYP` 精确计算剩余字节数），确认 `REP === 0x00`；将多余粘包字节 `socket.unshift(remainder)` 退回流中。
3. **超时与清理**：
   - 任一握手阶段超时、EOF 或协议错误时立即 `socket.destroy()` 并抛出明确中文错误（如“代理认证失败”“代理拒绝连接到目标主机”）。
   - 握手成功后移除临时监听器并清除握手定时器，将干净的 `net.Socket` 交给 `ssh2` 的 `connect({ sock })`。

### 4.2 跳板机连接链改造（`src/main/ssh/pool.ts` + `src/main/ssh/jump.ts`）

#### 4.2.1 链式解析与防环（纯函数抽离至 `src/main/ssh/jump.ts`，便于单测）

```ts
export const MAX_JUMP_HOPS = 5

export function resolveJumpChain(
  sessionId: string,
  lookup: (id: string) => { id: string; name: string; type: SessionType; jumpSessionId: string | null } | undefined
): string[]
```

- 从目标 `sessionId` 向上追踪 `jumpSessionId`，返回 `[hop1, hop2, ..., targetSessionId]`（最外层入口跳板在前，目标会话在最后）。
- **强约束**：
  - 检测到 `visited.has(cur)` → 立即抛错：`跳板机配置存在循环引用`。
  - 跳板节点数（不含目标本身）超过 `MAX_JUMP_HOPS`（5）→ 抛错：`跳板链层级不能超过 5 级`。
  - 任一跳板节点不存在或 `type !== 'ssh'` → 抛错：`跳板机必须为已存在的 SSH 会话`。
- `validateSessionInput` / `saveSession` 在落库前调用同一套环检测函数，把循环引用挡在保存阶段；`SshPool.openConnection` 连接前再校验一次作为兜底。

#### 4.2.2 `SshPool` 链式建连与生命周期管理

- 在 `PoolEntry` 中新增字段：
  ```ts
  jumpParentSessionId?: string | null
  proxySocket?: net.Socket | null
  tunnelStream?: ClientChannel | null
  ```
- **建连流程（`openConnection(sessionId)`）**：
  1. 先调用 `resolveJumpChain(sessionId, ...)` 验证链路无环且长度合规。
  2. **若 `record.jumpSessionId` 存在**：
     - 通过 `const parentClient = await this.acquire(record.jumpSessionId)` 获取/复用上游跳板连接（递归支持多级跳板，每一跳各自走完整的 `openConnection`、独立解密自己的凭据、独立触发自己的 `hostkey` TOFU 确认与指纹变更硬阻断！）。
     - 在 `parentClient` 上调用 `parentClient.forwardOut('127.0.0.1', 0, record.host, record.port, cb)` 得到 `tunnelStream`（`ClientChannel`）。
     - 将 `sock: tunnelStream` 传入当前目标会话的 `client.connect({ sock: tunnelStream, username, password/privateKey, hostVerifier, ... })`。
     - 注意：`hostVerifier` 仍使用目标会话自己的 `(record.host, record.port)` 查询 `known_hosts`（注：若不同内网环境存在相同私有 IP，后续可在设计说明中记录；首版沿用现有 `host:port` 键并在 `HostkeyRequest` 中补充 `viaJumpName?: string` 提示用户此指纹来自哪条跳板链）。
     - 若目标会话握手失败、`client` 关闭或调用 `disconnect(sessionId)`：
       - 销毁 `tunnelStream`；
       - 调用 `this.release(record.jumpSessionId)` 释放对上游跳板的引用计数（确保不会长期泄露空转的跳板连接；如果用户同时打开了跳板机自己的终端，`manualHold`/终端 `refs` 会保活它）。
  3. **若 `record.jumpSessionId` 为空且 `record.proxyType !== 'none'`**：
     - 调用 `openProxySocket(...)` 建立代理隧道，将 `sock: proxySocket` 传入 `client.connect(...)`；失败或关闭时销毁 `proxySocket`。
  4. **若直连**：沿用原有 `client.connect({ host, port, ... })`，零改动。
- **上游断线级联清理**：
  - 当跳板会话 `parentId` 断开（`disconnect(parentId)` 或底层 `close` 事件）时，扫描 `this.entries` 中所有 `jumpParentSessionId === parentId` 的子会话，主动触发它们的清理与断线状态广播（原因标注“上游跳板连接已断开”），防止僵尸连接残留。
- **并发与防死锁**：
  - 必须在完成 `acquire(jumpSessionId)` 并拿到 `tunnelStream` **之后**，或者在 `entries` 注册前先校验无环，避免 A 等 B 且 B 等 A 死锁（因 `resolveJumpChain` 已在最前阻断环路，天然无环 DAG）。
  - 为 `SshPool` 提供只读方法 `getJumpChainSummary(sessionId)`，返回跳板链名称数组，便于终端状态栏展示（如 `bastion -> app-01`）以及未来直接喂给 AI 上下文。

### 4.3 端口转发管理器（`src/main/ssh/portForward.ts`）

新建独立模块 `PortForwardManager`（继承 `EventEmitter`，通过依赖注入接收 `pool` 与 `db` 以便纯 Node 单测）：

#### 4.3.1 存储 CRUD（`src/main/store/portForwards.ts`）
- `listPortForwards(sessionId?, db?)`
- `savePortForward(input, db?)`：严格校验 `type`、`bindHost`、`bindPort(1..65535)`、`targetHost`、`targetPort`、`sessionId` 存在且为 SSH 会话。
- `deletePortForward(id, db?)`：删除前若正在运行，先停止该规则。

#### 4.3.2 三类转发运行时实现

1. **本地转发（`local`）**：
   - 使用 `net.createServer()` 监听 `bindHost:bindPort`。
   - 收到本机 TCP `socket` 后：
     - 检查转发规则仍处于 `active` 且所属 `SshPool` 会话仍处于同代际 `connected`；
     - 调用 `client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, rule.targetHost, rule.targetPort, (err, stream) => ...)`；
     - 成功后双向 `socket.pipe(stream)` & `stream.pipe(socket)`，并挂载流量计数（`bytesIn` / `bytesOut`）与活跃连接跟踪（`Set<net.Socket>`）；任一端 `error`/`close` 时对称销毁另一端，防止半开句柄泄露。
2. **远程转发（`remote`）**：
   - 调用 `client.forwardIn(rule.bindHost, rule.bindPort, cb)` 向远端 SSH 服务端申请端口绑定。
   - 在 `PortForwardManager` 中按 `(sessionId, bindHost, bindPort)` 维护单路分发表（避免同一个 `ssh2.Client` 重复挂多个 `tcp connection` 监听器造成串线或泄漏！）：
     - 当 `client` 触发 `'tcp connection'` 事件 `(info, accept, reject)` 时，匹配对应活跃规则（按 `destPort` 及 `destIP` 匹配，兼容 `0.0.0.0`/`localhost`/`::` 通配回落）；
     - 若无匹配或已超过单规则最大并发连接数（默认 128），调用 `reject()`；
     - 否则调用 `accept()` 拿到远端 `stream`，再 `net.createConnection(rule.targetPort, rule.targetHost)` 连向本机目标并双向 pipe 记账；停止规则时调用 `client.unforwardIn(rule.bindHost, rule.bindPort)` 并关闭所有在途子连接。
3. **动态 SOCKS5 转发（`dynamic`，纯 Node RFC 1928 服务端）**：
   - 抽离纯协议解析与应答构造模块（`src/main/ssh/socks5Server.ts`），仅接受本地客户端连接：
     - 方法协商：仅接受 `0x00`（无认证，因仅监听本机回环；若用户显式绑定非回环地址则在 UI 给出明显风险警告）；不提供 `0x00` 则回复 `[0x05, 0xff]` 并关闭。
     - 请求解析：校验 `VER=0x05`，仅支持 `CMD=0x01 (CONNECT)`（其余命令回复 `0x07` 关闭）；支持 `ATYP=0x01 (IPv4)`、`0x03 (Domain)`、`0x04 (IPv6)` + 端口。
     - 建连：调用 `client.forwardOut(srcIp, srcPort, destHost, destPort, cb)`；成功回复标准 SOCKS5 成功帧 `[0x05, 0x00, 0x00, 0x01, 0,0,0,0, 0,0]` 并双向 pipe；失败按错误码映射回复 `0x04`/`0x05` 并销毁 socket。
     - 握手超时保护：每个接入的 SOCKS5 客户端 10 秒内未完成握手即强制销毁，防慢速占坑。

#### 4.3.3 生命周期与状态广播

- **自动启动**：监听 `sshPool.on('state', ...)`：
  - 当会话转为 `'connected'` 时，自动尝试启动该会话下所有 `autoStart === true` 的规则；单条启动失败（如本机端口被占用）记录到该规则的 `status: 'error', error: '...'`，**不影响 SSH 会话与其他转发规则**。
  - 当会话转为 `'disconnected'` 时，自动停止该会话下所有活跃转发规则（关闭本地 server、销毁活跃 socket、移除 `tcp connection` 路由表项），并广播最新状态。
- **引用计数与解耦**：
  - 规则运行时 `PortForwardManager` 仅在会话已连接时启动（或由 `start(ruleId)` 先检查连接状态，未连接时返回明确提示“请先连接该 SSH 会话后再启动端口转发”，避免后台偷偷弹出指纹确认）。
  - 规则统计变更节流广播（`portforward:event:state`，流量计数变化最多每 500ms 推一次，启停/报错立即推送）。
- **应用退出清理**：在 `src/main/index.ts` 的 `before-quit` 中调用 `portForwardManager.stopAll()`，确保不留孤儿监听端口。

### 4.4 会话导入导出模块（`src/main/store/sessionTransfer.ts`）

纯函数解析逻辑与文件 I/O 分离，确保 100% 可单测：

#### 4.4.1 JSON 导出（`buildSessionExportPayload`）
- 导出字段严格白名单构造（`SessionExportPayload`，`schemaVersion: 1`）。
- **安全硬红线**：
  - 绝不读取 `secrets` 表或 `proxy_secret_ciphertext` 列；
  - 绝不把私钥文件内容读进 JSON（仅保留 `keyPath` 路径提示）；
  - 每个导出的会话生成稳定的 `exportKey`（如规范化后的 `name` 或序号键），`jumpSessionId` 转换为 `jumpExportKey`（若跳板不在本次导出集合内，则置为 `null` 并在导出摘要提示）。
  - 连带导出该会话下的 `port_forwards` 规则。

#### 4.4.2 JSON 导入（`parseSessionImportJson` + `commitSessionImport`）
- 文件大小上限限制：5 MB（防止恶意超大 JSON OOM）。
- 严格 schema 校验：`schemaVersion === 1`、`sessions` 为数组（上限 500 条）；逐条校验主机/端口/认证类型/代理字段/端口转发字段，非法条目跳过并计入 `warnings`，不拖垮整批导入。
- 拓扑排序入库：先导入无跳板依赖的会话，再导入依赖它们的会话，按 `exportKey -> newSessionId` 精确还原 `jumpSessionId` 关系；导入前先跑 `resolveJumpChain` 拦截 JSON 内自带的环路。
- 冲突策略（按会话 `name` 匹配已有会话）：
  - `skip`：跳过同名已有会话（不覆盖，复用已有 ID 供下游跳板引用）；
  - `duplicate`：自动追加 ` (2)`、` (3)` 后缀作为新会话创建；
  - `overwrite`：更新同名会话的非凭据字段（**保留原有 `secrets` 密码与 `proxy_secret_ciphertext` 密文不被清空**）。

#### 4.4.3 `~/.ssh/config` 解析器（`parseSshConfigText`）
- 纯函数解析 OpenSSH client config 语法：
  - 支持 `Key Value` 与 `Key=Value`，支持引号值与行内/整行 `#` 注释；
  - 支持 `Host` 多别名拆分为独立候选（如 `Host web1 web2`）；**自动跳过包含 `*`、`?`、`!` 的通配符块**（但将全局 `Host *` 中的 `User`、`Port`、`IdentityFile` 作为后续块未显式声明时的默认继承值！这是 OpenSSH 真实语义，非常实用）；
  - 识别指令：
    - `HostName`（缺省时退回 `Host` 别名本身）
    - `Port`（默认 22）
    - `User`（默认当前系统用户名或空）
    - `IdentityFile`（展开 `~` 为 `os.homedir()`，设置 `authType: 'key'`；多条时取第一条并在 `warnings` 提示）
    - `ProxyJump`：支持单跳或多跳逗号分隔（如 `ProxyJump bastion` 或 `ProxyJump user@jump1:2222,jump2`）：
      - 若跳板名匹配同一配置文件中的另一 `Host` 块，自动关联 `jumpExportKey`；
      - 若跳板是内联 `user@host:port` 未单独定义 `Host`，自动合成一个前置跳板候选并串接 `jumpExportKey`；
    - `LocalForward [bind_addr:]port host:hostport`、`RemoteForward [bind_addr:]port host:hostport`、`DynamicForward [bind_addr:]port`：解析为候选 `portForwards`；
    - 遇到 `ProxyCommand` / `Match` / `Include`：不执行任何外部命令；对 `Include` 仅支持在 `~/.ssh/` 目录内的相对安全文件（防路径穿越、防循环 Include、深度上限 2）或首版仅支持单文件并在 `warnings` 提示用户直接选择子文件；`ProxyCommand` 记录 warning “已忽略 ProxyCommand（安全策略不自动执行外部命令）”。
- 文件路径入口：
  - IPC 提供“快速读取默认 `~/.ssh/config`”与“通过系统文件选择器选择文件”两种方式，均为只读读取（上限 1 MB）。

---

## 5. IPC 协议与 Preload 扩展

### 5.1 新增 Invoke Channels（`src/shared/ipc.ts`）

| Channel | 方向 | 参数与返回 | 说明 |
| --- | --- | --- | --- |
| `portforward:list` | 渲染→主 | `(sessionId?: string)` → `{ rules: PortForwardRecord[]; states: PortForwardRuntimeState[] }` | 获取转发规则与实时运行状态 |
| `portforward:save` | 渲染→主 | `(input: PortForwardInput)` → `PortForwardRecord` | 新增或更新转发规则 |
| `portforward:delete` | 渲染→主 | `(id: string)` → `boolean` | 停止并删除规则 |
| `portforward:start` | 渲染→主 | `(id: string)` → `PortForwardRuntimeState` | 启动单条转发规则 |
| `portforward:stop` | 渲染→主 | `(id: string)` → `PortForwardRuntimeState` | 停止单条转发规则 |
| `session:exportJson` | 渲染→主 | `(sessionIds?: string[])` → `{ saved: boolean; filePath?: string; count: number; warnings: string[] }` | 弹系统保存框并写入脱敏 JSON |
| `session:importPreview` | 渲染→主 | `({ source: 'json' \| 'ssh-config'; useDefaultSshConfig?: boolean })` → `SessionImportPreview \| null` | 选文件（或读 `~/.ssh/config`）并解析预览 |
| `session:importCommit` | 渲染→主 | `(input: SessionImportCommitInput)` → `SessionImportResult` | 按勾选条目和冲突策略写入 SQLite |

### 5.2 新增 Push Events（`IPC_EVENTS`）

| Channel | 载荷 | 说明 |
| --- | --- | --- |
| `portforward:event:state` | `PortForwardRuntimeState` | 单条端口转发状态/流量变更推送 |

### 5.3 安全校验要点（`src/main/ipc/index.ts`）
- 所有新 channel 沿用现有 `isTrustedSender` 与白名单注册。
- `session:exportJson` / `session:importPreview` 的文件读写路径**全部由主进程 `dialog.showSaveDialog` / `dialog.showOpenDialog` 或主进程固定 `path.join(os.homedir(), '.ssh', 'config')` 产生**，绝不接受渲染进程传入任意磁盘路径读写文件。
- `session:list` / `session:save` 绝不返回 `proxy_secret_ciphertext` 或明文 `proxyPassword`，只返回 `hasProxySecret: boolean`。

---

## 6. 渲染进程 UI 与交互设计

沿用现有深色 Obsidian 主题样式和抽屉/弹窗体系，不引入多余依赖，补齐中英文 `i18n.ts`：

1. **会话表单增强（`SessionModal.tsx`）**：
   - 在 SSH 会话表单中新增可折叠/分组的**「高级网络（跳板机 / 代理）」**区域：
     - **跳板机下拉框**：列出当前所有其他 SSH 会话（自动排除自己，并过滤掉会形成环路的候选），显示 `无（直连）` 或目标跳板名称与 `host:port`。
     - **代理类型下拉框**：`无` / `HTTP CONNECT` / `SOCKS5`（当选择了跳板机时置灰并显示提示“已启用跳板机，将通过跳板链连接”）；选择代理后显示代理主机、代理端口、代理用户名、代理密码（编辑时留空保留原密码，并提供“清除已存代理密码”勾选）。
   - 会话列表项（左侧边栏）若配置了跳板机或代理，在副标题处显示紧凑徽标（如 `跳板` / `SOCKS5` / `HTTP`），一目了然。
2. **端口转发面板（新建 `src/renderer/src/components/PortForwardPanel.tsx`）**：
   - 在工作区顶部工具栏增加「端口转发」入口按钮（带活跃转发数量徽标，如 `转发 (2)`），点击展开右侧或底部抽屉面板（与 `EfficiencyPanel`/`MonitorPanel` 交互风格一致）。
   - 按当前活动会话过滤（也支持切换查看“全部会话”），列表展示：名称、类型标签（`-L` / `-R` / `-D`）、映射关系（例如 `127.0.0.1:13306 → 10.0.0.5:3306` 或 `SOCKS5 127.0.0.1:1080`）、运行状态、活跃连接数、收发字节数、开机/连后自启标记、启动/停止/编辑/删除按钮。
   - 新增/编辑规则表单支持切换 `local` / `remote` / `dynamic`；当 `bindHost` 填写非 `127.0.0.1`/`localhost`/`::1` 时展示黄色安全提示“绑定非回环地址将允许局域网/外部访问该转发端口”。
3. **会话导入导出弹窗（新建 `src/renderer/src/components/SessionTransferModal.tsx`）**：
   - 在左侧会话栏顶部新增「导入 / 导出」快捷入口按钮（不拥挤）。
   - **导出标签页**：一键导出全部或勾选会话为 JSON，明确提示“导出文件不包含任何密码、代理密码或私钥内容，可安全备份与迁移”。
   - **导入标签页**：提供三个按钮——「从 `~/.ssh/config` 导入」「选择 SSH Config 文件」「选择 JSON 文件」；解析后展示预览清单（全选/单选、展示主机/端口/跳板关系/端口转发数量、冲突标签与警告列表）、冲突处理策略单选（跳过 / 新建副本 / 覆盖配置），确认后执行导入并刷新会话列表。
4. **主机指纹确认弹窗增强（`App.tsx`）**：
   - `HostkeyRequest` 新增可选 `viaJump?: string` 字段，经跳板机连入首次主机时，在 TOFU 弹窗中清晰标明“正经由跳板机 `xxx` 连接”，避免用户误以为是跳板机本身或认错内网主机。

---

## 7. 文件清单与职责规划

### 新增文件
- `src/main/ssh/proxy.ts` — 零依赖 HTTP CONNECT & SOCKS5 客户端隧道
- `src/main/ssh/jump.ts` — 跳板链解析、防环与最大跳数校验纯函数
- `src/main/ssh/socks5Server.ts` — RFC 1928 动态端口转发 SOCKS5 本地服务端
- `src/main/ssh/portForward.ts` — `PortForwardManager`（L/R/D 生命周期、流量计数、断线清理）
- `src/main/store/portForwards.ts` — `port_forwards` 表 CRUD 与参数校验
- `src/main/store/sessionTransfer.ts` — JSON 脱敏导出导入 + `~/.ssh/config` 解析器
- `src/main/network/index.test.mjs` — M4-B 自动化单测与本机真实协议/mock SSH 集成测试
- `src/renderer/src/components/PortForwardPanel.tsx` — 端口转发管理面板
- `src/renderer/src/components/SessionTransferModal.tsx` — 会话导入导出弹窗

### 修改文件
- `src/main/store/db.ts` — 新增 Migration v4
- `src/main/store/sessions.ts` — 读写与校验跳板机/代理字段（含 `proxy_secret_ciphertext` 加解密与环检测）
- `src/main/ssh/pool.ts` — 支持跳板链 `forwardOut`、代理 `sock`、每跳独立 TOFU、父跳断开级联清理、`getJumpChainSummary`
- `src/main/index.ts` — 注入 `portForwardManager` 并在 `before-quit` 调用 `stopAll()`
- `src/main/ipc/index.ts` — 注册 `portforward:*` 与 `session:exportJson`/`importPreview`/`importCommit`
- `src/shared/ipc.ts` / `src/shared/types.ts` / `src/preload/index.ts` — 补齐类型、channel 与 preload API
- `src/renderer/src/components/SessionModal.tsx` — 增加跳板机与 SSH 代理表单
- `src/renderer/src/App.tsx` / `src/renderer/src/i18n.ts` / `src/main/i18n.ts` / `src/renderer/src/styles.css` — 接入端口转发面板、导入导出入口、跳板/代理徽标、TOFU 跳板提示与中英文文案
- `package.json` — 新增 `test:network` 并纳入 `npm run test`

---

## 8. 自动化测试与验证方案（`src/main/network/index.test.mjs`）

全部使用 Node 原生 `node:test` + `net` + `ssh2.Server`（本机回环 mock SSH 服务器，无需外网），至少覆盖以下核心用例：

1. **跳板链校验**：单跳、多级（3 跳）顺序解析正确；自环、双节点互环、3 节点环路均被拦截；超过 5 跳被拒绝；指向 RDP 会话被拒绝。
2. **SSH 代理隧道（真实本机 TCP mock 代理服务器）**：
   - HTTP CONNECT 无认证 + Basic 认证通过；CRLF 注入被拒绝；代理返回 407/403 明确报错；粘包（响应头后紧跟目标数据）不丢字节。
   - SOCKS5 无认证 + 用户名密码认证通过（含域名、IPv4 目标）；认证失败报错；连接拒绝报错；粘包不丢字节。
3. **端到端跳板机与代理直连（真实 `ssh2.Server` mock）**：
   - 本机启动 `bastion` + `target` 两个 mock SSH 服务器（使用不同主机密钥），验证经 `bastion.forwardOut` 连入 `target` 并执行 `exec` 成功；
   - 验证两跳各自独立触发主机指纹校验，目标指纹变化时硬阻断；
   - 验证断开 `bastion` 时 `target` 级联断开且无残留句柄。
4. **三类端口转发（真实本机 TCP + mock SSH Server）**：
   - Local `-L`：本机客户端连监听端口，数据经 `forwardOut` 抵达本机 echo 目标并原样返回，校验 `bytesIn`/`bytesOut` 与停止后端口释放。
   - Remote `-R`：触发 mock SSH 服务端回推 `tcp connection`，经 `PortForwardManager` 转发至本机 echo 服务并返回，停止后调用 `unforwardIn`。
   - Dynamic `-D`：SOCKS5 客户端连本机监听端口完成无认证握手与 `CONNECT`（域名 & IPv4），经 `forwardOut` 收发数据正常；不支持的 `UDP ASSOCIATE` 返回 `0x07`；所属会话断开后自动停止监听。
5. **会话导入导出**：
   - JSON 导出验证**不含任何明文密码、`ciphertext` 字段或私钥内容**，且正确转换 `jumpExportKey` 与 `portForwards`。
   - JSON 导入验证拓扑排序还原跳板关系、环路 JSON 被拒、三种冲突策略（`skip`/`duplicate`/`overwrite` 保留既有密文）均符合预期。
   - `~/.ssh/config` 解析验证：`Host *` 默认值继承、多别名拆分、`ProxyJump`（单跳 + 多跳 + 内联 `user@host:port`）、`IdentityFile` 波浪线展开、`LocalForward`/`RemoteForward`/`DynamicForward` 解析、通配符跳过与 `ProxyCommand` 忽略警告。

### 验收基线
- `pnpm run test` 全绿（含既有 63 项 + 新增 M4-B 网络测试全部通过）；
- `pnpm run typecheck`（Node + Web）零报错；
- `pnpm run build`（main + preload + renderer）零报错；
- 真实 Electron 窗口端到端冒烟验证无运行时异常，并同步更新 `docs/DESIGN.md`、`docs/README.md` 索引。

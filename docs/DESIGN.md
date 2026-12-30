# 远程终端客户端设计文档

> 总体设计 v2.0（2026-12-26） · 功能进展更新于 2026-12-30
>
> 本地工作区已有 M0 至 M5 的主要功能、主题和密度、工作区恢复、全局查找、发送与关闭保护、Agent 任务记录及工作台交互改版。RDP 已验证系统客户端启动，真实登录、显示和共享效果仍待验证。安装升级、卸载和签名继续由 M6 单独跟踪。
>
> [终端光标与回滚行数](M5.5_E_TERMINAL_PREFERENCES_DESIGN.md)及[SFTP 目录书签与本地配对](M5.5_F_SFTP_BOOKMARKS_DESIGN.md)已实现。删除跳板会让直接和间接依赖该跳板的旧书签失效。
>
> 适用范围：Windows 优先，后续可扩展到 macOS/Linux

## 1. 背景与目标

做一个类似 FinalShell 与 Xshell 结合体的终端工具，用于日常管理 Linux/Windows 服务器：

- 以会话管理为中心，支持分组、标签、分屏、搜索、导入导出。
- 以 SSH 为主协议，覆盖终端、SFTP、监控、跳板机、端口转发、同步输入、快捷命令、日志。
- RDP 采用最稳的方式：调用 Windows 自带的 `mstsc.exe`。
- 原则：**每一项选择最成熟、最稳定的官方主流方案**，不写自研协议栈、不 fork 第三方库、不追新特性。

### 1.1 首版范围（全量，按里程碑推进）

| 能力 | 首版是否包含 | 说明 |
| --- | --- | --- |
| 会话树/分组/搜索 | 是 | 支持导入 `~/.ssh/config`、JSON 导入导出 |
| SSH 终端 | 是 | 多标签、分屏、搜索、复制粘贴、主题字体、日志 |
| SFTP 文件管理 | 是 | 双栏、拖拽、跟随终端目录、传输队列、远程编辑 |
| 实时监控 | 是 | CPU/内存/磁盘/网络，进程列表，无需远端安装插件 |
| 跳板机 | 是 | 基于 ssh2 的连接链 |
| 端口转发 | 是 | 本地/远程/动态（SOCKS） |
| 同步输入、快捷命令 | 是 | 多标签同步发送；命令模板 |
| RDP | 是 | 外部启动 `mstsc.exe`，不内嵌 |
| AI Agent 运维助手 | 是 | Agent-first：OpenAI 兼容第三方中转，只读自动、写操作审批、高危强制确认、全程审计 |
| 后量子 SSH 密钥交换 | 否 | 使用官方 ssh2 默认算法，界面展示协商结果 |
| 云同步、手机端、Telnet/串口 | 否 | 后续按需再评估 |

### 1.2 明确的非目标

- 不内嵌 RDP ActiveX（`mstscax.dll`），第一版不做。
- 不自研 SSH/SFTP/RDP 协议，不 fork ssh2。
- 不在第一版实现跨平台构建，先保证 Windows 质量。

## 2. 技术选型

| 层 | 选型 | 理由 |
| --- | --- | --- |
| 桌面容器 | Electron 45 + electron-vite | 生态最成熟，VS Code/Tabby/electerm 都在用；本地环境已有 Node 22 与 pnpm |
| 界面 | React 19 + TypeScript | 生态成熟，参考实现多 |
| 终端渲染 | `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-webgl` + `@xterm/addon-search` | 事实标准，WebGL 渲染器吞吐足够 |
| SSH/SFTP | 官方 `ssh2`（mscdex 维护） | 几乎所有 Electron SSH 客户端都用它；支持 shell、exec、sftp、forwardOut、代理 |
| 本地存储 | SQLite（Electron 内置 Node 24 的 `node:sqlite`，`DatabaseSync`） | 本地会话与配置持久化；无需原生模块编译（本机无 VS 编译工具链） |
| 凭据加密 | Electron `safeStorage`（Windows 即 DPAPI） | 不自己造加密；加密后的密文存 SQLite |
| RDP | 外部进程 `mstsc.exe` | 微软原版行为，零协议代码，最稳 |
| 打包 | electron-builder（NSIS） | 标准方案，后续再配置自动更新 |
| AI 接入 | 主进程 `fetch` + 手写 SSE 解析，OpenAI 兼容协议 | 第三方中转统一为 `baseUrl + apiKey + model`；Key 不出主进程，不放开渲染层网络权限 |

### 2.1 ssh2 版本说明

- 上游 `ssh2` 于 2026-12-18 发布 v2.0.0；1.17.0 为长期稳定版本。
- 上游尚未合并后量子密钥交换补丁；社区替代包（`@zukhruf/ssh`、`@tenkaicloud/ssh` 等）各有兼容性或平台限制（后者无 Windows 预编译且要求 Node 24），不采用。
- **M0 实测决定**：优先官方 v2.0.0，如遇兼容问题退回 1.17.0。连接信息面板展示实际协商的 kex/cipher，不承诺后量子。

## 3. 总体架构

```mermaid
flowchart LR
  subgraph R["渲染进程 Renderer（React + xterm.js）"]
    UI["会话树 / 标签分屏 / SFTP 面板 / 监控图表 / 设置"]
    TERM["xterm.js 实例（WebGL 渲染器）"]
  end
  subgraph P["预加载 Preload"]
    API["预定义的 type-safe IPC API"]
  end
  subgraph M["主进程 Main（Node.js）"]
    ROUTER["IPC 路由（白名单校验）"]
    SSHMGR["SSH 连接池 / 会话管理"]
    SFTP["SFTP 服务"]
    MON["监控采集器（读 /proc）"]
    VAULT["凭据保险箱（safeStorage）"]
    DB[("SQLite")]
    RDP["RDP 启动器（mstsc.exe）"]
  end
  R <--> API
  API <--> ROUTER
  ROUTER --> SSHMGR
  ROUTER --> SFTP
  ROUTER --> MON
  ROUTER --> VAULT
  ROUTER --> DB
  ROUTER --> RDP
  SSHMGR -. "SSH2 / TCP" .-> HOST[("远程主机")]
```

### 3.1 安全设置

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
- 渲染进程只能通过 preload 暴露的固定 API 通信；主进程对每个 channel 做参数校验，不暴露任意 shell/文件操作。
- 启用 CSP，禁止加载远程内容；外部链接走系统浏览器。
- 凭据只在主进程解密，渲染进程永远拿不到明文密码（只在用户输入时短暂经过 IPC）。
- 主机指纹采用 TOFU：首次连接弹窗确认并保存指纹，指纹变化时硬阻断并提示。

### 3.2 目录结构（计划）

```text
remote/
├─ electron/
│  ├─ main/
│  │  ├─ index.ts            # 应用入口、窗口创建
│  │  ├─ ipc/                # IPC channel 注册与校验
│  │  ├─ ssh/                # 连接池、会话、跳板机、端口转发
│  │  ├─ sftp/               # 文件操作与传输队列
│  │  ├─ monitor/            # /proc 采集与解析
│  │  ├─ rdp/                # mstsc.exe 启动
│  │  ├─ store/              # SQLite、safeStorage 封装
│  │  └─ security/           # known_hosts、路径校验
│  └─ preload/
│     └─ index.ts            # contextBridge API
├─ src/                      # 渲染进程 React 代码
│  ├─ components/            # 通用组件
│  ├─ features/              # sessions、terminal、sftp、monitor、settings、rdp
│  ├─ terminal/              # xterm 封装、流控、主题
│  └─ stores/                # 界面状态
├─ shared/                   # 主/渲染共享的类型与 IPC 协议
├─ docs/                     # 文档与本设计
└─ resources/                # 图标、主题
```

## 4. 核心设计

### 4.1 连接与会话模型

- 一条逻辑连接 = 一条 `ssh2.Client`（跳板机场景下为多条串接），终端、SFTP、监控复用同一连接的不同 channel。
- 用引用计数：一个会话被终端/SFTP/监控共享，全部释放后才断开。
- 断线策略：保留标签与滚动缓冲，标记"已断开"，提供手动重连；不自动反复重连。

### 4.2 终端与流控

- xterm.js 使用 WebGL 渲染器；加载失败时自动回退 DOM/Canvas。
- 数据不逐字符跨 IPC：主进程按块（约 64KB）发送，渲染进程按约 16ms 批量写入 `term.write`。
- 流控采用 xterm.js 官方指南的水位线方案：高水位约 500KB 暂停主进程读取，低水位约 100KB 恢复；以 `write` 回调记账。
- 窗口 `webPreferences.backgroundThrottling: false`，避免后台标签冻结渲染；切走标签时仍接收数据但不做无意义重绘优化。
- 终端能力：复制粘贴、搜索（addon-search）、可配置字体/字号/行高、光标形状与闪烁、新终端回滚行数（2,000–20,000 行，默认 10,000）、Obsidian 深色/浅色/跟随系统主题、标签分屏、多标签同步输入、日志记录（可选开关与路径）。光标与回滚偏好已在 M5.5-E 实现。

### 4.2.1 外观与文字（M5.5-A）

- 「设置 → 外观」分别调整界面文字和终端文字。界面文字大小为 12–18px，步进 1px，默认 13px；侧边栏、工具栏、弹窗与状态栏按原有文字层级同步缩放，不改变终端字符大小。
- 终端字体提供 Cascadia Mono、Consolas、JetBrains Mono、Fira Code、Sarasa Mono SC 和 Courier New 六个本机字体预设，默认 Cascadia Mono。未安装的字体会回退到可用等宽字体，不接受任意 CSS 字符串。
- 终端字号为 10–24px，步进 0.5px，默认 13.5px；行高为 1.0–1.8，步进 0.01，默认 1.24。更改自动保存，现有终端实时应用，新建终端直接使用；隐藏标签切回后重新适配尺寸，不重建 SSH 通道、不丢失滚动缓冲。
- 外观页提供实时文字预览和「恢复外观默认值」。恢复只重置上述四项，不影响语言、会话、凭据、日志、AI 或 MCP 设置。主进程拒绝非法类型、越界值、错误步进和未批准的字体；旧配置及损坏的单项使用安全默认值。
- 已验证目录版退出后由单文件便携版恢复设置，以及 900×600、1280×800、1440×900 中英文窗口的大字号布局。主题与界面密度已在 M5.5-B 实现，[工作区恢复](M5.5_C_WORKSPACE_AGENT_DESIGN.md)和快捷键查找也已具备。回滚行数与光标偏好见下方提案。

### 4.2.2 主题与界面密度（M5.5-B）

- 「设置 → 外观」新增主题模式（Obsidian 深色 / 浅色 / 跟随系统，默认深色）和界面密度（紧凑 / 标准 / 宽松，默认标准）。两项与界面字号、终端字体/字号/行高合为六项外观偏好，写入既有 settings 键值表，不升级数据库 schema。
- 主进程是唯一主题来源：`AppearanceController` 把保存的模式写入 `nativeTheme.themeSource`，以 `nativeTheme.shouldUseDarkColors` 解析实际主题并监听 `updated`。系统主题变化只更新内存快照（`preferences` / `resolvedTheme` / `revision`），不把 `system` 改写成固定模式，也不写数据库。
- 只读白名单通道 `appearance:getState` 与 `appearance:event:changed`；preload 额外通过 `additionalArguments` 读取启动快照，渲染入口在首次挂载前应用 `data-theme`、`data-density` 与 `--ui-font-size`。订阅先于读取，按 revision 丢弃旧响应；渲染器重载后重新读取最新快照。
- 完整外观补丁先全部校验再整体写入，任一字段非法不部分保存；非法枚举、任意样式字符串与未批准字体由主进程拒绝；旧配置缺新字段或单项损坏时仅该项回退默认值。「恢复外观默认值」只重置六项外观。
- 视觉令牌全部收敛为语义 CSS 变量，按 `:root[data-theme='light']` 覆盖根背景、主/抬升表面、终端、输入、边框、文字、强调、状态色、会话命名色与图表角色色；`color-scheme` 随主题切换，主要表面、悬停/选中、表单、弹窗、抽屉、Markdown/Agent、监控图表与风险徽标都消费变量，不再写死颜色。
- 终端与搜索共用 `src/shared/appearanceTheme.ts` 的色板数据：深色保持 Obsidian 色板，浅色使用独立 16 色 ANSI 与光标/选区色；搜索装饰背景为 `#RRGGBB`（深色 `#473b24`/`#164d68`，浅色 `#fff0bd`/`#cde8f7`）。主题变化只更新 `term.options.theme` 并重跑当前查询刷新装饰，不清空缓冲、不销毁 WebGL/搜索插件、不重开 SSH，也不调用 `clearDecorations()` 丢失选区。
- 密度通过 `--tool-btn-height` / `--tab-height` / `--pane-bar-height` / `--row-height` / `--space-*` 统一控制控件最小高度与间距，不使用 zoom/transform，不改字号、终端尺寸、侧栏宽度与分屏比例；抽屉在小窗口与大字号下有最大高度与内部滚动，保留终端可视区域。终端只在真实 cols/rows 变化时发送 PTY resize。
- 原生窗口背景色与窗口内控件随主题更新；不修改 Windows 全局主题，不声称改变系统标题栏或外部 `mstsc` 窗口颜色。
- 外观页终端预览随实际主题显示，包含 16 色 ANSI 与搜索高亮色样并标注为静态示例；「跟随系统」时显示“当前使用：深色/浅色”。保存失败保留原设置与预览并显示具体原因。

### 4.2.3 光标与回滚行数（M5.5-E 已实现）

- 「设置 → 外观」在终端文字之后增加「光标与回滚」分组：光标形状（竖线 / 方块 / 下划线，默认竖线）、闪烁（默认开启）、新终端回滚行数（2,000 / 5,000 / 10,000 / 20,000，默认 10,000），存入既有 settings 表，不升级数据库 schema。
- 光标形状与闪烁写入后立即应用到所有现存终端；回滚行数只在创建 xterm 实例时读取，修改默认值不截断正在查看或搜索的输出，重连同一窗格也保留原上限。恢复布局的待连接窗格在手动连接、首次创建实例时读取最新值。
- 「恢复本组默认值」只重置本组三项，「恢复外观默认值」仍只重置原六项；两处都不清空终端输出。终端预览使用合成光标展示当前形状与闪烁状态，系统开启“减少动态效果”时示例静止。
- 终端「连接与渲染信息」显示本窗格上限和当前新终端默认值；外观页在存在上限不同的已打开终端时显示差异数量。
- 验证：`test:appearance` 20 项、`test:terminal` 16 项、`test:workflow` 25 项通过；隔离 Electron 窗口 28 项检查通过（恢复持久化值、实时预览、实时更新光标不重建终端、差异提示、两类重置互不影响、重载后一致）。详见[设置草图、资源估算与验收](M5.5_E_TERMINAL_PREFERENCES_DESIGN.md)。

### 4.3 SFTP 文件管理

- 当前已实现（M2 首切片）：底部可调高度文件抽屉内左右双栏（本地 / 远端），支持路径跳转、上一级、刷新、隐藏文件开关、多选与跨栏拖拽；上传/下载走主进程有界并发队列（32KB 分块、4 路流水线、全局 2 个并发任务），单文件先写临时 `.part` 再原子重命名；支持取消、失败重试、清空已完成、进度/速度/ETA 与覆盖冲突（询问 / 覆盖 / 跳过 / 重命名，含“全部应用”）；连接断开时在途任务标记失败并清理临时文件。
- 当前已实现（M2 第二切片）：主进程解析终端输出中的 OSC 7（`file://host/path`，支持 BEL 与 ST 结束符、跨分片缓冲、URL 解码）并广播 `terminal:event:cwd`，SFTP 抽屉“跟随终端目录”开关默认开启（可关闭，保留手动跳转与刷新）；远端右键菜单与工具栏支持新建目录、重命名（不覆盖已有目标）、删除（文件 unlink、目录递归删除，禁止删除根目录）；双击远端文件打开远程编辑器，解析 UTF-8（含 BOM）并按合法性回退 GBK，记录换行风格 LF/CRLF，保存走临时 `.part` + 原子重命名，保存前比对本远端 size 与 mtime（秒级）不一致则阻断并提供“强制覆盖 / 重新加载”。
- 路径安全：远端 POSIX 路径规范化并校验越界，本地 Windows 非法字符与保留名清洗；重命名采用 ` (n)` 递增；文件名不拼接进 shell 命令；拖拽上传通过 preload `webUtils.getPathForFile` 获取本地路径。

### 4.3.1 目录书签与本地配对（M5.5-F 已实现）

- 本机 SQLite 迁移 v8 新增 `sftp_bookmarks` 表（随会话 `ON DELETE CASCADE`），按 SSH 会话保存名称、远端实际路径、可选本地目录、版本与目标指纹（协议 / 主机 / 端口 / 用户名 / 跳板）；每个会话上限 100 条，按名称稳定排序。
- 文件面板工具栏提供「书签」浮层：保存当前已成功列出的远端目录，可选「同时记住当前本地目录」；筛选、打开远端 / 打开两侧、改名、改用当前本地目录、取消配对、用当前远端目录替换与移除。左侧会话菜单提供「管理目录书签」离线入口，只读写本机书签，不连接主机、不切换 SFTP 所属会话、不展开文件区。
- 打开书签只借用已连接的 SSH 连接（`retainConnected` + 现有 SFTP 通道），主进程先校验版本与目标指纹，再读取两侧目录并核对解析后的实际路径；任一侧失败或期间断线时两侧路径、选择与返回记录均保持不变，并提示原因与「仅打开远端」/重试。成功后每侧最多新增一条返回记录；原来开启“跟随终端目录”时只暂停当前会话的跟随并显示「已暂停跟随 · 恢复」，失败或取消不改变跟随状态。
- 主机 / 端口 / 用户名 / 跳板变化或会话改为 RDP 时旧书签标记为“目标已变更”并拒绝打开，需在新目标成功浏览后显式重新绑定或替换；会话改名与移组保留书签，复制与导入的新会话从空列表开始。删除会话前提示将同时清理的书签数量。
- 书签不进入会话导出、工作区恢复、命令历史、模型上下文或 MCP，不保存文件清单、文件内容、凭据或传输授权。
- 验证：新增 `test:bookmarks` 8 项（隔离、重名与满额、陈旧目标、版本、级联删除、迁移幂等）通过；`test:workflow` 25 项含 `withExistingChannel` 不隐式重连与引用释放通过；隔离 Electron 窗口 28/28 通过（保存配对、打开两侧、返回栈、本地失败不半边切换、仅打开远端、离线管理、筛选、重载持久化、删除确认与级联清理）。详见[书签交互、目标变化与验收](M5.5_F_SFTP_BOOKMARKS_DESIGN.md)。

### 4.4 服务器监控

- 复用 SSH 连接执行只读命令，读取 `/proc/stat`、`/proc/meminfo`、`/proc/diskstats`、`/proc/net/dev`、`df`、`ps`。
- 采集间隔默认 2 秒；仅当监控面板可见时采集，减少请求。
- 图表保存在渲染端环形缓冲，不落库。
- 明确限制：仅 Linux 有完整数据；其他系统显示"不支持/部分支持"。

### 4.5 跳板机与端口转发

- 跳板机：基于 ssh2 的 `forwardOut` 建立到下一跳的 TCP 流，再在其上创建新的 `ssh2.Client`；支持单级起步，接口留多级扩展。
- 端口转发：本地转发、远程转发、动态 SOCKS5；随所属连接生命周期启停，界面列出规则与状态。
- 代理：SOCKS5/HTTP CONNECT 通过 ssh2 的连接选项配置。

### 4.6 RDP

- 会话类型 `rdp`，字段：主机、端口（默认 3389）、可选用户名（允许留空/普通用户名/`域\用户`/`用户@域`）与 `rdpOptions`（显示模式、多屏、固定分辨率、剪贴板、指定盘符、声音、性能预设）；主进程在保存/导入/启动三个入口共用校验与规范化（`src/shared/rdp.ts`）。
- **不保存 RDP 密码**，不使用 `cmdkey`，不修改用户 `Default.rdp`；用户名只用于 `username:s:` 预填，系统窗口仍可能要求登录。
- 启动只传 `sessionId`。主进程读取最新非密会话，在受控临时目录中生成随机命名的 UTF-16LE BOM `.rdp` 文件，以独立参数调用系统 `mstsc.exe`（文件 + `/v:<目标>`，不经 shell）。进程关闭或读取宽限期结束后清理临时文件，下次启动只清理本应用过期的残留文件。
- 已选盘符时，主进程通过系统弹窗列出目标地址、端口和盘符，默认取消。取消不创建文件、不启动、不写最近使用；「仅此次不共享」临时关闭驱动器和剪贴板，不改保存值。确认期间启动配置变化需重新确认。修改地址或端口会清空共享选项，保存新目标后可重新开启。
- 状态只表示“已启动系统客户端”，不声称登录成功；RDP 条目显示「外部打开」，不参与「仅已连接」筛选。
- 便携版已用本机回环地址验证系统确认弹窗、启动文件、`/v` 目标、`mstsc.exe` 可见窗口和退出清理。已核对中文用户名及 1700×900 写入文件，但没有验证系统是否实际预填用户名、登录成功或远端应用显示和共享配置。

### 4.6.1 会话管理工作台（M5-B）

- SQLite v6 一次迁移新增 `session_groups` 与 `sessions` 的 `group_id`/`sort_order`/`is_favorite`/`last_used_at`/`note`/`tags_json`/`color`/`rdp_options_json`，旧行按原 `created_at` 与物理顺序回填排序；迁移事务失败整体回滚。
- 侧栏改为分组树：搜索与筛选（协议/仅已连接）→ 我的收藏 → 最近使用 → 用户分组 → 未分组；支持最多 8 层分组、同级重名检查、组间移动/排序、删组时直接会话按序并入未分组且子组上移（重名冲突整体回滚，不删除/断开会话）。
- 会话支持同组/跨组拖拽、菜单上移/下移/移至分组、收藏（窄接口）、最近使用（仅主进程成功路径写入）、备注（2000 字符）、最多 12 个标签、内置命名色板；复制会话配置打开预填新表单，不继承密码/授权/最近使用/本地共享。
- 所有入口共用按协议右键菜单（SSH 分屏/SFTP/监控/转发/断开；RDP 启动/编辑显示配置），跨主机动作显式绑定被点击的 `sessionId`，B 未连接/失败/切换会话时取消挂起动作；端口转发管理不因打开面板而启动转发。
- 首页移除旧 M1 文案与按创建顺序取前 6 项，展示收藏、最近使用（去重）和快速新建/导入入口；折叠状态仅保存本机分组 ID 与虚拟区状态，搜索中临时展开、清空后恢复。
- JSON 导出仍为 `schemaVersion: 1`，可选扩展 `groupPath`/`groupOrder`/收藏/标签/颜色/可移植 RDP 选项，备注需显式勾选且默认不导出；不导出密码、密文、密钥内容、令牌、MCP 授权、最近使用或本地共享授权。导入按路径逐层复用/创建分组，保留相对顺序与跳板映射，禁止跨协议自动覆盖与可能继承凭据/授权的身份变更覆盖，同名歧义不自动选中，返回创建/更新/跳过/失败/分组/转发计数。
- 新版 JSON 的 `groupPath: []` 只匹配未分组，旧文件省略路径时按名称匹配。覆盖目标须唯一、同协议且与预览一致；新出现的同名目标不覆盖。勾选的会话依赖未选中、歧义或导入失败的跳板时，该会话报失败，不擅自改为直连。
- Exec 和 Agent 初次打开优先选中活动 SSH 会话。刷新列表保留手选目标，空闲时随活动会话切换。执行或等待审批时锁定目标，目标失效后须重新选择。Agent 只读所属会话的终端输出，切换主机时清空旧主机的对话视图。
- `test:m5` 21 项和新版便携版 70 项隔离检查通过。覆盖 900×600、1280×800、1440×900 三种窗口中的分屏操作、手选主机执行、终端输出隔离、托盘及重启恢复。旧版 39 项检查另覆盖拖拽、搜索折叠恢复和连接中切换。

### 4.7 AI Agent

- 方向为 **Agent-first**：只有一个 Agent 运行时，“只分析不执行”是关闭工具执行的开关，不单独维护 Ask 实现。
- Provider 支持 **OpenAI Chat Completions / OpenAI Responses / Anthropic Messages** 三协议（`apiProtocol` + `baseUrl + apiKey + model + 上下文长度 + 是否支持工具调用 + 流式开关 + 自定义请求头 + 系统/直连/自定义代理`），支持第三方中转；请求与 SSE 解析在主进程完成，API Key 用 `safeStorage` 加密存库且只在主进程解密，渲染层只拿到 `hasKey`。
- Agent 循环：系统提示 + 当前会话上下文 + 工具列表 → 模型返回 `tool_calls` → 工具名校验与参数 schema 校验 → 风险分级与审批 → 执行 → 截断/脱敏后回填结果 → 直到给出结论、达到步数/时间上限或被用户停止。
- SSH 执行层：默认使用独立 `exec` channel，不往用户交互式 shell 盲打；结果包含 `exitCode`、`stdout`、`stderr`、`truncated`、`timedOut`、`cancelled`；单次输出设上限并支持分页读取；独立 channel 不继承交互式 shell 的 cwd 与环境，Agent 自行维护 cwd 并安全转义；交互式命令（vim/top/sudo 密码等）不自动执行。
- 第一版工具集：`exec_command`、`read_terminal_output`、`list_dir`、`read_file`、`update_plan`、`ask_user`；写文件、传输、删除、端口转发放到后续阶段。
- 审批策略默认“智能审批”：只读诊断命令自动执行，写操作/服务变更/包管理/权限修改/删除/重定向/管道到 shell/`sudo` 一律审批；高危命令（`rm -rf`、`mkfs`、`dd`、`shutdown`、`reboot`、`systemctl stop sshd`、`curl | sh` 等）强制逐条确认。风险等级取模型自评与本地规则的较高值。
- 审批请求绑定 `runId + toolCallId + 参数 hash`，执行前再次校验连接与参数；同一会话同时只允许一个 run 执行命令；取消时中止 LLM 请求并关闭当前 channel，结果标记“已取消/结果未知”，不自动重试有副作用的命令；连接断开时直接失败并提示重连，不自动续跑。
- 工具输出、远程日志与文件内容视为不可信数据，不作为指令执行；发送模型前做启发式脱敏（密码、token、私钥、`Authorization` 等）并提供关闭历史记录的选项，同时向用户说明数据会发往第三方中转。
- 审计记录时间、主机、来源、命令、审批方式与结果摘要；重启后未完成的 run 标记“已中断”，不自动续跑。
- 模型不支持工具调用时明确提示，不通过正则从自然语言中提取命令自动执行。
- 多步任务支持计划（pending/in_progress/done/blocked）；上下文超过预算时压缩旧轮次，保留当前计划、未完成工具调用和最近错误；不默认发送整个终端 scrollback。
- 后续可把同一套工具注册表与权限模型暴露为 MCP server，供 Claude Code、Codex 等外部 Agent 使用，不另写权限逻辑。
- M1.6 已实现（2026-12-24）：
  - 计划视图：`update_plan` 驱动的步骤列表在 Agent 面板中展示（可折叠、进度统计“已完成 n / 共 m 步”、四态徽标）。
  - 工具输出分页：`exec_command`/`list_dir`/`read_file` 输出超过 8000 字符时自动分页并返回 `output_id`，模型用新工具 `read_output(output_id, page)` 逐页读取；Agent 面板输出折叠区支持“加载更多”。run 结束即释放分页缓存。
  - 上下文压缩：`compressContext` 在总字符超过 `contextLimit * 3` 时从最旧消息开始裁剪到 80% 预算，保证不拆散 assistant tool_calls 与其 tool 结果，也不以孤立 tool 消息开头；保留系统提示、原始目标与当前计划摘要，并附“已压缩 N 条较早消息”标记。
  - SFTP 读写工具：新增 `write_file(path, content, encoding?, create_only?)`（UTF-8/GBK，临时 `.part` + 原子重命名，写文件全部审批）；敏感路径（`/etc`、`/root/.ssh`、`authorized_keys`、系统二进制目录、`/var/lib`、cron/spool 等）由 `isSensitivePath` 判定为高危，审批请求带 `sensitive: true`，渲染端必须勾选“我已确认要写入该敏感路径”且主进程校验 `sensitiveConfirmed === true` 才放行。
  - 失败修复建议：工具失败与命令非零退出时生成 `suggestion`（权限/路径不存在/连接断开/超时/文件过大/JSON 非法/未知工具/目标已存在等），同时写回给模型与工具卡片“修复建议”。
  - M1.5 遗留：`ai_conversations`/`ai_messages` 已接入（每会话自动续写最新对话，重开面板加载历史、可清空；新 run 会带最近历史轮次）；`read_terminal_output` 改走 `readCleanBuffer`，剥离 CSI/OSC/DCS 等转义序列与 OSC 7。
- M1.8 已实现（2026-12-25）：
  - SQLite 迁移 v3：`ai_providers` 增量新增 `api_protocol`（默认 `openai-completions`）、`stream`（默认 1）、`custom_headers`（默认 `{}`）、`proxy_mode`（默认 `system`）、`proxy_url`（默认空）；旧数据自动获得安全默认值；`AppSettings` 新增 `aiSaveHistory`（默认 `true`）。
  - Provider 校验与代理传输：三协议 URL 规范化（空路径补 `/v1`、已有路径保留、兜底剥离 `/chat/completions` `/responses` `/messages` 重复后缀、禁止 URL 内凭据）；`customHeaders` 上限 20 条、名称/值合法性校验并禁止覆盖 `Host`/`Content-Length`/`Transfer-Encoding`/`Connection`/`Authorization`/`x-api-key`/`Proxy-Authorization`；`proxyMode(system/direct/custom)` 与 `proxyUrl(http/https/socks5/socks5h)` 校验（拒绝空白、换行、空字符与分号注入）。`src/main/ai/http.ts` 基于 Electron `net.fetch` 与 `session.fromPartition` 实现系统代理/直连/自定义代理（按代理地址哈希缓存无持久化分区，上限 16），`localhost`/`127.0.0.1`/`[::1]` 强制直连；`llm.ts` 通过 `fetchImpl` 依赖注入保持纯 Node 可单测。
  - 三协议适配与思考链：`llm.ts` 支持 `openai-completions`（`/chat/completions`）、`openai-responses`（`/responses`，纯函数 `buildOpenAiResponsesBody` 生成 `instructions`/`input`/扁平 `tools`）、`anthropic-messages`（`/messages`，纯函数 `buildAnthropicMessagesBody` 合并相邻同角色消息与 `tool_result`）的流式 SSE 与非流式解析，统一解析 `reasoning_content`/`reasoning`/`reasoning_summary_text`/`thinking` 并通过 `onReasoningDelta` 推送；`testProviderConnection` 同样支持三协议 + 自定义头 + 代理。
  - 只读监控工具 `get_monitor_snapshot`：`low` 风险自动执行、`analyzeOnly` 模式放行、纳入连接校验与 `<untrusted_remote_output>` 不可信输出封装，由 `main/index.ts` 注入 `MonitorManager`（缓存快照 ≤ 5 秒直接复用，否则刷新一次），输出系统/采样状态/CPU/负载/内存 Swap/磁盘网络速率/挂载点使用率与 Top 10 进程结构化摘要。
  - 多对话与隐私开关：`history.ts` 支持按 `sessionId` 列出/新建/删除对话、`ensureConversation` 续写指定对话并在空标题时填充首条 prompt、`ai_messages.reasoning_content` 读写；新增 IPC `ai:conversations`/`ai:conversationCreate`/`ai:conversationDelete`，`ai:history` 支持指定 `conversationId`；`aiSaveHistory=false` 时跳过对话/消息落盘但 `ai_audit_log` 照常记录。
  - 前端体验：新增零依赖安全 `MarkdownView`（纯 React 节点，不使用 `dangerouslySetInnerHTML`；支持代码块/标题/列表/引用/粗体/行内代码，代码块带复制与填入终端按钮）；Agent 面板补齐协议/流式/代理/自定义请求头表单、同会话对话切换/新建/删除、思考链默认折叠、Markdown 回复与外部草稿注入；终端标题栏新增「AI 诊断」按钮与 `Ctrl+Shift+A`（有选中携带选中内容，无选中填入读取最近输出提示，不破坏原有右键复制/粘贴）；设置弹窗新增“保存 AI 对话历史（审计日志不受影响）”开关；补齐中英文 i18n。
  - 单测：`src/main/ai/index.test.mjs` 在保留原有 19 项安全单测全部通过的基础上，新增 10 项覆盖三协议构造/流式与非流式解析、思考链、URL/自定义头/代理校验与回环直连判断、`get_monitor_snapshot` 策略/摘要/不可信包裹、多对话与隐私开关（共 29 项全部通过）。
- 界面设置（2026-12-24）：
  - 中英文切换：`settings` 表持久化 `language`（`zh`/`en`）；渲染端 `i18n.ts` 以中文原文为键做逐条英文映射，所有组件通过 `useLanguage()` 响应切换；主进程 `i18n.ts` 的 `tr()` 按同一策略翻译 IPC 错误、SSH/SFTP 事件消息与风险/审批理由，`ai:*` 系统提示词随语言切换；原生应用菜单由 `src/main/menu.ts` 自定义并随语言重建，托盘菜单同步刷新。
  - 关闭行为：点击窗口 × 时默认弹出选择框（“最小化到托盘 / 退出程序 / 取消”，可勾选“记住我的选择”）；`settings.closeAction` 支持 `ask`（默认）/`tray`（拦截 close → 隐藏并常驻系统托盘）/`exit`（直接退出）；托盘图标内嵌于 `src/main/trayIcon.ts`，菜单“显示主窗口 / 退出”，单击/双击托盘恢复窗口；退出时销毁托盘并释放连接与数据库。
- 当前已实现（M1.5 第一、第二切片，2026-12-24）：
  - SQLite 迁移 v2：新增 `ai_providers`（API Key 走 safeStorage 密文列 `api_key_ciphertext`）、`ai_conversations`、`ai_messages`、`ai_runs`、`ai_audit_log`；启动时把上次进程遗留的 `running` 运行标记为 `interrupted`（不续跑）。
  - Provider 存储 `src/main/ai/providers.ts`：Base URL 仅允许 `https://`，仅本机 `localhost`/`127.0.0.1` 放行 `http://`；自动补 `/v1`；禁止 URL 内凭据；Key 只在主进程解密，渲染层只拿 `hasKey`；支持测试连接。
  - OpenAI 兼容客户端 `src/main/ai/llm.ts`：主进程 `fetch` + 手写 SSE 解析，按 index 聚合流式 `tool_calls`（支持分片参数），非流式响应兼容，取消中止请求，120 秒单请求超时。
  - 工具注册表 `src/main/ai/tools.ts`：`exec_command`（独立 exec channel，Agent 自维护 cwd，用单引号安全转义 `cd`）、`read_terminal_output`（复用 `terminalManager.readBuffer`）、`list_dir`、`read_file`（2MB/256KB 上限，UTF-8/GBK 自动解码）、`update_plan`、`ask_user`；未知工具与非法 JSON 参数直接拒绝，不 fallback 到 shell。
  - 风险与审批 `src/main/ai/risk.ts`：本地规则 + 模型自评（`model_risk`）取较高风险；只读自动、写操作/服务变更/包管理/权限/删除/重定向/管道到 shell/`sudo` 审批、高危逐条确认；“只分析不执行”模式下除只读工具外全部走策略拒绝；发送模型前对私钥、`Authorization`/`Cookie`、password/token/api_key、Bearer、常见 Key 前缀、`user:pass@` 做启发式脱敏。
  - 运行循环 `src/main/ai/runner.ts`：同一会话单 run（取消后立即释放占用）、12 步上限、5 分钟上限、审批绑定 `runId + toolCallId + argsHash`、断线/删会话自动中止、失败/取消/拒绝都写入 `ai_audit_log`；事件流 `ai:event:run` 推送 delta、工具卡片更新、审批/提问请求、计划与结束状态。
  - IPC/Preload 新增 `ai:providerList/providerSave/providerDelete/providerTest/runStart/runCancel/runList/runGet/approvalResolve/questionResolve/auditList` 与事件 `ai:event:run`。
  - 渲染端 `components/AgentPanel.tsx`：右侧 Agent 面板（工具栏“Agent”开关），包含 Provider 列表/新增/编辑/删除/测试连接、会话选择、流式对话、工具调用卡片（风险、审批方式、输出折叠）、执行计划、审批条（拒绝/允许执行）、提问条、Ctrl+Enter 发送、停止运行、“只分析不执行”开关与审计视图。

### 4.8 快捷命令与同步输入

- 快捷命令：名称、分组、命令文本、参数占位符（`{{p1}}` 之类）、是否自动回车；点击填入终端输入区或直接发送。
- 同步输入：按标签组启用，向组内所有活动终端发送同样的键盘输入；每个会话独立显示。
- 命令历史：汇总本客户端提交过的命令，最多保留最近 2000 条（本地文件/表），可搜索、复制、重发。

## 5. 数据模型（SQLite 草案）

| 表 | 主要字段 | 说明 |
| --- | --- | --- |
| `session_groups` | id, parent_id, name, sort_order | M5-B 分组树（父级引用同表，不级联删除子树） |
| `sessions` | id, group_id, name, type(ssh/rdp), host, port, username, auth_type, key_path, secret_ref, proxy_ref, jump_ref, tags, created_at, updated_at, sort_order, is_favorite, last_used_at, note, tags_json, color, rdp_options_json | 会话配置与 M5-B 元数据；不存明文密码 |
| `secrets` | id, kind, ciphertext, created_at | safeStorage 加密后的密文 |
| `known_hosts` | host_port, key_type, fingerprint, added_at | 主机指纹 |
| `quick_commands` | id, group, name, command, auto_enter, sort_order | 快捷命令 |
| `settings` | key, value | 界面与行为设置 |
| `command_history` | id, session_id, command, executed_at | 命令历史（可限制容量） |
| `ai_providers` | id, name, base_url, model, api_key_ciphertext, supports_tools, context_limit, created_at, updated_at | AI 中转配置；Key 加密存储，导出不含密文 |
| `ai_conversations` | id, session_id, title, created_at, updated_at | AI 对话，可按会话隔离 |
| `ai_messages` | id, conversation_id, role, content, reasoning_content, created_at | 对话历史（可选关闭记录） |
| `ai_audit_log` | id, run_id, session_id, tool_name, command, risk_level, approval, result_summary, created_at | Agent 工具调用与审批审计 |

具体 schema 在 M0 建库时落定，以迁移脚本管理版本；JSON 导出不包含 `secrets` 密文。

## 6. IPC 协议（草案）

命名空间化、白名单化，所有参数在主进程校验：

| 前缀 | 方向 | 内容 |
| --- | --- | --- |
| `session:*` | 双向 | 会话 CRUD、移动、收藏、分组 CRUD/移动、导入导出 |
| `ssh:*` | 双向 | 终端输入、输出流（事件）、调整窗口大小、协商信息 |
| `sftp:*` | 双向 | 列目录、选择本地路径、上传/下载、取消/重试/清空、冲突响应、传输队列与冲突事件（`sftp:event:transfer`、`sftp:event:conflict`）；重命名/删除/编辑保存待后续 |
| `monitor:*` | 双向 | 启动/停止采集、样本事件 |
| `rdp:launch` | 渲染→主 | 只接受 `sessionId`，由主进程确认共享并启动系统客户端，区分取消与已启动。 |
| `settings:*` | 双向 | 读取/保存设置 |
| `hostkey:*` | 主→渲染/响应 | 指纹确认与会话阻断 |
| `ai:*` | 双向 | Provider 配置、对话发送/取消、审批响应、工具结果；`ai:event` 事件流推送 delta、工具卡片、审批请求与完成状态 |
| `ai:approval` | 主→渲染/响应 | 审批请求与决定，绑定 runId + toolCallId + 参数 hash |
| `ai:history*` | 渲染→主 | 读取/清空某会话的 AI 对话历史 |
| `settings:*` | 双向 | `settings:get`/`settings:set`（language、closeAction、mcpEnabled、mcpPort）与 `settings:event:changed` 广播 |
| `mcp:*` | 双向/推送 | `mcp:getStatus`/`setConfig`/`getToken`/`regenerateToken`/`setGrant`/`revokeAllGrants` 与 `mcp:event:status` 广播 |

终端输出采用事件流并做节流合并，避免大输出打爆 IPC。

## 7. 安全基线

1. 主机指纹首次确认、变更硬阻断。
2. 密码/口令加密存储（safeStorage），渲染层不回显明文。
3. 远程输出触发的本地动作必须显式确认：终端链接点击、ZMODEM 接收、拖拽文件名执行。
4. 拖拽/粘贴文件名等数据不得直接拼接为 shell 命令。
5. SFTP 路径规范化与越界校验；导入文件视为不可信数据。
6. 不启用 `remote` 模块，不允许渲染层访问 Node API。
7. AI API Key 只在主进程解密，渲染层只拿 `hasKey`；请求前校验 baseUrl 仅允许 `https://`（本机调试可放行 `http://localhost`）。
8. Agent 工具调用必须经过本地白名单、参数 schema 校验与审批；未知工具直接报错，不 fallback 到 shell。
9. 命令风险规则只是交互层防护，不是安全沙箱；真正边界是 SSH 账号权限、审批与审计。
10. 发送给模型的终端输出/文件内容需脱敏并提示用户数据会经过第三方中转；工具输出视为数据而非指令，防止提示词注入。
11. 本机 MCP 服务仅监听 127.0.0.1 并校验严格 Bearer Token、非空 Origin 与 Host；首版仅开放 7 个只读工具，默认关闭，按 SSH 会话显式限时授权，凭据永不出主进程，所有调用写入审计日志。

## 8. 性能策略

- 终端：WebGL 渲染 + 16ms 批量写入 + 水位线背压；大输出不卡输入。
- IPC：主进程汇总后按块推送；不传大对象（返回字符串/二进制，避免 `contextBridge` 深拷贝大对象）。
- 监控：仅可见面板采集，间隔 2 秒；计算在主进程完成，渲染端只画图。
- SFTP：传输并行度受限（可配置），大文件分块；会话级并发复用。
- 启动：主窗口按需加载面板模块；数据库打开与迁移放到首屏之后。

## 9. 里程碑与验收

| 阶段 | 交付 | 验收标准 |
| --- | --- | --- |
| **M0 骨架** | electron-vite 工程、preload API、SQLite 初始化、safeStorage 封装、基础窗口与 IPC 白名单 | 应用可启动；能加密保存/读取一条会话配置；IPC 越权调用被拒绝 |
| **M1 终端** | SSH 连接、主机指纹确认、多标签、分屏、xterm WebGL、搜索、复制粘贴、流控 | 能稳定登录真实服务器，`vim`/`htop` 正常；大输出时输入不卡；指纹变化会阻断 |
| **M1.5 AI Agent 核心（已完成）** | Provider 配置与 v2 迁移、主进程 LLM/SSE、独立 exec channel、工具注册表（6 个）、风险策略、审批/提问状态机、审计日志、右侧 Agent 面板 | 只读命令自动执行；写操作弹审批且拒绝不执行；停止能中止请求与命令；超时/断线/输出过大明确标记失败或截断；未知工具与参数错误不执行；重启后未完成 run 标记已中断不续跑（已验收） |
| **M1.6 AI 扩展（已完成）** | 计划视图增强（折叠/进度/四态）、工具输出分页（`read_output`）、上下文压缩、SFTP `write_file` 工具（全审批 + 敏感路径二次确认）、失败修复建议；同时补齐 M1.5 遗留（对话历史持久化、终端输出剥离转义序列） | 多步任务可查看计划；大输出可分页；写文件全部审批；敏感路径二次确认（已验收） |
| **M1.8 AI 多协议与实战体验升级（已完成）** | SQLite v3 迁移、三协议适配与思考链、自定义头/代理校验与 Electron 代理传输、`get_monitor_snapshot` 只读监控工具、多对话与隐私开关、安全 Markdown/代码块填入终端/思考链折叠/终端 AI 诊断；`index.test.mjs` 扩展至 29 项 | 三协议流式/非流式与思考链单测通过；URL/头/代理校验与回环直连通过；监控工具只读放行且不可信包裹；多对话隔离与关闭历史保存不落聊天但审计照常；`pnpm run test` / `typecheck` / `build` 全绿（自动化验证通过） |
| **P0 打包 exe（已完成）** | electron-builder 26，`electron-builder.yml`，`build/icon.ico`，`npmRebuild: false` 跳过无 VS 工具的 cpu-features 编译，asarUnpack 拆出 ssh2/iconv-lite 等；产出 `dist/Remote Terminal-0.1.0-x64-setup.exe`（NSIS）与 `dist/Remote Terminal-0.1.0-x64-portable.exe` | 双击或安装后能启动；连 SSH 登录、SFTP 上传下载正常；重启后会话与指纹保留；卸载干净（已验收） |
| **M2 SFTP** | 首切片：双栏浏览、拖拽、传输队列、冲突处理、取消/重试；第二切片：OSC 7 跟随终端目录、远程编辑（冲突阻断、UTF-8/GBK）、删除/重命名/新建目录 | 上传下载正常（已验收）；编辑保存有冲突检查；路径越界被拒绝（已验收） |
| **M3 监控** | CPU/内存/磁盘/网络曲线、进程列表 | 连接后 2 秒内出数据，与 `top` 基本一致；非 Linux 显示明确提示 |
| **M4-A 效率（已完成）** | 快捷命令模板、命令历史防密码落盘、多标签/分屏同步输入、终端日志 | 同步输入生效、历史不入密码与脱敏、日志可启停（已验收） |
| **M4-B 高级网络与会话（已完成）** | SQLite v4、HTTP/SOCKS5 代理、多级跳板链与独立 TOFU、本地/远程/动态端口转发、JSON 脱敏导入导出与 `~/.ssh/config` 解析，`test:network` 15 项 | 经跳板机双跳 exec 成功、指纹变化硬阻断、上游断线级联清理；三类真实 TCP 转发与退出清理通过；JSON 导入导出三种冲突策略与 ssh config 解析通过；`pnpm run test` / `typecheck` / `build` 全绿（已验收） |
| **M4.5 AI 生态增强与受控只读 MCP Server（已完成）** | 内置 AI 注入 M4-B 网络拓扑上下文与 `list_port_forwards`、Agent 快捷诊断模板/按会话记忆 Provider/MCP 审计徽标；零依赖 `127.0.0.1` Streamable HTTP MCP 服务（SQLite v5 授权表、safeStorage 加密 Bearer Token、7 个只读工具、并发上限 4、全量审计）、设置弹窗 MCP 页签与底部运行徽标 | 外部 Agent（omp/Claude Code/Codex）经本地 Token 调用只读工具；无 Token/非法 Origin/Host 拦截；按 SSH 会话显式限时授权且未连接不自动发起连接；写/高危/敏感路径硬拒绝；测试覆盖安全拦截、双版本协议、授权过期/未连接、脱敏与审计、并发上限与端口释放；`pnpm run test` / `typecheck` / `build` 全绿（已验收） |
| **M5-A RDP 增强（已验证启动）** | RDP 会话选项、系统共享确认、临时文件及系统客户端启动 | 便携版已验证参数、窗口出现与文件清理；授权主机登录、用户名预填、显示及共享效果未验证。 |
| **M5-B 会话管理工作台（已验证）** | SQLite v6、分组树、收藏与最近使用、搜索、跨主机操作、复制配置和兼容 v1 的导入导出 | 迁移与回滚、覆盖保护、菜单与拖拽、跨主机切换取消、重启持久化及中英界面均通过。 |
| **M5.5-A 外观与字体（已验证）** | 独立外观页、界面文字大小、终端字体/字号/行高、实时预览、仅重置外观 | 相关自动化 64 项、隔离窗口 28 项通过；覆盖非法值拒绝、分屏与隐藏标签、缓冲保留、重连、双语三种窗口及便携版启动恢复配置。 |
| **M5.5-B 主题与界面密度（已验证）** | 深色/浅色/跟随系统主题、紧凑/标准/宽松密度、六项外观偏好与完整补丁校验、主进程唯一主题来源与只读快照、终端/搜索/监控主题同步 | `test:appearance` 17 项与调用方测试通过；隔离窗口覆盖 9 种模式×密度组合、主题切换不清空缓冲/选区/搜索、密度独立于字号、仅 cols/rows 变化才 resize、中英文与三种窗口尺寸、重启与仅恢复外观默认值、便携版启动恢复配置。 |
| **M5.5-B2 会话栏与 Agent 面板调宽（已验证）** | 双侧竖向分隔条（8px 命中区、主题色细线、悬停/聚焦高亮、水平双箭头）、左键拖动实时跟随、双击复位、Tab 聚焦与左右键 8px 步进、Esc 取消、指针捕获/取消/失焦/卸载收尾；左 220–520px、右 300–800px 动态限宽（中央保留 360px）；`localStorage` 独立键 `rt:panel-widths` 保存期望宽度，窄窗临时收窄、放大恢复 | `test:panels` 8 项通过；隔离窗口覆盖双侧拖动、极限、取消、复位、收起重开、重启恢复、900×600 临时收窄与恢复、分屏与终端行列同步、深浅/中英文/大字号与四种窗口宽度、坏存储回退；无 SSH 重连与 PTY 重建。 |
| **M5.5-B3 SFTP 抽屉调高（已验证）** | 终端底边与「文件传输 · SFTP」标题栏之间的横向分隔条（8px 命中区、1px 主题色细线、悬停/聚焦/拖动高亮、row-resize 光标）、上下拖动实时跟随、双击恢复 420px、Tab 聚焦上下键 8px 步进、Esc 取消、指针捕获/取消/失焦/卸载收尾；按中央列净高、工具栏、状态栏、分隔条与已开监控/Exec 抽屉动态限高，终端优先保留 160px，空间不足时抽屉内部滚动且不低于 140px；`localStorage` 独立键 `rt:sftp-height` 保存期望高度，窄窗临时压缩、放大恢复 | `test:panels` 15 项通过；隔离窗口覆盖上下方向、140–568px 极限、Esc 取消、双击复位、折叠重开与重启记忆、900×600 临时压紧与放大恢复、与监控/Exec 共存、传输中拖动不中断、左右栏拖动与宽度保存回归、深浅/中英文/18px/宽松密度无溢出；拖动只触发 PTY resize，无 SSH 重连。 |
| **M5.5-B4 SFTP 双栏调宽（已验证）** | `.sftp-split` 内本地列表与远端列表之间新增可拖动的横向分隔条（`PanelResizer` 的 `sftp-split` 模式，8px 命中区、1px 中线、悬停/聚焦/拖动强调色 2px 与左右光标）；按容器内容宽扣除分隔条计算可分配宽度，最小侧宽取 `min(floor(A/2), clamp(floor(0.4*A), 160, 240))`，默认平分、右栏吸收余数；`localStorage` 键 `rt:sftp-split-ratio` 只保存严格在 0 与 1 之间的期望比例，实际宽度/预览与偏好分离；窄窗按比例收窄、放大恢复；单侧宽度按 `@container sftp-pane` 断点收起时间/大小列（≥390px 名称/大小/时间、260–389px 名称/大小、<260px 仅名称并保留类型与链接标识）；调宽只改布局不重挂载 `FileBrowser`，不触发列目录、重连或传输 | `test:panels` 23 项通过（`panelWidths` 8 + `sftpHeight` 7 + `sftpSplit` 8）；隔离窗口 102 项通过：`sftp-split` 拖动/极限/取消/键盘/双击/收起重开/重启记忆/折叠侧栏、单侧滚动条与列对齐、窄栏断点、传输中拖动不中断、选中与连接不变、深浅/中英文/大字号，以及左右侧栏调宽与抽屉调高回归；便携版实测。 |
| **M5.5-B5 会话工作台布局修订（已验证）** | 仅改无终端标签时的首页：以 `.stage` 容器宽 `W` 排版，舞台留白 `G=clamp(3%W,12,24)`、外卡 `min(W-2G, clamp(760px,82.5cqi,1408px))` 居中，内边距 18→30→44px；`W<800` 单栏、`800≤W<1200` 普通窗口、`W≥1200` 标题与操作共用顶行、说明另起一行、主体按 65%/35% 双栏（会话区+快捷键，`40→64px` 栏距中线居中）；区段标题带计数、收藏/最近独立判断条数；区内单条占满网格（总单条在宽屏用大卡，高度约 200px）、多条按 260px 列下限排 1–2 列、末排独项同宽；字号随宽度 24→30px（标题）与 18→21px（主机名）；卡片仍为单个真实按钮，保留原 `openSession`、7 项快捷键、空状态与有会话无记录引导 | `pnpm run build`、`pnpm test` 9 组 143/143 通过；隔离真实窗口（新便携包）158/158 项通过：宽度表 360/800/920/1080/1199/1200/1201/1440/1800/2171、两个基准场景 920×671（外框 760×457.58、单卡 698×108）与 2171×1009（外框 1408×501.59、会话区 815.09、快捷键区 438.89、间距 64、大卡 815.09×200.38）、单条/多条/奇数/长名称/长列表滚动、中英文深色 18px 宽松与紧凑、键盘 Tab/Enter/空格、新建/导入按钮、侧栏与 SFTP 分隔条回归；未验证真实显示器大窗口（用 CDP 视口模拟 2171×1009）。 |
| **M5.5-C 终端 Ctrl＋滚轮字号（已验证）** | 已创建 SSH 终端内容区按住 Ctrl 滚动垂直滚轮，每档 0.5px 调整全局 `terminalFontSize`（复用 10–24px、默认 13.5px），普通滚轮仍交还 xterm；pixel 小增量按 40 CSS px 累积，line/page 每有效事件一档，巨大单次增量只算一档，上下限仍消费手势但不重复写入；写入经既有 `settings.set` 与外观快照广播单飞合并，所有终端同步，pending 窗格不创建实例、不连接，外观页保留手动字号与恢复默认并增加中英文手势说明 | `test:terminal` 16 项、`test:appearance` 18 项通过；隔离实窗 54/54 通过，覆盖真实 CDP wheel、边界与修饰键、写入协调与失败、分屏/隐藏/新建/重启、历史/搜索/复制/断线、鼠标报告与同步输入、pending 零实例零连接、中英文与浅深主题。 |
| **v0.5.0 发送、关闭与查找** | 高风险发送在本地预览，目标或连接变化后原确认失效。关闭时按影响范围提示风险，退出和重启更新还会检查待审批操作及未保存编辑。Ctrl+Shift+P 查找窗格、会话、操作和快捷键，快捷命令单独加载。 | 隔离窗口验证发送、关闭和查找，另用真实 Windows 托盘与原生对话框验证取消和退出。更新确认使用模拟下载事件，拦截最终安装调用。 |
| **v0.5.0 Agent 写入复核** | `write_file` 在审批前展示新文件内容或按实际输出编码生成的逐行差异。已有敏感文件不自动读取原文。敏感文件覆盖或无法可靠比较时，阻止直接覆盖并提供 SFTP 手动处理入口。 | 写入前复核目标和远端文件，变化时原审批失效。复核仍有并发窗口，无法保证多个客户端之间的原子条件写入。 |
| **M5.5-D 与工作台交互改版（本地已有）** | Agent 的执行结果、材料、验收、[运行进度与任务记录](M5.5_D2_AGENT_TASK_DESIGN.md)，以及[工作台交互](UX_REVIEW_20261229.md) | 运行和验收结果分别展示，历史可回看。切换工具保留目录与任务状态，短窗口仍可使用终端。 |
| **[M5.5-E 终端偏好](M5.5_E_TERMINAL_PREFERENCES_DESIGN.md)（已实现）** | 全局光标偏好与新终端回滚上限 | 修改偏好保留当前输出、选区和搜索。验证新建与重连的区别，测量多窗格内存和复制峰值。 |
| **[M5.5-F1 远端书签](M5.5_F_SFTP_BOOKMARKS_DESIGN.md)（已实现）** | 按 SSH 会话保存、筛选、打开与管理目录书签 | 同名会话隔离，离线管理不连接，目标变化或请求过期后不跳转。 |
| **[M5.5-F2 本地配对](M5.5_F_SFTP_BOOKMARKS_DESIGN.md)（已实现）** | 在 F1 上增加可选本地目录与双栏打开 | 失败不切换任何一栏，打开不触发传输，返回记录和跟随开关可预期。 |
| **M6 稳定性与发布（待确认）** | NSIS 安装包、图标、版本、签名及发布配置 | 验证安装、覆盖升级、卸载及数据保留；本地打包不触发发布。 |

每个阶段内先做垂直切片（一个能力端到端可用），再做补齐。

> 2026-12-24 顺序调整：用户明确要求成品要能打包成 exe 使用，因此把打包交付从 M6 提前为 **P0**，执行顺序为 P0 打包 exe → M2 第二切片 → M1.5 AI Agent 核心 → M1.6 → M3 → M4 → M5 → M4.5 MCP → 发布收尾；每个切片结束都要重新打一次 exe 冒烟。

## 10. 风险与对策

| 风险 | 对策 |
| --- | --- |
| ssh2 v2.0.0 较新，可能有回归 | M0 实测，必要时回退 1.17.0；API 差异隔离在 `electron/main/ssh/` |
| 没有后量子密钥交换 | 接受并显示协商结果；后续上游更新再开启 |
| 原生模块编译问题（ssh2 的 cpu-features/native crypto 为可选依赖） | 已改用内置 `node:sqlite`；ssh2 纯 JS 回退可用，不影响连接能力 |
| 打包失败风险（pnpm 符号链接布局漏收依赖、无图标、asar 路径） | P0 提前执行；配 `node-linker=hoisted`/`shamefully-hoist=true` 或改用 npm；首个切片补图标并实测打包产物 |
| Electron 包体与内存 | 接受（同类工具一致）；启动与渲染按第 8 节优化 |
| 远程可控数据导致安全问题（参考 Tabby 公告） | 第 7 节安全基线，相关动作全部确认 |
| SFTP 跟随目录依赖 shell 支持 | OSC 7 为主，保留手动刷新，不承诺所有 shell |
| RDP 只能弹外部窗口 | 已确认接受；不预留内嵌实现 |
| 第三方中转对 `tools`/`tool_calls` 兼容性不一 | 配置中标明是否支持工具调用；提供测试连接；不支持时明确提示，不做正则抠命令自动执行 |
| 模型提示词注入（远程输出/文件内容不可信） | 工具白名单、本地风险规则、逐次审批、输出脱敏；系统提示声明输出是数据而非指令 |
| 第三方中转可见明文上下文 | 默认脱敏、可关闭历史记录、发送前提示；Key 不出主进程，导出不含密文 |

## 11. 待确认与开放项

- ssh2 版本已在 M0 实测：v2.0.0 可加载，默认保留，若遇兼容问题再回退 1.17.0。
- 具体主题配色与字体默认值（M1 已落定）：Obsidian 深色主题（背景 `#0b0e14`、前景 `#dbe4f0`、强调色 `#38bdf8`），字体栈 `'Cascadia Mono', 'JetBrains Mono', 'Fira Code', 'Sarasa Mono SC', Consolas, 'Courier New', monospace`，默认字号 `13.5px`。
- 同步输入的分组交互细节：M4 时定稿。
- AI Provider 默认模型、风险规则清单与审批交互细节：M1.5 前定稿。

## 12. 参考资料

- FinalShell 功能特性：https://www.final-shell.cn/features.html
- Xshell 全部特性：https://xshell.com/en/xshell-all-features
- xterm.js 流控指南：https://xtermjs.org/docs/guides/flowcontrol/
- ssh2 仓库：https://github.com/mscdex/ssh2
- Electron 安全清单：https://www.electronjs.org/docs/latest/tutorial/security
- 竞品参考：Motty、NyaTerm、DengShell、electerm、Tabby（调研结论见进度档）
- AI 同类工具参考：[NyaTerm](https://github.com/nyakang/nyaterm)、[Wave Terminal](https://github.com/wavetermdev/waveterm)、[buffTerm](https://github.com/shaguocgl/buff-term)、[Shellwing](https://github.com/hivepaas/shellwing)、[NebuShell](https://github.com/SoySauceJYZ/NebuShell)、[HelloSSH](https://github.com/RaysunKR/HelloSSH)、[Hatoba](https://github.com/scarletkc/Hatoba)、[Sshairy](https://github.com/Marchen-orz/sshairy)

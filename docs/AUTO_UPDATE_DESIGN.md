# 在线自动升级设计文档（GitHub Releases）

> 版本：v1.0（2026-12-24）
> 状态：设计定稿，待实现
> 适用范围：Windows（NSIS 安装版完整自动更新；Portable 便携版降级为版本检查与手动下载）

## 1. 目标与边界

### 1.1 目标

为 Remote Terminal 实现接近 Netcatty 体验的“无感后台下载 + 一键重启更新”在线升级能力：

1. **后台静默检查与下载**：应用启动完成并延迟 5 秒后检查更新；默认自动在后台下载新版本安装包（支持基于 `.blockmap` 的 Windows 差分更新），不打断正在进行的终端/SFTP/AI 工作。
2. **明确、防错乱的状态管理**：主进程作为唯一状态源，防止重复检查、防止覆盖正在下载或已下载完成的状态，弹窗开关切换不丢进度，忽略的版本不反复提醒。
3. **安全、不卡死的重启安装**：重启安装前检查未保存的远程文件编辑、活跃 SSH 连接、SFTP 传输与运行中的 AI 任务并向用户确认；真正触发安装时先绕过“关闭询问弹窗”和“最小化到系统托盘”逻辑，避免旧进程退出失败导致安装卡死。
4. **便携版与开发环境优雅降级**：非打包开发环境禁用自动更新；Windows Portable 便携版不支持自动覆盖，降级为只读版本检查与引导打开 GitHub Releases 页面手动下载。
5. **配套 GitHub Actions 发布流水线**：推送版本 Tag 后自动构建、校验 `latest.yml` 与 `.blockmap` 完整性并发布到 GitHub Releases。

### 1.2 明确的非目标

- **不实现跨重启会话保持**：重启换进程期间，已打开的 SSH 连接、正在运行的 SFTP 传输与 AI 任务会中断，不能无感续连。
- **不实现热更新**：Windows 端走 `electron-updater + NSIS` 标准安装包替换链路，不在运行中直接替换 asar/脚本。
- **不实现便携版自替换**：`portable` 目标仅做版本提示与外部浏览器打开下载页。
- **首版不内置私有仓库鉴权与自定义代理配置**：默认面向**公开 GitHub 仓库**的 GitHub Releases，网络请求沿用系统/Electron 默认网络栈。
- **暂不强制商业代码签名**：首版支持无 Authenticode 证书构建与升级（依赖 `latest.yml` 的 SHA-512 完整性校验），同时在配置中预留后续接入签名证书的切换点。

---

## 2. 技术选型与版本锁定

### 2.1 依赖版本约束（必须严格遵守）

| 组件 | 版本要求 | 说明 |
| --- | --- | --- |
| `electron-builder` | 现有 `^26.18.0` | 项目已安装，不升级大版本 |
| `electron-updater` | **必须安装 `^6.8.3`（v6 系列）** | 与 `electron-builder@26` 配套；**禁止安装 v7**（v7 对应 builder v27，移除了 `autoInstallOnAppQuit` 且变更了 `quitAndInstall` 签名） |

> 注意：`electron-updater` 必须写入 `package.json` 的 `dependencies`（运行期依赖），不可放入 `devDependencies`。

### 2.2 发布源与打包配置（`electron-builder.yml`）

在 `electron-builder.yml` 中新增以下配置：

```yaml
publish:
  - provider: github
    owner: dwdw530
    repo: remote-terminal
    releaseType: release
```

> 发布仓库已确定为公开仓库 `dwdw530/remote-terminal`，`electron-builder.yml` 与 `src/main/updater/index.ts` 已同步配置；主进程便携版回退链接及释放页白名单共用同一配置源，避免多处硬编码不一致。

关于现有 `electron-builder.yml` 的两处适配：

1. **移除或外置本地硬编码的 `electronDist`**：
   当前 `electron-builder.yml` 中写死了：
   ```yaml
   electronDist: node_modules/.pnpm/electron@45.8.2/node_modules/electron/dist
   ```
   该路径仅在本地 pnpm 精确版本目录存在，GitHub Actions 环境可能因 pnpm 存储结构或版本变动而找不到目录。
   **改造方式**：从 `electron-builder.yml` 移除固定的 `electronDist`；在 `scripts/build-exe.ps1` 中检测本地 `node_modules/.pnpm/electron@*/node_modules/electron/dist` 存在时，再通过 CLI 参数 `-c.electronDist=...` 传入，兼顾本地加速与 CI 通用性。
2. **无代码签名证书时的配置**：
   当前项目未配置 Windows 代码签名证书。在 `win:` 下保留显式注释说明：
   - 无证书阶段：`electron-builder` 默认无 `WIN_CSC_LINK` 时跳过签名；为避免升级时校验签名阻断，可显式设置 `verifyUpdateCodeSignature: false`（需确认当前 `electron-builder 26.18.0` schema 支持该键；若 schema 不识别则在 `electron-updater` v6 中无需额外开关，保持无 `publisherName` 即可）。
   - 后续购置证书后：配置 `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` 与 `publisherName`，再开启签名校验。
3. **NSIS 选项**：
   继续保留现有 `nsis.oneClick: false`、`perMachine: false`、`allowToChangeInstallationDirectory: true`、`deleteAppDataOnUninstall: false`，保证首次安装体验和用户数据（SQLite 会话/配置）在覆盖升级后完整保留。

---

## 3. 运行形态与降级策略

主进程启动时按顺序判定当前运行形态 `UpdateMode`：

| 形态 (`mode`) | 判定条件 | 行为 |
| --- | --- | --- |
| `'dev'` | `!app.isPackaged` | 不联网检查更新；状态固定为 `unsupported`，提示“开发模式不支持自动更新” |
| `'portable'` | `app.isPackaged && Boolean(process.env.PORTABLE_EXECUTABLE_DIR)` | 不启用 `electron-updater` 自动下载与安装；允许请求 GitHub Releases Latest API 做只读版本比较，若发现新版本，展示“前往下载”按钮并用 `shell.openExternal` 打开白名单发布页 |
| `'nsis'` | `app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR` | 完整启用 `electron-updater`（后台检查、自动下载、进度上报、一键重启安装） |

> 补充：如果配置中的 `owner` 或 `repo` 仍为占位符（如包含 `__GITHUB_` 或为空），主进程统一将自动更新降级为 `unsupported`（提示“尚未配置发布仓库”），避免向无效地址发请求产生报错噪声。

---

## 4. 状态机与并发控制

### 4.1 状态定义（`src/shared/types.ts`）

```ts
export type UpdateMode = 'nsis' | 'portable' | 'dev'

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

export interface UpdateStateSnapshot {
  mode: UpdateMode
  phase: UpdatePhase
  currentVersion: string
  availableVersion: string | null
  releaseNotes: string | null
  releaseUrl: string | null
  progress: UpdateProgress | null
  error: string | null
  lastCheckedAt: number | null
  /** True when the latest check was triggered silently on startup. */
  silent: boolean
}

export interface UpdateInstallGuard {
  activeSshCount: number
  activeSftpTransferCount: number
  activeAiRunCount: number
}
```

### 4.2 状态流转与防重入规则

```mermaid
stateDiagram-v2
  [*] --> unsupported : dev / 未配置仓库
  [*] --> idle : nsis / portable
  idle --> checking : checkForUpdates()
  not_available --> checking : checkForUpdates()
  error --> checking : checkForUpdates()
  available --> checking : checkForUpdates()（仅手动）
  checking --> not_available : 已是最新
  checking --> available : 发现新版
  checking --> error : 检查失败
  available --> downloading : autoDownload=true 或手动 downloadUpdate()
  error --> downloading : 重试下载（仅已有 availableVersion）
  downloading --> downloaded : update-downloaded
  downloading --> error : 下载失败
  downloaded --> installing : installUpdate()
  installing --> error : quitAndInstall 抛错或退出失败
```

**关键防重入约束（必须实现并写单元测试覆盖）：**

1. 当 `phase` 为 `'checking'`、`'downloading'`、`'downloaded'` 或 `'installing'` 时，再次调用 `checkForUpdates()` **直接返回当前快照，不发起新的网络请求，也不重置进度与已下载状态**。
2. 当 `phase` 为 `'downloading'`、`'downloaded'` 或 `'installing'` 时，调用 `downloadUpdate()` 直接返回当前快照。
3. 仅 `mode === 'nsis'` 且 `phase === 'downloaded'` 时允许调用 `installUpdate()`；其余状态拒绝并返回可读错误。
4. **后台静默检查（`silent: true`）失败不打扰用户**：网络超时、断网或 GitHub 访问失败时，记录日志、保持或回落到 `idle`（不弹出错误提示条），仅在用户手动触发检查（`silent: false`）时将 `phase` 置为 `'error'` 并展示错误信息。
5. **进度节流**：`download-progress` 事件高频触发，主进程对广播做节流（每 `150ms` 最多广播一次，或在 `percent` 首次到达/达到 `100` 时立即广播），避免 IPC 洪泛。
6. **Release Notes 安全处理**：`UpdateInfo.releaseNotes` 可能是字符串或 HTML/数组；主进程统一转换为纯文本（去除 HTML 标签并截断到合理长度，例如 `4000` 字符），渲染进程只按纯文本渲染，**严禁使用 `dangerouslySetInnerHTML`**。

---

## 5. 设置项扩展（复用 SQLite `settings` 表）

复用现有 `settings` 键值表（无需数据库 schema 迁移），在 `AppSettings`（`src/shared/types.ts`）与 `src/main/store/settings.ts` 中新增三个字段：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `autoCheckUpdates` | `boolean` | `true` | 启动 5 秒后是否自动检查更新 |
| `autoDownloadUpdates` | `boolean` | `true` | 发现新版本后是否自动后台下载（仅 `nsis` 模式生效） |
| `ignoredUpdateVersion` | `string \| null` | `null` | 用户点击“跳过此版本”记录的版本号 |

行为规则：
- SQLite 存储字符串 `'true'` / `'false'` 以及版本号字符串（为 `null` 时存空串或删除键）。
- 当 `autoDownloadUpdates` 在设置中被修改时，主进程通过 `settingsEvents.on('changed', ...)` 实时同步 `autoUpdater.autoDownload = next.autoDownloadUpdates`。
- **忽略版本逻辑**：
  - 后台静默检查发现 `availableVersion === settings.ignoredUpdateVersion` 时，不触发自动下载（`autoDownload` 需避免盲目下载已被忽略的版本，建议采用**显式手动触发 `downloadUpdate()`** 的可控模式：固定设 `autoUpdater.autoDownload = false`，在 `update-available` 事件中由主进程判断 `mode === 'nsis' && autoDownloadUpdates && version !== ignoredUpdateVersion` 后再主动调用 `autoUpdater.downloadUpdate()`），且前端顶部不弹提示横幅。
  - 用户在设置面板**手动点击“检查更新”**时，始终展示最新版本信息并允许清除忽略、下载安装。
- 同步修复 `src/main/index.ts` 中 `settingsEvents.on('changed', ...)` 回调参数类型，统一使用 `AppSettings`。

> **关键设计决定**：将 `autoUpdater.autoDownload` 设为 `false`，由主进程在 `update-available` 回调中统一决定是否立即调用 `autoUpdater.downloadUpdate()`。这样能 100% 避免“被忽略的版本依然在后台偷跑下载”的竞态，同时让 `autoDownloadUpdates` 设置开关的语义完全清晰可控。

---

## 6. 退出与安装安全编排（核心防踩坑设计）

### 6.1 `electron-updater` 退出事件顺序

根据 `electron-updater` 实现，`autoUpdater.quitAndInstall()` 会**先关闭所有应用窗口，之后才在 `app` 上触发 `before-quit` 事件**。

而本项目 `src/main/index.ts` 中存在窗口关闭拦截：
- `win.on('close', (event) => { if (isQuitting()) return ... })`
- 若未提前将 `isQuitting()` 置为 `true`，`quitAndInstall()` 关闭窗口时会被 `closeAction === 'ask'` 弹出询问框、或被 `closeAction === 'tray'` 隐藏到托盘，导致应用无法真正退出、NSIS 安装器无法覆盖文件而卡死。

### 6.2 严格执行顺序

点击“重启并安装”后的完整链路：

1. **前置活动检查（渲染进程 + 主进程）**：
   - 渲染进程检查是否有未保存的远程文件编辑器（例如 `SftpFileEditor` 的脏文件标记，若有直接纳入提示清单）。
   - 渲染进程调用 `window.remoteApi.updateGetInstallGuard()` 获取主进程活动数：
     - `activeSshCount`：已连接/连接中的 SSH 会话数（来自 `sshPool`，需在 `sshPool` 补充只读计数方法 `activeCount()`）。
     - `activeSftpTransferCount`：状态为 `'queued' | 'running'` 的 SFTP 传输任务数（来自 `sftpManager`，补充 `activeTransferCount()`）。
     - `activeAiRunCount`：状态为 `'running'` 的 AI 任务数（来自 `agentRunner`，补充 `activeRunCount()`）。
   - 若以上任意一项 > 0（或存在未保存的远程编辑），弹出确认框明确告知“重启更新将断开以下进行中的任务”，由用户确认后继续；若全为 0，直接进入安装。
2. **主进程执行安装（`updater.installUpdate()`）**：
   - 校验 `mode === 'nsis'` 且 `phase === 'downloaded'`。
   - 更新状态为 `phase = 'installing'` 并立即广播。
   - 设置 `autoUpdater.autoInstallOnAppQuit = false`（初始化时即设好，确保普通退出不自动安装）。
   - **先调用 `setQuitting(true)`**（来自 `src/main/tray.ts`），绕过 `win.on('close')` 询问与托盘隐藏逻辑。
   - **调用 `destroyTray()`**，清理系统托盘图标，避免托盘残留阻止退出。
   - 调用 `autoUpdater.quitAndInstall(false, true)`：
     - 第 1 个参数 `isSilent = false`：与 `nsis.oneClick = false` 匹配，避免非一键安装包下静默标志引起预期外行为（可在真机打包后实测 `true` vs `false` 体验再微调）。
     - 第 2 个参数 `isForceRunAfter = true`：安装完成后自动重新启动新版 Remote Terminal。
   - **异常恢复**：将 `quitAndInstall` 包在 `try / catch` 中；若抛出异常，立即调用 `setQuitting(false)`，在 `closeAction === 'tray'` 时调用 `ensureTray()` 恢复托盘，并将状态切回 `error` 广播给前端。同时设置一个兜底定时器（如 `10s`，`unref()`）：若应用意外未退出（例如安装器拉起失败），恢复 `setQuitting(false)` 并切回 `downloaded` 或 `error`，防止应用陷入“无法再正常最小化到托盘”的坏状态。

---

## 7. IPC 协议与 Preload 接口

严格遵循项目现有白名单模式：所有通道声明在 `src/shared/ipc.ts`，通过 `src/main/ipc/index.ts` 的 `isTrustedSender` 校验并统一包装 `{ ok, data } | { ok: false, error }`，由 `src/preload/index.ts` 暴露给 `window.remoteApi`。

### 7.1 `src/shared/ipc.ts` 新增常量

**`IPC`（invoke 通道）：**
- `updateGetState: 'update:getState'` — 获取当前完整更新快照（页面挂载或打开设置时同步）
- `updateCheck: 'update:check'` — 手动触发检查更新
- `updateDownload: 'update:download'` — 手动开始/重试下载更新
- `updateGetInstallGuard: 'update:getInstallGuard'` — 查询重启安装前的活跃任务计数
- `updateInstall: 'update:install'` — 执行退出并安装更新
- `updateIgnoreVersion: 'update:ignoreVersion'` — 忽略指定版本号（传 `string | null`，传 `null` 清除忽略）
- `updateOpenReleasePage: 'update:openReleasePage'` — 在系统浏览器打开当前更新对应的 GitHub Releases 页面

**`IPC_EVENTS`（主进程推送事件）：**
- `updateState: 'update:event:state'` — 推送 `UpdateStateSnapshot`

### 7.2 安全校验要求

- `updateIgnoreVersion`：校验入参为 `null` 或非空字符串（长度 ≤ 64）。
- `updateOpenReleasePage`：主进程自行构造或严格校验目标 URL 必须匹配 `^https://github\.com/<owner>/<repo>/releases(/tag/[^\s]+)?$`，**不接受渲染进程传入任意外部 URL**，再调用 `shell.openExternal(url)`。

### 7.3 `src/preload/index.ts` 与 `src/preload/index.d.ts`

新增方法：
- `updateGetState(): Promise<Result<UpdateStateSnapshot>>`
- `updateCheck(): Promise<Result<UpdateStateSnapshot>>`
- `updateDownload(): Promise<Result<UpdateStateSnapshot>>`
- `updateGetInstallGuard(): Promise<Result<UpdateInstallGuard>>`
- `updateInstall(): Promise<Result<boolean>>`
- `updateIgnoreVersion(version: string | null): Promise<Result<AppSettings>>`
- `updateOpenReleasePage(): Promise<Result<boolean>>`
- `onUpdateState(listener: (state: UpdateStateSnapshot) => void): () => void`

---

## 8. 界面与交互设计

### 8.1 顶部/状态栏轻提示横幅（`src/renderer/src/App.tsx`）

不遮挡终端区域、不强弹窗打断输入，仅在满足以下条件之一且未忽略该版本时显示一条紧凑通知条：
- `phase === 'downloaded'`：文案“新版本 vX.Y.Z 已下载就绪，重启后完成更新”，操作按钮：`重启并安装`、`稍后`（仅本次会话收起）、「跳过此版本」。
- `phase === 'available'` 且 `mode === 'portable'`：文案“发现新版本 vX.Y.Z（便携版需手动下载）”，操作按钮：`前往下载`、`跳过此版本`。
- `phase === 'available'` 且 `mode === 'nsis'` 且 `settings.autoDownloadUpdates === false`：文案“发现新版本 vX.Y.Z”，操作按钮：`下载更新`、`跳过此版本`。

### 8.2 设置弹窗扩展（`App.tsx` 现有 `settings-modal`）

在现有“界面语言 / 关闭主窗口时”下方增加 **“软件更新”** 分区：
- 当前版本：`v{currentVersion}` + 运行形态标签（安装版 / 便携版 / 开发模式）。
- 勾选开关：`启动时自动检查更新`（绑定 `settings.autoCheckUpdates`）。
- 勾选开关：`发现新版本时自动后台下载`（绑定 `settings.autoDownloadUpdates`，便携版/开发模式下禁用并说明）。
- 当前状态文案 + 下载进度条（`downloading` 时显示百分比、已下载/总大小、速度）。
- 动态操作按钮：
  - `idle` / `not-available` / `error`：`检查更新`（若已有 `availableVersion` 且下载失败，同时显示 `重试下载` 和 `手动下载`）。
  - `checking`：禁用态 `正在检查…`。
  - `available`（NSIS）：`下载更新`；`available`（Portable）：`前往发布页下载`。
  - `downloading`：禁用态 `下载中 XX%`。
  - `downloaded`：`重启并安装`（主按钮）。
  - `installing`：禁用态 `正在准备重启安装…`。
- 若有 `releaseNotes`，在设置面板内以可滚动纯文本区域展示更新摘要。

### 8.3 原生应用菜单（`src/main/menu.ts`）

在“文件”菜单中“设置”下方（或独立“帮助”菜单）增加 `检查更新…`，点击后通过已有 `menuAction` 发送 `'check-updates'`；前端收到后打开设置弹窗并触发一次手动 `updateCheck()`。

### 8.4 国际化（i18n）

同步在 `src/main/i18n.ts` 和 `src/renderer/src/i18n.ts` 补全所有新增中文/英文文案，保持现有键值映射风格。

---

## 9. GitHub Actions 自动发布流水线

新增 `.github/workflows/release.yml`：

- **触发条件**：
  - 推送 `v*` 标签（如 `git tag v0.2.0 && git push origin v0.2.0`）。
  - `workflow_dispatch`（手动触发，默认不发布或按参数控制）。
- **权限**：`permissions: { contents: write }`。
- **运行环境**：`runs-on: windows-latest`，Node 22，pnpm（跟随 `package.json` / `pnpm-lock.yaml`）。
- **核心步骤**：
  1. `actions/checkout@v4`
  2. 安装 pnpm 与 Node 22，执行 `pnpm install --frozen-lockfile`
  3. **版本一致性检查**：Tag 触发时校验 `package.json` 的 `version` 与 `v` 后的 Tag 版本一致，不一致立即失败。
  4. 静态校验与单元测试：`pnpm run typecheck` 及新增的 updater 单元测试。
  5. 构建与打包发布：
     - Tag 触发：`pnpm run build` 后执行 `npx electron-builder --win --publish always`，环境变量注入 `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`。
     - 手动触发（非 Tag）：仅构建打包上传为 Workflow Artifact 供下载测试，不发正式 Release。
  6. **产物完整性断言（发布前/发布后硬校验）**：
     确认 `dist/` 下同时存在：
     - `latest.yml`
     - `*-setup.exe`
     - `*-setup.exe.blockmap`
     - `*-portable.exe`
     缺少任一文件则步骤失败，避免出现“只上传了 exe 却缺少 `latest.yml` 导致客户端无法感知更新”的半成品发布。

---

## 10. 涉及文件清单

### 新增文件
- `src/main/updater/index.ts` — 自动更新主控制器（状态机、延迟启动检查、便携版只读检查、安全退出安装编排）
- `src/main/updater/index.test.ts`（或按项目脚本用 `node --test` 运行的测试文件） — 状态机防重入、静默错误不打扰、忽略版本不自动下载、安装前 `setQuitting(true)` 调用顺序与异常恢复测试
- `.github/workflows/release.yml` — Windows 构建、产物校验与 GitHub Releases 发布流水线

### 修改文件
- `package.json` — 新增运行期依赖 `electron-updater@^6.8.3`；如有需要补充 `test:updater` 测试脚本
- `electron-builder.yml` — 新增 `publish`（GitHub provider 占位配置），移除硬编码本地 `electronDist`
- `scripts/build-exe.ps1` — 自动探测本地 pnpm electron dist 并按需传 `-c.electronDist=...`
- `src/shared/types.ts` — 新增 `UpdateMode`、`UpdatePhase`、`UpdateProgress`、`UpdateStateSnapshot`、`UpdateInstallGuard` 及扩展 `AppSettings`
- `src/shared/ipc.ts` — 注册 `update:*` 通道与 `update:event:state` 事件
- `src/main/store/settings.ts` — 持久化与校验 `autoCheckUpdates`、`autoDownloadUpdates`、`ignoredUpdateVersion`
- `src/main/ssh/pool.ts` — 补充只读方法 `activeCount()`
- `src/main/sftp/manager.ts` — 补充只读方法 `activeTransferCount()`
- `src/main/ai/runner.ts` — 补充只读方法 `activeRunCount()`
- `src/main/ipc/index.ts` — 注册 `update:*` IPC 处理器、广播 `updateState` 事件、校验发布页 URL 白名单
- `src/main/index.ts` — 窗口就绪后初始化 updater；补全 `settingsEvents.on('changed')` 类型；退出时清理 updater 定时器
- `src/main/menu.ts` — 菜单新增“检查更新…”入口
- `src/main/i18n.ts` — 补充主进程更新相关英文翻译
- `src/preload/index.ts` & `src/preload/index.d.ts` — 暴露类型安全的更新 API
- `src/renderer/src/App.tsx` — 接入更新状态监听、顶栏更新提示横幅、设置弹窗“软件更新”区块、重启前活动任务确认弹窗、处理 `menuAction: 'check-updates'`
- `src/renderer/src/styles.css` — 补充更新提示条、进度条与设置区样式
- `src/renderer/src/i18n.ts` — 补充渲染进程更新相关英文翻译

---

## 11. 验收标准

### 11.1 自动化检查（开发完成后必须全部通过）
1. `pnpm run typecheck`（`typecheck:node` + `typecheck:web`）零报错。
2. `pnpm run build` 成功产出 `out/main`、`out/preload`、`out/renderer`。
3. 单元测试全部通过，至少覆盖以下用例：
   - 开发模式（`isPackaged = false`）与未配置仓库占位符时返回 `unsupported`，不发起请求。
   - 便携版（`PORTABLE_EXECUTABLE_DIR` 存在）仅做版本比较，调用 `downloadUpdate` / `installUpdate` 被拒绝。
   - 并发/重入：`checking` / `downloading` / `downloaded` 状态下重复 `checkForUpdates()` 不重置状态、不重复发起检查。
   - 忽略版本：后台检查命中 `ignoredUpdateVersion` 时不自动下载；手动检查仍展示可用版本。
   - 静默错误：启动静默检查失败不切到 `error`；手动检查失败切到 `error` 并返回错误信息。
   - 退出顺序：`installUpdate()` 必须严格按 `setQuitting(true)` → `destroyTray()` → `quitAndInstall(false, true)` 顺序调用；若 `quitAndInstall` 抛错必须调用 `setQuitting(false)` 恢复状态。
   - 发布页 URL 白名单拒绝非配置仓库域名/路径。

### 11.2 实机打包验收（发版前手工执行）
1. 本地执行 `scripts\build-exe.ps1`，确认 `dist/` 正常产出 NSIS setup、`.blockmap`、`latest.yml` 与 portable exe。
2. 安装 `0.1.0` NSIS 包并启动，发布 `0.1.1` 到测试 GitHub Releases：
   - 启动 5 秒后自动检查并后台下载完成，顶栏出现“重启并安装”横幅。
   - 将关闭行为设为“最小化到系统托盘”或“每次询问”，点击“重启并安装”，验证**不弹关闭询问框、不缩进托盘**，直接退出并拉起安装器升级到 `0.1.1`，升级后自动启动且原有会话/设置数据不丢失。
   - 打开一个 SSH 会话或未保存的 SFTP 编辑器再点击“重启并安装”，验证弹出活动任务确认弹窗，点取消可中止更新。
3. 直接运行 `0.1.0` 便携版 exe，点击“检查更新”，验证提示发现 `0.1.1` 并引导在浏览器打开 GitHub Releases 页面，不尝试自动安装。

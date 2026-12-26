# M4-A 效率功能设计（快捷命令、命令历史、同步输入、终端日志）

> 日期：2026-12-25
> 范围：在现有 Electron + React + xterm.js + ssh2 + `node:sqlite` 架构下，一次性落地 M4 第一切片（M4-A）：**快捷命令、命令历史、多标签/分屏同步输入、终端日志记录**，并补齐自动化单元测试。
> 说明：M4 第二切片（M4-B：跳板机、端口转发、代理、会话导入导出）留待下一阶段独立交付。

## 1. 目标与边界

1. **快捷命令**：基于已有 `quick_commands` 表实现分组管理、CRUD、参数占位符（`{{name}}` / `{{name:default}}`）填写，以及一键“填入终端”或“直接执行”。
2. **命令历史**：基于已有 `command_history` 表自动汇总本客户端提交过的命令（上限 2000 条），支持搜索、按会话筛选、复制、重发与清空；严防交互式密码和明文密钥落盘。
3. **多标签/分屏同步输入**：显式开关 + 醒目视觉警示，支持“当前标签全部分屏”或“自定义多选已连接窗格”，向目标集合内所有已连接终端同步广播键盘输入与快捷命令。
4. **终端日志记录**：主进程流式写入，支持单终端随时启停、全局“新建终端自动记录”开关与默认目录配置、可选 ANSI 转义符剥离、打开日志所在目录，写入失败绝不影响或断开 SSH 会话。
5. **零新增第三方依赖、零 DB 表结构迁移**：复用 `db.ts` v1 已建好的 `quick_commands`、`command_history`、`settings` 表与 Node 内置 `fs`/`path`/`node:sqlite`。

## 2. 数据模型与设置扩展

### 2.1 复用既有表（无需迁移）
- `quick_commands(id, group_name, name, command, auto_enter, sort_order)`
- `command_history(id, session_id, command, executed_at)`
- `settings(key, value)`

### 2.2 `AppSettings` 新增配置键（存 `settings` 表）
```ts
export interface AppSettings {
  language: 'zh' | 'en'
  closeAction: 'ask' | 'tray' | 'exit'
  autoCheckUpdates: boolean
  autoDownloadUpdates: boolean
  ignoredUpdateVersion: string | null
  // M4-A 新增
  terminalLogEnabled: boolean       // 默认 false：新打开终端是否自动开始记录日志
  terminalLogDir: string            // 默认 ''（空字符串表示使用 <userData>/logs）
  terminalLogStripAnsi: boolean     // 默认 true：日志默认剥离 ANSI 转义序列
}
```
- `updateSettings` 对上述 3 个字段做类型与长度校验（`terminalLogDir` 拒绝 `\0` 且长度 ≤ 500）。

### 2.3 共享类型新增（`src/shared/types.ts`）
```ts
export interface QuickCommandRecord {
  id: string
  groupName: string
  name: string
  command: string
  autoEnter: boolean
  sortOrder: number
}

export interface QuickCommandInput {
  id?: string
  groupName?: string
  name: string
  command: string
  autoEnter?: boolean
  sortOrder?: number
}

export interface CommandHistoryEntry {
  id: number
  sessionId: string | null
  command: string
  executedAt: string
}

export interface CommandHistoryQuery {
  sessionId?: string
  query?: string
  limit?: number
}

export interface TerminalLogState {
  terminalId: string
  sessionId: string
  recording: boolean
  filePath: string | null
  bytesWritten: number
  stripAnsi: boolean
  startedAt: number | null
  error: string | null
}
```

## 3. 核心模块设计

### 3.1 快捷命令与模板引擎

1. **共享纯函数（`src/shared/quickCommand.ts`）**
   - 占位符语法：`{{param}}` 或 `{{param:默认值}}`，参数名允许 `[a-zA-Z0-9_\u4e00-\u9fa5.-]{1,40}`。
   - `extractCommandPlaceholders(template: string): Array<{ key: string; defaultValue: string | null }>`：按首次出现顺序去重返回所有占位符（同名占位符以首次声明的默认值为准，或合并首个非空默认值）。
   - `renderCommandTemplate(template: string, values: Record<string, string>): string`：逐个替换为 `values[key] ?? defaultValue`；若某个占位符最终既无输入值又无默认值（且输入为空串），抛错 `缺少必填参数：{key}`，不发送残缺模板。
2. **主进程存储（`src/main/efficiency/quickCommands.ts`）**
   - 接受可选 `db` 参数（便于单测传入 `:memory:` SQLite），默认 `getDb()`。
   - `listQuickCommands(db?)`：按 `group_name ASC, sort_order ASC, name ASC` 返回。
   - `saveQuickCommand(input, db?)`：
     - 校验：`name` 非空且 ≤ 100、`groupName` ≤ 60、`command` 非空且 ≤ 4000、`autoEnter` 布尔、`sortOrder` 有限整数。
     - 有 `id` 更新，无 `id` 生成 UUID 插入。
   - `deleteQuickCommand(id, db?)`：按 `id` 删除并返回布尔值。

### 3.2 命令历史与防密码落盘

1. **纯采集与清洗逻辑（`src/main/efficiency/history.ts`）**
   - 常量：`MAX_COMMAND_HISTORY = 2000`、`MAX_COMMAND_LENGTH = 4000`。
   - **敏感提示词检测**：`looksLikePasswordPrompt(recentTerminalTail: string): boolean`
     - 剥离 ANSI 后取最后 2 行非空内容，若匹配 `/(?:password|passphrase|pin|passcode|verification\s*code|otp|2fa|token|secret)[^:\r\n]{0,40}[:：]\s*$/i` 或 `^\[sudo\]\s+` → 返回 `true`，**直接跳过历史记录**，防止密码被录入 SQLite。
   - **交互式终端输入行追踪器（`TerminalInputLineTracker`，放主进程 `TerminalManager.write` 中统一采集）**：
     - 为什么放主进程而非渲染层？主进程 `TerminalManager` 同时掌握 `term.recentOutput`（判断是否刚出现密码提示）与实际发往远端的 `data`，无论来自键盘、快捷命令还是同步输入都能统一收口、不重不漏。
     - 行缓冲规则（每个 `ManagedTerminal` 维护 `inputLine: string` 与 `inputDirty: boolean`）：
       - 仅当输入为可打印字符时追加到 `inputLine`（上限 4000）；收到退格 `\x7f`/`\x08` 删去最后一字符；
       - 收到 `\x03` (Ctrl+C)、`\x04` (Ctrl+D)、`\x15` (Ctrl+U)、`\x1b` (ESC 方向键/快捷键/粘贴序列标记以外的导航) 等控制输入时，清空或标记 `inputDirty = true`（不把 vim/htop 按键垃圾当命令）；
       - 括号粘贴模式 `\x1b[200~ ... \x1b[201~`：剥离包裹标记，单行粘贴可正常追加，多行粘贴不记录或仅记录非空行；
       - 收到 `\r` 或 `\n` 提交时：若 `!inputDirty` 且 `inputLine.trim()` 非空、且 `!looksLikePasswordPrompt(term.recentOutput)` → 调用 `recordCommandHistory(sessionId, inputLine)`；随后立即清空 `inputLine = ''`、`inputDirty = false`。
   - **入库脱敏与去重（`recordCommandHistory(input, db?)`）**：
     - 对命令行先做 `redactSensitive(trimmed)`（复用 `src/main/ai/risk.ts`），防止 `export API_KEY=...`、`postgres://user:pass@...` 明文落盘。
     - 连续去重：若最新一条记录同 `sessionId` 且 `command` 相同，直接更新其 `executed_at`；否则插入新记录。
     - 容量裁剪：保留最新 `MAX_COMMAND_HISTORY`（2000）条，删除超出部分。
   - **查询与清理**：
     - `listCommandHistory(query?, db?)`：支持 `sessionId` 过滤、`query` 子串过滤（大小写不敏感）、`limit`（默认 200，上限 2000），按 `id DESC` 返回。
     - `deleteCommandHistory(id, db?)`
     - `clearCommandHistory(sessionId?, db?)`
   - 快捷命令直接执行（含 `autoEnter`）经过 `terminalManager.write` 自动走同一路径或显式记一次（避免重复记录：明确只在一个入口记录）。

### 3.3 多标签 / 分屏同步输入

1. **纯目标解析模块（`src/shared/syncInput.ts`）**
   - 状态结构：
     ```ts
     export type SyncInputMode = 'tab' | 'custom'
     export interface SyncInputState {
       enabled: boolean
       mode: SyncInputMode
       customPaneIds: string[]
     }
     ```
   - `resolveSyncTargets(state, activeTabPaneIds, connectedPaneIds): string[]`：
     - `enabled === false` → 返回 `[]`；
     - `mode === 'tab'` → 返回 `activeTabPaneIds` 中所有在 `connectedPaneIds` 里的窗格 ID（去重保序）；
     - `mode === 'custom'` → 返回 `customPaneIds` 中所有在 `connectedPaneIds` 里的窗格 ID。
   - `resolveDispatchTargets(sourcePaneId, state, activeTabPaneIds, connectedPaneIds): string[]`：
     - 若未启用同步输入，或 `sourcePaneId` 不在 `resolveSyncTargets(...)` 内 → 仅返回 `[sourcePaneId]`；
     - 否则返回全部同步目标（保证源窗格一定只发一次，不重复写两次）。
2. **渲染端分发与视觉警示（`registry.ts` / `TerminalPane.tsx` / `App.tsx`）**
   - `terminalRegistry` 持有 `setInputDispatcher((sourcePaneId, data) => void)`（或在 `TerminalInstance.onData` 中回调 `registry.dispatchInput(this.paneId, data)`）：
     - `App.tsx` 将当前 `syncState`、`activeTabPaneIds`、`connectedPaneIds` 同步到 `terminalRegistry`，分发时调用每个目标窗格的 `sendRaw(data)`（直接向对应 `terminalId` 发送 `window.remoteApi.terminal.write`）。
     - 快捷键/快捷命令发送时也走统一的 `sendToActiveOrSynced(text)`，当同步目标数 > 1 时，界面上有明确提示（如「同步输入已开启：将发送到 N 个终端」）。
   - **安全视觉提示**：
     - 工作区顶部工具栏的「同步输入」按钮在开启时高亮警示色并显示数量徽标（如 `同步中 (3)`），点击可展开弹层切换「当前标签全部分屏 / 自定义选择窗格」或一键关闭。
     - 每个处于同步目标集合中的 `TerminalPane` 顶部显示 `SYNC` 徽标与高亮边框，绝不让用户无感群发。

### 3.4 终端日志记录（`src/main/ssh/logger.ts`）

1. **日志管理器 `TerminalLogManager`（支持注入 `baseDir` 与 `now` 便于单测）**
   - 依赖：`fs`、`path`、`sanitizeLocalSegment`（来自 `src/main/sftp/paths.ts`）、`stripTerminalSequences`（来自 `src/main/ssh/shell.ts` 或抽到纯模块避免耦合）。
   - **文件命名**：
     `buildLogFileName(sessionName: string, now?: Date, terminalId?: string)` → `<sanitizeLocalSegment(sessionName || 'session')>_<YYYYMMDD-HHmmss>_<terminalId前6位>.log`。
   - **启动记录 `start(options: { terminalId, sessionId, sessionName, dir?, stripAnsi? }): TerminalLogState`**：
     - 若该 `terminalId` 已在记录中，直接返回当前状态（幂等）。
     - 校验目录：使用 `options.dir || defaultDir`，`fs.mkdirSync(dir, { recursive: true })`。
     - 创建 `fs.createWriteStream(filePath, { flags: 'a', encoding: 'utf8' })`。
     - 写入头部标识行：`=== Remote Terminal Log Started: <ISO时间> | Session: <sessionName> ===\n`。
     - 监听写流 `error` 事件：出错时记录 `state.error`、设置 `recording = false`、关闭流并发出 `state` 事件，**绝不抛出未捕获异常，绝不影响 SSH 终端运行**。
   - **追加数据 `append(terminalId: string, rawText: string)`**：
     - 仅当 `recording === true` 时处理；按 `state.stripAnsi` 决定是否调用 `stripTerminalSequences(rawText)`（并将 `\r\n` 统一为 `\n`，去除孤立 `\r` 覆盖噪声或保留可读行）。
     - 累加 `bytesWritten`，流式写入。
   - **停止与清理**：
     - `stop(terminalId: string): TerminalLogState`：写入尾部时间戳注释 `=== Remote Terminal Log Ended: <ISO时间> ===\n`，关闭流并等待结束（不阻塞主循环），保留最终 `filePath` 和 `bytesWritten` 供用户打开目录查看。
     - `closeAll(): Promise<void>`：应用退出时优雅刷盘并关闭全部活动日志流。
   - **安全打开日志目录**：
     - 维护 `knownLogFiles: Set<string>`（仅允许对本进程本次会话创建/登记过的日志文件路径执行 `shell.showItemInFolder(filePath)`），禁止渲染层传入任意本地路径让主进程打开。
2. **与 `TerminalManager` 联动**
   - `TerminalManager.open()` 成功后，若 `settings.terminalLogEnabled === true`，自动调用 `terminalLogManager.start(...)`（失败时仅记错误状态，不影响终端打开）。
   - `TerminalManager.enqueueOutput()` 与 `finalize()` 的尾部输出均调用 `terminalLogManager.append(terminalId, text)`。
   - `TerminalManager.finalize()` 自动调用 `terminalLogManager.stop(terminalId)`。
   - `src/main/index.ts` 在 `before-quit` 中调用 `terminalLogManager.closeAll()`。

## 4. IPC 协议新增（全白名单 + `isTrustedSender`）

### `src/shared/ipc.ts`
- `IPC`（invoke）：
  - `quickCmdList: 'quickcmd:list'`
  - `quickCmdSave: 'quickcmd:save'`
  - `quickCmdDelete: 'quickcmd:delete'`
  - `historyList: 'history:list'`
  - `historyDelete: 'history:delete'`
  - `historyClear: 'history:clear'`
  - `terminalLogStart: 'terminal:logStart'`
  - `terminalLogStop: 'terminal:logStop'`
  - `terminalLogState: 'terminal:logState'`
  - `terminalLogOpenDir: 'terminal:logOpenDir'`
  - `settingsPickLogDir: 'settings:pickLogDir'`
- `IPC_EVENTS`（主 → 渲染推送）：
  - `terminalLogState: 'terminal:event:logState'`

## 5. 前端 UI 设计

1. **效率抽屉组件 `src/renderer/src/components/EfficiencyPanel.tsx`**（可调高度，与 `SftpPanel` / `MonitorPanel` 同级放在底部抽屉区，互斥或可切换，点击顶部工具栏「快捷命令」开关）：
   - **Tab 1：快捷命令**
     - 左侧/顶部按分组筛选 + 关键词搜索 + 「新建快捷命令」按钮。
     - 每条快捷命令卡片显示名称、分组标签、命令预览（带占位符高亮标记）、以及操作按钮：
       - 「执行」（或当 `autoEnter=false` 时「填入」为主动作，并提供另一按钮）：若含 `{{...}}` 占位符，弹出轻量化参数表单（自动填入默认值，实时预览最终命令，确认后再发送）；同步输入开启时明确提示将发送给 N 个终端。
       - 「编辑」/「删除」。
   - **Tab 2：命令历史**
     - 顶部支持关键词搜索、「仅当前会话 / 全部会话」切换、以及「清空历史」（带确认框）。
     - 列表按最新在前展示命令、时间与所属会话名；每条提供「复制」「填入终端」「重新执行」「删除」。
2. **同步输入控制条（`App.tsx` 工具栏 + `TerminalPane.tsx`）**
   - 工具栏新增「同步输入」按钮：关闭时为常规按钮；开启时为警示样式 `同步中 (N)`，点击展开小弹层可切换：
     - 开启/关闭开关
     - 模式：「当前标签分屏」/「自定义窗格」
     - 窗格勾选列表（仅已连接窗格可选，显示会话名与所在标签）
   - `TerminalPane` 标题栏：
     - 被纳入同步集合时显示 `SYNC` 徽标与警示外框。
     - 新增日志按钮（点击开始/停止日志记录；记录中显示红点与文件大小，悬停显示日志路径，旁附“打开目录”小图标按钮）。
3. **设置弹窗（`App.tsx`）**
   - 新增「终端日志」设置区：自动记录新终端开关、剥离 ANSI 开关、默认日志目录选择（调用 `settings:pickLogDir`）与恢复默认。
4. **国际化**
   - 所有新增 UI 文本和主进程报错/提示完整补齐 `src/renderer/src/i18n.ts` 与 `src/main/i18n.ts` 的英文映射。

## 6. 变更文件清单

| 文件 | 变更内容 |
| --- | --- |
| `src/shared/types.ts` | 新增快捷命令、命令历史、终端日志、同步输入及 `AppSettings` 扩展类型 |
| `src/shared/ipc.ts` | 新增 `quickcmd:*`、`history:*`、`terminal:log*`、`settings:pickLogDir` 与 `terminal:event:logState` |
| `src/shared/quickCommand.ts` | 新增纯占位符提取与模板渲染工具 |
| `src/shared/syncInput.ts` | 新增同步输入目标解析与分发纯函数 |
| `src/main/efficiency/quickCommands.ts` | 快捷命令 SQLite CRUD 与参数校验 |
| `src/main/efficiency/history.ts` | 命令历史 SQLite 存储、2000 条裁剪、去重、防密码提示检测、脱敏与行输入追踪器 |
| `src/main/ssh/logger.ts` | 主进程流式终端日志管理器（ANSI 剥离、Windows 文件名清洗、容错、目录打开白名单） |
| `src/main/ssh/shell.ts` | 接入 `TerminalInputLineTracker` 与 `TerminalLogManager`（open/write/enqueueOutput/finalize） |
| `src/main/store/settings.ts` | 扩展 `terminalLogEnabled` / `terminalLogDir` / `terminalLogStripAnsi` |
| `src/main/ipc/index.ts` / `src/preload/index.ts` / `src/main/index.ts` | 注册新增 IPC 与事件转发、退出时清理日志流 |
| `src/renderer/src/terminal/registry.ts` | 支持同步输入分发钩子与 `sendRaw` 接口 |
| `src/renderer/src/components/EfficiencyPanel.tsx` | 新增快捷命令与命令历史抽屉（含占位符填写弹窗） |
| `src/renderer/src/components/TerminalPane.tsx` | 新增 `SYNC` 警示标记与终端日志启停/打开目录按钮 |
| `src/renderer/src/App.tsx` / `styles.css` | 接入同步输入弹层、效率抽屉、设置页日志配置与样式 |
| `src/main/i18n.ts` / `src/renderer/src/i18n.ts` | 补齐新增中英文翻译 |
| `src/main/efficiency/index.test.mjs` / `package.json` | 新增 `test:efficiency` 并接入聚合 `test` |
| `docs/DESIGN.md` / `docs/README.md` | 完成后同步 M4-A 状态与文档入口 |

## 7. 验收测试矩阵（`src/main/efficiency/index.test.mjs`）

必须使用纯 Node (`node --test` + `node:sqlite` `:memory:` + 临时目录) 覆盖以下 6 大类并全部通过：

1. **快捷命令 CRUD 与校验**：新建、分组排序、更新、删除、空名称/超长命令/无效 ID 校验。
2. **占位符提取与模板渲染**：单/多占位符、`{{key:default}}` 默认值、同名去重、覆盖默认值、缺少必填参数报错。
3. **命令历史与 2000 条上限**：连续重复合并更新时间戳、超 2000 条裁剪最旧记录、按会话和关键词检索、按 ID 删除与按会话/全量清空。
4. **防密码落盘与脱敏**：密码提示行（`password:`、`[sudo] password for ...:`、`Enter passphrase...:`）后跳过采集；含 Ctrl+C / ESC 导航的交互输入不误记；含密钥/URL 凭据的命令经 `redactSensitive` 脱敏后再落库。
5. **终端日志管理器**：Windows 保留名/非法字符清洗（`CON`、`NUL`、`prod:1/a`）、ANSI 剥离模式与原始模式写入、start 幂等、stop 写入结束时间戳并刷盘、写入错误降级不抛异常、非登记路径拒绝打开。
6. **同步输入目标解析**：关闭时仅源窗格、`tab` 模式仅当前标签内已连接窗格、`custom` 模式自动剔除已断开/不存在窗格、源窗格不在同步集合时仅发给源窗格不群发。

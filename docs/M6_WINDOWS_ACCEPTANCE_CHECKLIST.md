# Remote Terminal · Windows 安装与升级验收清单（M6）

> 本文是获准在隔离 Windows 虚拟机中执行的手工验收步骤，不是自动化测试结果。
> 真实安装、升级、卸载和签名验证尚未在本轮执行；受环境限制时在结果表中如实填“未验证”。
> 只用合成资料与独立快照，禁止在日用机或真实用户资料上运行。

## 0. 适用范围与证据边界

| 层级 | 本轮已验证内容 | 需要人工/虚拟机验证的内容 |
| --- | --- | --- |
| 模拟安装调用 | `src/main/updateInstall.test.mjs` 以模拟安装器断言调用次数、复核与失效逻辑 | 真实 NSIS 安装器启动与退出行为 |
| 真实 Electron 交互 | 隔离 `userData` 与 Chromium profile 下的开发版联调（见第 7 节） | 真实打包后安装版的界面交互 |
| 真实安装 / 升级 | 无 | 全新安装、覆盖安装、卸载保留数据、便携版手动更新、真实自动升级 |

- 真正的自动升级需要**独立更高版本**和**可控更新源**；同版本覆盖安装只能证明手动安装流程。
- 构建产物目录 `dist/user-test` 的三件套替换由 `scripts/build-exe.ps1` 调用已有 `scripts/verify-build-artifacts.mjs` 完成；CI 发布工作流还额外检查并上传 `*-setup.exe.blockmap`。两者不是同一套校验，不要互相替代。
- 签名、真实 OpenSSH / RDP 主机、SMB 共享与多显示器不在本清单的可自动验证范围，单列待验。

## 1. 前置条件

1. 准备一台**获准使用的隔离 Windows 10/11 x64 虚拟机**，先创建干净快照。
2. 准备以下合成材料（不要复制真实资料）：
   - 原版 `0.5.0`（数据库 v6）安装包与一段合成用户数据目录；
   - 修订版 `0.5.0+20261230`（数据库 v8）安装包或源码构建产物；
   - 便携版 `*-portable.exe`；
   - 隔离目录 `C:\M6-Lab\userdata`、`C:\M6-Lab\backup`、`C:\M6-Lab\evidence`。
3. 在 `%APPDATA%`、`%LOCALAPPDATA%`、开始菜单与桌面记录安装前快照，便于回滚。
4. 准备一个只指向回环地址的测试 SSH 服务或仅在界面中打开设置/更新提示，不需要真实主机凭据。
5. 确认记录证据方式：截图命名规则 `NN-step-描述.png`，日志直接保存到 `evidence\`，不要只写“已通过”。

### 1.1 构建与产物核对

在仓库根执行：

```powershell
npm run typecheck
npm run build
# 无参数运行会打印用法；实际校验在替换 dist/user-test 时执行
node scripts/verify-build-artifacts.mjs --source <新产物目录> --dest dist/user-test --version 0.5.0
```

- 本地替换固定目录产物（仅校验并替换 setup/portable/latest.yml 三件套）：
  `scripts/build-exe.ps1` 输出到 `dist/user-test`。
- CI `.github/workflows/release.yml` 额外要求 `*-setup.exe.blockmap`，发布时上传四个资源。
- `electron-builder.yml`：`nsis.oneClick: false`、`allowToChangeInstallationDirectory: true`、`deleteAppDataOnUninstall: false`、`createDesktopShortcut/createStartMenuShortcut: true`、`shortcutName: Remote Terminal`；`portable` 单独产物；`publish` 指向 `dwdw530/remote-terminal`。
- 核对记录写入证据目录：版本来自 `package.json`，MCP `serverInfo.version` 使用 `app.getVersion()`；正式发布时才同步 `package.json`、MCP 版本、`v*` 标签和 `latest.yml`。

## 2. 隔离数据准备

1. 把合成 v6 数据库（`remote-terminal.db`，含测试会话、分组、设置、主机指纹、加密字节、历史和 v6 字段）放入 `C:\M6-Lab\userdata`。
2. 若需要验证 v8 覆盖：准备 v8 数据库并加入一条书签。
3. 每次启动前将 `C:\M6-Lab\userdata` 复制一份到 `backup\NN-before-*`，失败时先保全该目录再回滚虚拟机。
4. 如测试开发版，使用独立目录和独立 Chromium profile（见第 7 节）；不要回落到默认 `%APPDATA%\remote-terminal`。

## 3. 全新安装

| 步骤 | 操作 | 观察点 | 失败恢复 |
| --- | --- | --- | --- |
| 3.1 | 运行 setup，选择默认目录 | 允许自选路径；安装过程无错误弹窗；进程退出正常 | 取消安装；删除本次安装目录与快捷方式 |
| 3.2 | 观察快捷方式 | 桌面和开始菜单均有 `Remote Terminal`；重复安装不产生多个快捷方式 | 手工清理多余快捷方式 |
| 3.3 | 首次启动 | 显示主窗口；无数据库错误提示；`%APPDATA%\remote-terminal\remote-terminal.db` 创建且无 `nul` 异常文件 | 关闭程序，保留目录，记录日志 |
| 3.4 | 打开设置 | 默认中文/英文切换、关闭询问、托盘选项可用 | 记录设置截图 |
| 3.5 | 关闭到托盘再退出 | 托盘模式关闭窗口后进程仍在；真正退出后进程消失 | 任务管理器确认进程退出 |
| 3.6 | 全新数据库读回 | 重启后设置、窗口偏好保持一致 | 恢复备份 |

证据：安装前后截图、`%APPDATA%\remote-terminal` 目录清单、进程列表。

## 4. 自选路径安装

| 步骤 | 操作 | 观察点 | 失败恢复 |
| --- | --- | --- | --- |
| 4.1 | 重新运行 setup，选择 `D:\M6\Remote Terminal` | 安装到指定目录，不写入默认 `Program Files` | 取消并卸载 |
| 4.2 | 启动并查看快捷方式属性 | 快捷方式指向新目录 | 检查 `shortcutName` 是否覆盖旧项 |
| 4.3 | 卸载后观察 | 安装目录删除；用户数据目录仍保留（`deleteAppDataOnUninstall: false`） | 记录残留目录 |
| 4.4 | 重新安装并启动 | 先前合成设置和会话仍在 | 从 `backup\` 恢复 |

## 5. 覆盖迁移与版本核对

| 步骤 | 操作 | 观察点 | 失败恢复 |
| --- | --- | --- | --- |
| 5.1 | 用原版 v0.5.0（v6）安装，写入合成会话/分组/设置/主机指纹/加密字节/历史 | 版本显示 0.5.0，数据库 `schema_version=6` | 记录数据库哈希与快照 |
| 5.2 | 用修订版 v8 同版本覆盖安装 | 启动后数据库升到 v8；会话、分组、设置、指纹、加密字节、历史原样保留；外键检查无异常；书签表存在 | 若启动报数据库错误：先复制 userData 到 evidence，再恢复快照；不得删库重建 |
| 5.3 | 启动已升级的 v8 后，再用旧版 v6 启动（仅隔离虚拟机测试） | 旧版应因未来版本拒绝启动并提示保留数据/匹配版本/备份恢复，不修改数据库 | 记录提示截图和数据库哈希，回滚快照 |
| 5.4 | v8 重开 | 不再迁移，数据不变 | 恢复备份 |
| 5.5 | 运行中取消更新 | 取消后停在当前版本，任务继续运行，不触发安装器 | 记录界面状态 |
| 5.6 | 安装中失败/中断 | 模拟安装器失败或提前结束；退出标志恢复，托盘按原关闭设置恢复；可重试 | 先保全数据，再回滚快照 |
| 5.7 | 卸载并重装 | 用户数据保留，重装后可读取历史；`deleteAppDataOnUninstall: false` 生效 | 从备份恢复 |

> v6/v7→v8 与未来版本阻断已由 `src/main/store/dbInit.test.mjs` 在临时文件覆盖；这里验证真实安装器覆盖路径与界面表现。
> 同版本覆盖只能证明手动安装，不能证明自动升级。

## 6. 便携版与发布核对

| 步骤 | 操作 | 观察点 | 失败恢复 |
| --- | --- | --- | --- |
| 6.1 | 运行 `*-portable.exe` | 启动正常；`PORTABLE_EXECUTABLE_DIR` 存在时按便携版处理 | 关闭进程 |
| 6.2 | 点击检查更新 | 仅只读检查并显示“便携版需手动下载”；不出现自动下载/安装按钮行为 | 记录截图 |
| 6.3 | 手动打开发布页 | 只允许白名单仓库 releases 页面；网络不可用时提示可读 | 记录提示 |
| 6.4 | 核对 `latest.yml` | 只包含 setup 一个条目；版本、SHA-512、大小匹配；便携版不被自动更新选中 | 用 `verify-build-artifacts.mjs` 校验 |

## 7. 隔离开发版联调（真实 Electron 交互）

1. 先构建：`npm run build`。
2. 创建独立目录，例如 `C:\M6-Lab\profile` 与 `C:\M6-Lab\userdata`。
3. 使用独立 `REMOTE_TERMINAL_USER_DATA_DIR` 和独立 Chromium profile 启动开发版/预览版；确认没有写入默认用户目录。
4. 验证：
   - **取消**：有风险确认弹窗时点击取消，不调用安装器，后续任务仍在。
   - **返回处理**：点击“返回处理”后定位到对应风险面板，再次点击安装仍会先请求确认。
   - **确认过期**：保持弹窗超过有效期或重载页面后确认，提示请求失效，不触发安装。
   - **正常重试**：模拟安装器失败后退出标志与托盘恢复，再次安装可重新确认。
   - **重启读回**：重启程序后设置、合成会话、书签仍可读。
   - **零主机连接**：空闲启动后不主动连接任何 SSH 主机（不打开终端/浏览远端目录）。
5. 记录实际按下的按钮、界面文案、截图和进程退出状态；不要把模拟安装器调用记作真实安装。

## 8. 失败恢复与回滚

1. 任何失败先复制 `%APPDATA%\remote-terminal`、安装目录和日志到 `evidence\`，记录时间与步骤号。
2. 安装失败或界面卡死：结束进程，保留目录，必要时回滚虚拟机到步骤 0 的快照；不要删除现有数据库。
3. 数据库版本不兼容：保留原文件，按提示安装匹配版本或从备份目录恢复；严禁删库重建覆盖证据。
4. 产物校验失败：不替换 `dist/user-test`，保留 `scripts/verify-build-artifacts.mjs` 的报错信息；回滚到上一套校验通过的产物。

## 9. 待验与不在本轮范围

- 代码签名（当前未配置 `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD`）、SmartScreen 表现。
- 真实 OpenSSH 服务、RDP 主机、SMB 共享、多显示器行为。
- 真实自动升级链路（需要更高版本 + 受控更新源 + `latest.yml` 发布）。
- 长时连接稳定性结论：短时自动化循环（默认 50 轮，见 `src/main/sftp/stability.test.mjs`）不能替代长时观察；单独长时运行命令：
  `npm run test:workflow` 或
  `RT_STABILITY_ROUNDS=600 node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON src/main/sftp/stability.test.mjs`
  （在 PowerShell 中用 `$env:RT_STABILITY_ROUNDS=600; node ...`，记录实际时长、轮次、错误与资源基线变化）。

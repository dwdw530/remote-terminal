# Remote Terminal

Windows 上的 SSH 客户端。可以分屏连多台主机，在终端旁边传文件、改配置、看 Linux 负载。Windows 会话用系统自带的远程桌面打开。

支持跳板机、端口转发和 SSH 配置导入。AI 助手按需配置，日常连接不需要 API Key。

在「设置 → 外观」选择深色、浅色或跟随系统主题，以及紧凑、标准、宽松三档界面密度，并调整界面文字大小和终端字体、字号、行高。更改会自动保存，已打开的终端立即更新，无需断开 SSH；恢复默认只重置这六项外观，不影响会话和其他设置。
会话栏右边缘与 Agent 面板左边缘各有一条 8px 分隔条：拖动实时调宽，双击恢复默认（左 272px、右 400px），Tab 聚焦后左右键按 8px 步进，拖动中 Esc 取消。宽度保存在 `rt:panel-widths`，窗口变窄时临时收窄并在放大后恢复；不影响终端内部分屏与底部抽屉。

## 下载

在 Releases 里选 Windows x64 版本。安装版下载 `*-setup.exe`，免安装版下载 `*-portable.exe`。当前版本未签名。

用过测试版的话，先退出旧程序，备份 `%APPDATA%\remote-terminal`。首次启动会升级本地数据库。

## 本地运行

使用 Node.js 22 和 pnpm 11。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm test` 运行测试，`pnpm run dist` 在 Windows 上打包到 `dist/`。

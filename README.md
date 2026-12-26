# Remote Terminal

Windows 上的 SSH 客户端。可以分屏连多台主机，在终端旁边传文件、改配置、看 Linux 负载。Windows 会话用系统自带的远程桌面打开。

支持跳板机、端口转发和 SSH 配置导入。AI 助手按需配置，日常连接不需要 API Key。

## 下载

在 Releases 里选 Windows x64 版本。安装版下载 `*-setup.exe`，免安装版下载 `*-portable.exe`。首版未签名。

用过测试版的话，先退出旧程序，备份 `%APPDATA%\remote-terminal`。首次启动会升级本地数据库。

## 本地运行

使用 Node.js 22 和 pnpm 11。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm test` 运行测试，`pnpm run dist` 在 Windows 上打包到 `dist/`。

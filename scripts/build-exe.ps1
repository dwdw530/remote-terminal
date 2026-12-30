# 打包 Windows 安装包与便携版 exe，最终产物输出到固定的 dist\user-test\。
# 中间目录 dist\_build_tmp\（含数百 MB 的 win-unpacked）在打包结束后删除，
# 重复运行只校验并替换 fixed 目录里的三件套，不会按日期或 win-unpacked 累积占盘；
# 缺件、校验失败或替换异常时保留上一轮产物，也不清理目录中的无关文件。
# 用法：powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$distRoot = Join-Path (Get-Location) 'dist'
$outputDir = Join-Path $distRoot 'user-test'
$buildTmp = Join-Path $distRoot '_build_tmp'

if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
  $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
}
if (-not $env:ELECTRON_MIRROR) {
  $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
}

Write-Host '[build-exe] 正在执行 typecheck + 前端构建…'
& pnpm run build
if ($LASTEXITCODE -ne 0) {
  Write-Host '[build-exe] 构建失败，请检查上方日志。' -ForegroundColor Red
  exit $LASTEXITCODE
}

# Prefer a locally installed pnpm Electron dist to avoid re-downloading the zip
# (avoids ECONNRESET). CI has no fixed version path, so only pass the override
# when the directory actually exists.
$builderArgs = @(
  'exec', 'electron-builder', '--win', '--x64', '--publish', 'never',
  '--config.directories.output=dist/_build_tmp'
)
$pnpmDir = Join-Path (Get-Location) 'node_modules\.pnpm'
if (Test-Path $pnpmDir) {
  $electronDist = Get-ChildItem -Path $pnpmDir -Directory -Filter 'electron@*' -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName 'node_modules\electron\dist' } |
    Where-Object { Test-Path (Join-Path $_ 'electron.exe') } |
    Select-Object -First 1
  if ($electronDist) {
    Write-Host "[build-exe] 复用本地 electron dist：$electronDist"
    $builderArgs += "--config.electronDist=$electronDist"
  } else {
    Write-Host '[build-exe] 未检测到本地 electron dist，由 electron-builder 自行处理。'
  }
}

Write-Host '[build-exe] 正在执行 electron-builder 打包…'
if (Test-Path $buildTmp) { Remove-Item $buildTmp -Recurse -Force }
try {
  & pnpm @builderArgs
  if ($LASTEXITCODE -ne 0) {
    Write-Host '[build-exe] 打包失败，请检查上方日志。' -ForegroundColor Red
    exit $LASTEXITCODE
  }

  Write-Host '[build-exe] 正在校验本轮三件套并安全替换固定目录…'
  $verifyScript = Join-Path (Get-Location) 'scripts\verify-build-artifacts.mjs'
  & node $verifyScript --source $buildTmp --dest $outputDir
  if ($LASTEXITCODE -ne 0) {
    Write-Host '[build-exe] 产物校验或替换失败。请检查上方错误和回滚信息，保留目录中的备份文件。' -ForegroundColor Red
    exit $LASTEXITCODE
  }
} finally {
  # Always drop the intermediate win-unpacked tree so repeated builds do not accumulate disk usage.
  if (Test-Path $buildTmp) { Remove-Item $buildTmp -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host '[build-exe] 打包完成，产物位于 dist\user-test\ :' -ForegroundColor Green
Get-ChildItem $outputDir -File | Select-Object Name, Length

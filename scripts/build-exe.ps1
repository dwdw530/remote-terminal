# 打包 Windows 安装包与便携版 exe，产物输出到 dist\。
# 用法：powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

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
$builderArgs = @('exec', 'electron-builder', '--win')
$pnpmDir = Join-Path (Get-Location) 'node_modules\.pnpm'
if (Test-Path $pnpmDir) {
  $electronDist = Get-ChildItem -Path $pnpmDir -Directory -Filter 'electron@*' -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName 'node_modules\electron\dist' } |
    Where-Object { Test-Path (Join-Path $_ 'electron.exe') } |
    Select-Object -First 1
  if ($electronDist) {
    Write-Host "[build-exe] 复用本地 electron dist：$electronDist"
    $builderArgs += "-c.electronDist=$electronDist"
  } else {
    Write-Host '[build-exe] 未检测到本地 electron dist，由 electron-builder 自行处理。'
  }
}

Write-Host '[build-exe] 正在执行 electron-builder 打包…'
& pnpm @builderArgs
if ($LASTEXITCODE -ne 0) {
  Write-Host '[build-exe] 打包失败，请检查上方日志。' -ForegroundColor Red
  exit $LASTEXITCODE
}

Write-Host '[build-exe] 打包完成，产物位于 dist\ :' -ForegroundColor Green
Get-ChildItem (Join-Path $PSScriptRoot '..\dist') -Filter *.exe | Select-Object Name, Length

@echo off
setlocal
cd /d "%~dp0.."

rem electron-builder binaries download from GitHub can time out on some networks;
rem default to the npmmirror mirror unless already set.
if not defined ELECTRON_BUILDER_BINARIES_MIRROR set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
if not defined ELECTRON_MIRROR set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"

echo [build-exe] Running scripts\build-exe.ps1 (typecheck + vite build + electron-builder)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-exe.ps1"
if errorlevel 1 (
  echo [build-exe] Build failed. Check the log above.
  exit /b 1
)

echo.
echo [build-exe] Done. Output files in dist\user-test\ :
dir /b "dist\user-test\*.exe"
dir /b "dist\user-test\latest.yml"
if /i not "%~1"=="nopause" pause
endlocal

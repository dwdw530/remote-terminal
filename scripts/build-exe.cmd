@echo off
setlocal
cd /d "%~dp0.."

rem electron-builder binaries download from GitHub can time out on some networks;
rem default to the npmmirror mirror unless already set.
if not defined ELECTRON_BUILDER_BINARIES_MIRROR set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
if not defined ELECTRON_MIRROR set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"

echo [build-exe] Running typecheck + vite build + electron-builder...
call pnpm run dist
if errorlevel 1 (
  echo [build-exe] Build failed. Check the log above.
  exit /b 1
)

echo.
echo [build-exe] Done. Output files in dist\ :
dir /b dist\*.exe
if /i not "%~1"=="nopause" pause
endlocal

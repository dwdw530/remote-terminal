import { BrowserWindow, Menu, Tray, nativeImage } from 'electron'
import { TRAY_ICON_DATA_URL } from './trayIcon'
import { tr } from './i18n'
import { requestAppExit } from './exitGuard'

let tray: Tray | null = null
let quitting = false

export function setQuitting(value: boolean): void {
  quitting = value
}

export function isQuitting(): boolean {
  return quitting
}

function showMainWindow(): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: tr('显示主窗口'), click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: tr('退出'),
      click: () => requestAppExit('tray')
    }
  ])
}

/** Creates the system tray icon lazily (idempotent). */
export function ensureTray(): Tray {
  if (tray) return tray
  const image = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)
  tray = new Tray(image)
  tray.setToolTip('Remote Terminal')
  tray.setContextMenu(buildTrayMenu())
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())
  return tray
}

/** Rebuilds the tray menu after a language or behavior change. */
export function refreshTrayMenu(): void {
  if (tray) tray.setContextMenu(buildTrayMenu())
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
}

export { showMainWindow }

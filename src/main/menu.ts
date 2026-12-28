import { BrowserWindow, Menu, app, type MenuItemConstructorOptions } from 'electron'
import { IPC_EVENTS } from '@shared/ipc'
import { tr } from './i18n'
import { requestAppExit } from './exitGuard'

function sendAction(action: string): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (win && !win.isDestroyed()) win.webContents.send(IPC_EVENTS.menuAction, action)
}

/** Builds the native application menu with labels localized to the current UI language. */
export function buildAppMenu(): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: tr('文件'),
      submenu: [
        {
          label: tr('新建会话'),
          accelerator: 'CmdOrCtrl+N',
          click: () => sendAction('new-session')
        },
        {
          label: tr('设置'),
          accelerator: 'CmdOrCtrl+,',
          click: () => sendAction('settings')
        },
        {
          label: tr('检查更新…'),
          click: () => sendAction('check-updates')
        },
        { type: 'separator' },
        {
          label: tr('退出'),
          click: () => requestAppExit('menu')
        }
      ]
    },
    {
      label: tr('编辑'),
      submenu: [
        { label: tr('撤销'), role: 'undo' },
        { label: tr('重做'), role: 'redo' },
        { type: 'separator' },
        { label: tr('剪切'), role: 'cut' },
        { label: tr('复制'), role: 'copy' },
        { label: tr('粘贴'), role: 'paste' },
        { label: tr('全选'), role: 'selectAll' }
      ]
    },
    {
      label: tr('视图'),
      submenu: [
        {
          label: tr('快速查找'),
          accelerator: 'CmdOrCtrl+Shift+P',
          click: () => sendAction('quick-find')
        },
        { type: 'separator' },
        { label: tr('重新加载'), role: 'reload' },
        { label: tr('强制重新加载'), role: 'forceReload' },
        { label: tr('开发者工具'), role: 'toggleDevTools' },
        { type: 'separator' },
        { label: tr('实际大小'), role: 'resetZoom' },
        { label: tr('放大'), role: 'zoomIn' },
        { label: tr('缩小'), role: 'zoomOut' },
        { type: 'separator' },
        { label: tr('全屏'), role: 'togglefullscreen' }
      ]
    },
    {
      label: tr('窗口'),
      submenu: [
        { label: tr('最小化'), role: 'minimize' },
        { label: tr('关闭窗口'), role: 'close' }
      ]
    }
  ]
  return Menu.buildFromTemplate(template)
}

export function applyAppMenu(): void {
  Menu.setApplicationMenu(buildAppMenu())
}

export function refreshAppMenu(): void {
  if (!app.isReady()) return
  applyAppMenu()
}

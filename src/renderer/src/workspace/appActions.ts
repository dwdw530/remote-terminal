export type ActionScope = 'global' | 'terminal' | 'selection'

export interface AppActionDef {
  id: string
  labelZh: string
  labelEn: string
  keys: string
  scope: ActionScope
  descriptionZh: string
  descriptionEn: string
  /** Shown on the home page shortcut grid (the original seven hints). */
  home?: boolean
}

/**
 * Single source of truth for keyboard/app actions. The home shortcut grid and
 * the quick-find action list both derive from this list so their labels,
 * shortcuts and explanations cannot drift apart.
 */
export const APP_ACTIONS: readonly AppActionDef[] = [
  {
    id: 'split-horizontal',
    labelZh: '左右分屏',
    labelEn: 'Split horizontally',
    keys: 'Ctrl+Shift+D',
    scope: 'terminal',
    descriptionZh: '将当前窗格左右分屏，新窗格连接同一主机。',
    descriptionEn: 'Split the current pane left/right; the new pane connects to the same host.',
    home: true
  },
  {
    id: 'split-vertical',
    labelZh: '上下分屏',
    labelEn: 'Split vertically',
    keys: 'Ctrl+Shift+E',
    scope: 'terminal',
    descriptionZh: '将当前窗格上下分屏，新窗格连接同一主机。',
    descriptionEn: 'Split the current pane top/bottom; the new pane connects to the same host.',
    home: true
  },
  {
    id: 'terminal-search',
    labelZh: '终端搜索',
    labelEn: 'Terminal search',
    keys: 'Ctrl+Shift+F',
    scope: 'terminal',
    descriptionZh: '在当前终端输出中查找，支持区分大小写、全词与正则。',
    descriptionEn: 'Search the current terminal output with case, whole-word and regex options.',
    home: true
  },
  {
    id: 'ai-diagnose',
    labelZh: 'AI 诊断',
    labelEn: 'AI Diagnose',
    keys: 'Ctrl+Shift+A',
    scope: 'terminal',
    descriptionZh: '把当前选区或最近输出交给 AI Agent 分析，不直接执行远端命令。',
    descriptionEn: 'Send the current selection or recent output to the AI Agent for analysis without running remote commands.',
    home: true
  },
  {
    id: 'copy-paste',
    labelZh: '复制与粘贴',
    labelEn: 'Copy and paste',
    keys: 'Ctrl+Shift+C / V',
    scope: 'selection',
    descriptionZh:
      'Ctrl+Shift+C 复制选区，Ctrl+Shift+V 粘贴；Ctrl+C 有选区时复制，无选区时交给终端（发送中断）。右键有选区时复制，无选区时粘贴。多行、尾随换行或多目标发送前会先确认。',
    descriptionEn:
      'Ctrl+Shift+C copies the selection and Ctrl+Shift+V pastes. Ctrl+C copies when text is selected; with no selection it goes to the terminal (sends interrupt). Right-click copies a selection and pastes when there is none. Multi-line, trailing-newline or multi-target sends ask for confirmation first.',
    home: true
  },
  {
    id: 'switch-tab',
    labelZh: '切换标签',
    labelEn: 'Switch tab',
    keys: 'Ctrl+Tab',
    scope: 'global',
    descriptionZh: '在已打开的标签之间循环切换，Shift 反向。',
    descriptionEn: 'Cycle through open tabs; hold Shift to go backwards.',
    home: true
  },
  {
    id: 'close-pane',
    labelZh: '关闭当前窗格',
    labelEn: 'Close current pane',
    keys: 'Ctrl+Shift+W',
    scope: 'terminal',
    descriptionZh: '关闭当前窗格；已连接的窗格会先说明将中断的终端与仍在运行的任务。',
    descriptionEn: 'Close the current pane; connected panes first explain which terminals will close and which tasks keep running.',
    home: true
  },
  {
    id: 'quick-find',
    labelZh: '快速查找',
    labelEn: 'Quick find',
    keys: 'Ctrl+Shift+P',
    scope: 'global',
    descriptionZh: '查找并切回已打开的窗格、已保存会话、应用操作与快捷键；默认不检索终端输出、聊天、剪贴板或密码。',
    descriptionEn: 'Find and switch back to open panes, saved sessions, app actions and shortcuts. Terminal output, chats, clipboard and passwords are not searched by default.'
  },
  {
    id: 'new-session',
    labelZh: '新建会话',
    labelEn: 'New session',
    keys: 'Ctrl+N',
    scope: 'global',
    descriptionZh: '打开新建会话弹窗，添加 SSH 或 RDP 主机。',
    descriptionEn: 'Open the new session dialog to add an SSH or RDP host.'
  },
  {
    id: 'settings',
    labelZh: '设置',
    labelEn: 'Settings',
    keys: 'Ctrl+,',
    scope: 'global',
    descriptionZh: '打开设置页，调整外观、语言、工作区与 MCP 服务。',
    descriptionEn: 'Open settings for appearance, language, workspace and MCP service.'
  },
  {
    id: 'sync-input',
    labelZh: '同步输入',
    labelEn: 'Sync input',
    keys: '',
    scope: 'global',
    descriptionZh: '向多个已连接终端广播输入；开启后常驻显示目标数，整段发送前会列出实际目标与换行风险。',
    descriptionEn: 'Broadcast input to multiple connected terminals. While on, the target count stays visible and whole-block sends list real targets and newline risks first.'
  },
  {
    id: 'quick-commands',
    labelZh: '快捷命令与命令历史',
    labelEn: 'Quick commands and command history',
    keys: '',
    scope: 'global',
    descriptionZh: '打开快捷命令与命令历史抽屉；发送前遵守同一套目标与换行确认规则。',
    descriptionEn: 'Open quick commands and command history; sends follow the same target and newline confirmation rules.'
  },
  {
    id: 'sftp',
    labelZh: '文件',
    labelEn: 'SFTP files',
    keys: '',
    scope: 'global',
    descriptionZh: '打开 SFTP 文件浏览与上传下载面板。',
    descriptionEn: 'Open the SFTP file browser and transfer panel.'
  },
  {
    id: 'monitor',
    labelZh: '监控',
    labelEn: 'Monitor',
    keys: '',
    scope: 'global',
    descriptionZh: '打开服务器实时监控面板（CPU/内存/磁盘/网络与进程）。',
    descriptionEn: 'Open real-time server monitoring (CPU, memory, disk, network and processes).'
  },
  {
    id: 'port-forward',
    labelZh: '端口转发',
    labelEn: 'Port forwarding',
    keys: '',
    scope: 'global',
    descriptionZh: '打开本地/远程/动态 SOCKS5 端口转发面板。',
    descriptionEn: 'Open local, remote and dynamic SOCKS5 port forwarding.'
  },
  {
    id: 'agent',
    labelZh: 'AI Agent',
    labelEn: 'AI Agent',
    keys: '',
    scope: 'global',
    descriptionZh: '打开右侧 AI Agent 运维助手面板。',
    descriptionEn: 'Open the AI Agent assistant panel on the right.'
  },
  {
    id: 'exec',
    labelZh: '独立 Exec 通道',
    labelEn: 'Standalone Exec channel',
    keys: '',
    scope: 'global',
    descriptionZh: '打开独立 Exec 通道抽屉，运行非交互命令并支持取消。',
    descriptionEn: 'Open the standalone Exec drawer for non-interactive commands with cancel.'
  }
]

export const HOME_ACTIONS: readonly AppActionDef[] = APP_ACTIONS.filter((a) => a.home === true)

export function actionLabel(action: AppActionDef, lang: 'zh' | 'en'): string {
  return lang === 'en' ? action.labelEn : action.labelZh
}

export function actionDescription(action: AppActionDef, lang: 'zh' | 'en'): string {
  return lang === 'en' ? action.descriptionEn : action.descriptionZh
}

export function actionScopeLabel(scope: ActionScope, lang: 'zh' | 'en'): string {
  if (scope === 'terminal') return lang === 'en' ? 'In terminal' : '终端内'
  if (scope === 'selection') return lang === 'en' ? 'Terminal selection' : '终端选区'
  return lang === 'en' ? 'Global' : '全局'
}

/** Searchable text contains both Chinese and English labels/descriptions. */
export function actionSearchText(action: AppActionDef): string {
  return [
    action.id,
    action.labelZh,
    action.labelEn,
    action.keys,
    action.descriptionZh,
    action.descriptionEn,
    actionScopeLabel(action.scope, 'zh'),
    actionScopeLabel(action.scope, 'en')
  ].join(' ')
}

import { EventEmitter } from 'events'
import { getDb } from './db'
import type { AppSettings, AppSettingsPatch } from '@shared/types'

const DEFAULTS: AppSettings = {
  language: 'zh',
  closeAction: 'ask',
  autoCheckUpdates: true,
  autoDownloadUpdates: true,
  ignoredUpdateVersion: null,
  terminalLogEnabled: false,
  terminalLogDir: '',
  terminalLogStripAnsi: true,
  aiSaveHistory: true,
  mcpEnabled: false,
  mcpPort: 18450
}

/** Emits 'changed' with the full AppSettings whenever settings are updated. */
export const settingsEvents = new EventEmitter()

function readSetting(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row ? row.value : null
}

function writeSetting(key: string, value: string): void {
  getDb()
    .prepare(
      'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, value)
}

function deleteSetting(key: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
}

export function getSettings(): AppSettings {
  const language = readSetting('language')
  const closeAction = readSetting('closeAction')
  const autoCheckUpdates = readSetting('autoCheckUpdates')
  const autoDownloadUpdates = readSetting('autoDownloadUpdates')
  const ignoredUpdateVersion = readSetting('ignoredUpdateVersion')
  const terminalLogEnabled = readSetting('terminalLogEnabled')
  const terminalLogDir = readSetting('terminalLogDir')
  const terminalLogStripAnsi = readSetting('terminalLogStripAnsi')
  const aiSaveHistory = readSetting('aiSaveHistory')
  const mcpEnabled = readSetting('mcpEnabled')
  const mcpPortRaw = readSetting('mcpPort')
  const parsedMcpPort = mcpPortRaw ? Number(mcpPortRaw) : NaN
  const mcpPort =
    Number.isInteger(parsedMcpPort) && parsedMcpPort >= 1024 && parsedMcpPort <= 65535
      ? parsedMcpPort
      : 18450
  return {
    language: language === 'en' ? 'en' : 'zh',
    closeAction:
      closeAction === 'tray' || closeAction === 'exit' || closeAction === 'ask' ? closeAction : 'ask',
    autoCheckUpdates: autoCheckUpdates !== 'false',
    autoDownloadUpdates: autoDownloadUpdates !== 'false',
    ignoredUpdateVersion: ignoredUpdateVersion && ignoredUpdateVersion.trim() ? ignoredUpdateVersion.trim() : null,
    terminalLogEnabled: terminalLogEnabled === 'true',
    terminalLogDir: terminalLogDir && terminalLogDir.trim() ? terminalLogDir.trim() : '',
    terminalLogStripAnsi: terminalLogStripAnsi !== 'false',
    aiSaveHistory: aiSaveHistory !== 'false',
    mcpEnabled: mcpEnabled === 'true',
    mcpPort
  }
}

export function updateSettings(payload: unknown): AppSettings {
  if (!payload || typeof payload !== 'object') throw new Error('无效的设置参数')
  const patch = payload as Record<string, unknown>
  if (patch.language !== undefined) {
    if (patch.language !== 'zh' && patch.language !== 'en') throw new Error('无效的语言设置')
    writeSetting('language', patch.language)
  }
  if (patch.closeAction !== undefined) {
    if (patch.closeAction !== 'exit' && patch.closeAction !== 'tray' && patch.closeAction !== 'ask') {
      throw new Error('无效的关闭行为设置')
    }
    writeSetting('closeAction', patch.closeAction)
  }
  if (patch.autoCheckUpdates !== undefined) {
    if (typeof patch.autoCheckUpdates !== 'boolean') throw new Error('无效的自动检查更新设置')
    writeSetting('autoCheckUpdates', patch.autoCheckUpdates ? 'true' : 'false')
  }
  if (patch.autoDownloadUpdates !== undefined) {
    if (typeof patch.autoDownloadUpdates !== 'boolean') throw new Error('无效的自动下载更新设置')
    writeSetting('autoDownloadUpdates', patch.autoDownloadUpdates ? 'true' : 'false')
  }
  if (patch.ignoredUpdateVersion !== undefined) {
    if (patch.ignoredUpdateVersion === null) {
      deleteSetting('ignoredUpdateVersion')
    } else if (typeof patch.ignoredUpdateVersion === 'string') {
      const version = patch.ignoredUpdateVersion.trim()
      if (!version || version.length > 64) throw new Error('无效的忽略版本设置')
      writeSetting('ignoredUpdateVersion', version)
    } else {
      throw new Error('无效的忽略版本设置')
    }
  }
  if (patch.terminalLogEnabled !== undefined) {
    if (typeof patch.terminalLogEnabled !== 'boolean') throw new Error('无效的终端日志开关设置')
    writeSetting('terminalLogEnabled', patch.terminalLogEnabled ? 'true' : 'false')
  }
  if (patch.terminalLogStripAnsi !== undefined) {
    if (typeof patch.terminalLogStripAnsi !== 'boolean') throw new Error('无效的日志 ANSI 剥离设置')
    writeSetting('terminalLogStripAnsi', patch.terminalLogStripAnsi ? 'true' : 'false')
  }
  if (patch.terminalLogDir !== undefined) {
    if (typeof patch.terminalLogDir !== 'string') throw new Error('无效的日志目录设置')
    if (patch.terminalLogDir.includes('\0') || patch.terminalLogDir.length > 500) {
      throw new Error('无效的日志目录设置')
    }
    writeSetting('terminalLogDir', patch.terminalLogDir.trim())
  }
  if (patch.aiSaveHistory !== undefined) {
    if (typeof patch.aiSaveHistory !== 'boolean') throw new Error('无效的 AI 对话历史保存设置')
    writeSetting('aiSaveHistory', patch.aiSaveHistory ? 'true' : 'false')
  }
  if (patch.mcpEnabled !== undefined) {
    if (typeof patch.mcpEnabled !== 'boolean') throw new Error('无效的 MCP 服务开关设置')
    writeSetting('mcpEnabled', patch.mcpEnabled ? 'true' : 'false')
  }
  if (patch.mcpPort !== undefined) {
    if (
      typeof patch.mcpPort !== 'number' ||
      !Number.isInteger(patch.mcpPort) ||
      patch.mcpPort < 1024 ||
      patch.mcpPort > 65535
    ) {
      throw new Error('MCP 监听端口必须在 1024-65535 之间')
    }
    writeSetting('mcpPort', String(patch.mcpPort))
  }
  const next = getSettings()
  const patchKeys = Object.keys(patch).filter(
    (k): k is keyof AppSettingsPatch =>
      k === 'language' ||
      k === 'closeAction' ||
      k === 'autoCheckUpdates' ||
      k === 'autoDownloadUpdates' ||
      k === 'ignoredUpdateVersion' ||
      k === 'terminalLogEnabled' ||
      k === 'terminalLogDir' ||
      k === 'terminalLogStripAnsi' ||
      k === 'aiSaveHistory' ||
      k === 'mcpEnabled' ||
      k === 'mcpPort'
  )
  if (patchKeys.length > 0) settingsEvents.emit('changed', next)
  return next
}

export function resetSettingsDefaults(): AppSettings {
  return DEFAULTS
}

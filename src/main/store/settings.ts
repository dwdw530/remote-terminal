import { EventEmitter } from 'events'
import type { AppSettings, AppSettingsPatch } from '@shared/types'
import {
  DEFAULT_APPEARANCE_SETTINGS,
  parseStoredAppearanceSettings,
  validateAppearancePatch
} from '../../shared/appearance.ts'

const DEFAULTS: AppSettings = {
  ...DEFAULT_APPEARANCE_SETTINGS,
  language: 'zh',
  closeAction: 'ask',
  autoCheckUpdates: true,
  autoDownloadUpdates: true,
  ignoredUpdateVersion: null,
  terminalLogEnabled: false,
  terminalLogDir: '',
  terminalLogStripAnsi: true,
  aiSaveHistory: true,
  restoreWorkspace: false,
  mcpEnabled: false,
  mcpPort: 18450
}

export interface SettingsDb {
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    get(...params: unknown[]): unknown
  }
  exec(sql: string): void
}

let provider: (() => SettingsDb) | null = null

/** Production wiring supplies getDb; tests pass an explicit temp/in-memory database. */
export function setSettingsDbProvider(next: (() => SettingsDb) | null): void {
  provider = next
}

function resolveSettingsDb(): SettingsDb {
  if (!provider) throw new Error('Database not initialized')
  return provider()
}

/** Emits 'changed' with the full AppSettings whenever settings are updated. */
export const settingsEvents = new EventEmitter()

function readSetting(key: string): string | null {
  const row = resolveSettingsDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(key) as { value: string } | undefined
  return row ? row.value : null
}

function writeSetting(db: SettingsDb, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value)
}

function deleteSetting(db: SettingsDb, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key)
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
  const restoreWorkspace = readSetting('restoreWorkspace')
  const mcpEnabled = readSetting('mcpEnabled')
  const mcpPortRaw = readSetting('mcpPort')
  const parsedMcpPort = mcpPortRaw ? Number(mcpPortRaw) : NaN
  const mcpPort =
    Number.isInteger(parsedMcpPort) && parsedMcpPort >= 1024 && parsedMcpPort <= 65535
      ? parsedMcpPort
      : 18450
  return {
    ...parseStoredAppearanceSettings({
      themeMode: readSetting('themeMode'),
      uiDensity: readSetting('uiDensity'),
      uiFontSize: readSetting('uiFontSize'),
      terminalFontFamily: readSetting('terminalFontFamily'),
      terminalFontSize: readSetting('terminalFontSize'),
      terminalLineHeight: readSetting('terminalLineHeight'),
      terminalCursorStyle: readSetting('terminalCursorStyle'),
      terminalCursorBlink: readSetting('terminalCursorBlink'),
      terminalScrollbackLines: readSetting('terminalScrollbackLines')
    }),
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
    restoreWorkspace: restoreWorkspace === 'true',
    mcpEnabled: mcpEnabled === 'true',
    mcpPort
  }
}

type PendingWrite = { key: string; value: string | null }

const SETTINGS_KEYS: readonly (keyof AppSettingsPatch)[] = [
  'themeMode',
  'uiDensity',
  'uiFontSize',
  'terminalFontFamily',
  'terminalFontSize',
  'terminalLineHeight',
  'terminalCursorStyle',
  'terminalCursorBlink',
  'terminalScrollbackLines',
  'language',
  'closeAction',
  'autoCheckUpdates',
  'autoDownloadUpdates',
  'ignoredUpdateVersion',
  'terminalLogEnabled',
  'terminalLogDir',
  'terminalLogStripAnsi',
  'aiSaveHistory',
  'restoreWorkspace',
  'mcpEnabled',
  'mcpPort'
]

/** Validates every field first, then writes all of them so no failure leaves a partial update. */
export function updateSettings(payload: unknown): AppSettings {
  if (!payload || typeof payload !== 'object') throw new Error('无效的设置参数')
  const patch = payload as Record<string, unknown>
  const appearance = validateAppearancePatch(patch)
  const writes: PendingWrite[] = []

  for (const [key, value] of Object.entries(appearance)) {
    writes.push({ key, value: String(value) })
  }
  if (patch.language !== undefined) {
    if (patch.language !== 'zh' && patch.language !== 'en') throw new Error('无效的语言设置')
    writes.push({ key: 'language', value: patch.language })
  }
  if (patch.closeAction !== undefined) {
    if (patch.closeAction !== 'exit' && patch.closeAction !== 'tray' && patch.closeAction !== 'ask') {
      throw new Error('无效的关闭行为设置')
    }
    writes.push({ key: 'closeAction', value: patch.closeAction })
  }
  if (patch.autoCheckUpdates !== undefined) {
    if (typeof patch.autoCheckUpdates !== 'boolean') throw new Error('无效的自动检查更新设置')
    writes.push({ key: 'autoCheckUpdates', value: patch.autoCheckUpdates ? 'true' : 'false' })
  }
  if (patch.autoDownloadUpdates !== undefined) {
    if (typeof patch.autoDownloadUpdates !== 'boolean') throw new Error('无效的自动下载更新设置')
    writes.push({ key: 'autoDownloadUpdates', value: patch.autoDownloadUpdates ? 'true' : 'false' })
  }
  if (patch.ignoredUpdateVersion !== undefined) {
    if (patch.ignoredUpdateVersion === null) {
      writes.push({ key: 'ignoredUpdateVersion', value: null })
    } else if (typeof patch.ignoredUpdateVersion === 'string') {
      const version = patch.ignoredUpdateVersion.trim()
      if (!version || version.length > 64) throw new Error('无效的忽略版本设置')
      writes.push({ key: 'ignoredUpdateVersion', value: version })
    } else {
      throw new Error('无效的忽略版本设置')
    }
  }
  if (patch.terminalLogEnabled !== undefined) {
    if (typeof patch.terminalLogEnabled !== 'boolean') throw new Error('无效的终端日志开关设置')
    writes.push({ key: 'terminalLogEnabled', value: patch.terminalLogEnabled ? 'true' : 'false' })
  }
  if (patch.terminalLogStripAnsi !== undefined) {
    if (typeof patch.terminalLogStripAnsi !== 'boolean') throw new Error('无效的日志 ANSI 剥离设置')
    writes.push({
      key: 'terminalLogStripAnsi',
      value: patch.terminalLogStripAnsi ? 'true' : 'false'
    })
  }
  if (patch.terminalLogDir !== undefined) {
    if (typeof patch.terminalLogDir !== 'string') throw new Error('无效的日志目录设置')
    if (patch.terminalLogDir.includes('\0') || patch.terminalLogDir.length > 500) {
      throw new Error('无效的日志目录设置')
    }
    writes.push({ key: 'terminalLogDir', value: patch.terminalLogDir.trim() })
  }
  if (patch.aiSaveHistory !== undefined) {
    if (typeof patch.aiSaveHistory !== 'boolean') throw new Error('无效的 AI 对话历史保存设置')
    writes.push({ key: 'aiSaveHistory', value: patch.aiSaveHistory ? 'true' : 'false' })
  }
  if (patch.restoreWorkspace !== undefined) {
    if (typeof patch.restoreWorkspace !== 'boolean') throw new Error('无效的工作区恢复设置')
    writes.push({ key: 'restoreWorkspace', value: patch.restoreWorkspace ? 'true' : 'false' })
  }
  if (patch.mcpEnabled !== undefined) {
    if (typeof patch.mcpEnabled !== 'boolean') throw new Error('无效的 MCP 服务开关设置')
    writes.push({ key: 'mcpEnabled', value: patch.mcpEnabled ? 'true' : 'false' })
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
    writes.push({ key: 'mcpPort', value: String(patch.mcpPort) })
  }

  const db = resolveSettingsDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const write of writes) {
      if (write.value === null) deleteSetting(db, write.key)
      else writeSetting(db, write.key, write.value)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The failed statement may already have rolled back the transaction.
    }
    throw error
  }
  const next = getSettings()
  const patchKeys = SETTINGS_KEYS.filter((key) => patch[key] !== undefined)
  if (patchKeys.length > 0) settingsEvents.emit('changed', next)
  return next
}

export function resetSettingsDefaults(): AppSettings {
  return DEFAULTS
}

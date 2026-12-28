import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { AppearanceController } from './appearance.ts'
import {
  getSettings,
  setSettingsDbProvider,
  settingsEvents,
  updateSettings
} from './store/settings.ts'

class FakeNativeTheme {
  constructor(systemDark = true) {
    this.themeSource = 'system'
    this.systemDark = systemDark
    this.emitter = new EventEmitter()
    this.listenerCount = 0
  }

  get shouldUseDarkColors() {
    if (this.themeSource === 'dark') return true
    if (this.themeSource === 'light') return false
    return this.systemDark
  }

  on(event, listener) {
    this.listenerCount += 1
    this.emitter.on(event, listener)
  }

  removeListener(event, listener) {
    this.listenerCount -= 1
    this.emitter.removeListener(event, listener)
  }

  setSystemDark(value) {
    this.systemDark = value
    this.emitter.emit('updated')
  }

  emitUpdated() {
    this.emitter.emit('updated')
  }
}

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return db
}

function setup() {
  const db = createDb()
  setSettingsDbProvider(() => db)
  return db
}

test.afterEach(() => {
  setSettingsDbProvider(null)
})

test('controller resolves fixed and system modes and ignores fixed-mode system events', () => {
  setup()
  const nativeTheme = new FakeNativeTheme(true)
  const controller = new AppearanceController({
    nativeTheme,
    getAppearance: () => getSettings()
  })
  controller.start()
  assert.equal(nativeTheme.listenerCount, 1)

  // Default is dark; system events do not change a fixed mode.
  assert.equal(controller.getSnapshot().resolvedTheme, 'dark')
  nativeTheme.setSystemDark(false)
  assert.equal(controller.getSnapshot().resolvedTheme, 'dark')
  assert.equal(controller.getSnapshot().revision, 1)

  // Switching to system uses the live native preference.
  updateSettings({ themeMode: 'system' })
  let snapshot = controller.syncFromSettings()
  assert.equal(snapshot.resolvedTheme, 'light')
  assert.equal(snapshot.preferences.themeMode, 'system')

  // System change updates memory only and bumps revision.
  nativeTheme.setSystemDark(true)
  snapshot = controller.getSnapshot()
  assert.equal(snapshot.resolvedTheme, 'dark')
  assert.equal(snapshot.preferences.themeMode, 'system')
  assert.equal(snapshot.revision, 3)
  assert.equal(getSettings().themeMode, 'system')

  // Light mode ignores a system event and resolves light.
  updateSettings({ themeMode: 'light' })
  snapshot = controller.syncFromSettings()
  assert.equal(snapshot.resolvedTheme, 'light')
  nativeTheme.setSystemDark(true)
  assert.equal(controller.getSnapshot().resolvedTheme, 'light')
  assert.equal(nativeTheme.themeSource, 'light')

  controller.dispose()
  assert.equal(nativeTheme.listenerCount, 0)
})

test('unchanged appearance does not emit or bump revision', () => {
  setup()
  const nativeTheme = new FakeNativeTheme(true)
  const controller = new AppearanceController({
    nativeTheme,
    getAppearance: () => getSettings()
  })
  controller.start()
  let events = 0
  controller.onChanged(() => {
    events += 1
  })
  controller.syncFromSettings()
  assert.equal(events, 0)
  assert.equal(controller.getSnapshot().revision, 1)

  // Non-appearance setting changes do not affect appearance.
  updateSettings({ language: 'en' })
  controller.syncFromSettings()
  assert.equal(events, 0)

  // Density-only change publishes once.
  updateSettings({ uiDensity: 'compact' })
  controller.syncFromSettings()
  assert.equal(events, 1)
  assert.equal(controller.getSnapshot().revision, 2)
  assert.equal(controller.getSnapshot().preferences.uiDensity, 'compact')
  controller.dispose()
})

test('system events while in system mode emit a single changed snapshot', () => {
  setup()
  const nativeTheme = new FakeNativeTheme(true)
  const controller = new AppearanceController({
    nativeTheme,
    getAppearance: () => getSettings()
  })
  controller.start()
  updateSettings({ themeMode: 'system' })
  controller.syncFromSettings()
  const seen = []
  controller.onChanged((snapshot) => seen.push(snapshot))
  nativeTheme.setSystemDark(false)
  nativeTheme.emitUpdated() // same resolved theme again: no second event
  assert.equal(seen.length, 1)
  assert.equal(seen[0].resolvedTheme, 'light')
  controller.dispose()
})

test('invalid or mixed appearance patches are rejected without partial writes', () => {
  setup()
  const before = getSettings()
  const mixed = [
    { themeMode: 'neon', uiFontSize: 16 },
    { uiDensity: 'dense', terminalFontSize: 16 },
    { themeMode: 'light', terminalFontFamily: 'Unknown Font' },
    { themeMode: 'light', terminalFontSize: 13.25 },
    { uiDensity: 'compact', uiFontSize: 19 },
    { themeMode: 'light', language: 'en', uiDensity: 'bogus' },
    { themeMode: 'light', closeAction: 'bogus' },
    { themeMode: 'dark', uiFontSize: '16' }
  ]
  for (const patch of mixed) {
    assert.throws(() => updateSettings(patch), Error, JSON.stringify(patch))
    const after = getSettings()
    assert.deepEqual(after, before, `partial write for ${JSON.stringify(patch)}`)
  }
  // A valid mixed patch still saves everything.
  const next = updateSettings({ themeMode: 'light', uiDensity: 'compact', uiFontSize: 16 })
  assert.equal(next.themeMode, 'light')
  assert.equal(next.uiDensity, 'compact')
  assert.equal(next.uiFontSize, 16)
})

test('a mid-write failure rolls back every write and emits no change event', () => {
  const db = setup()
  updateSettings({ themeMode: 'dark', ignoredUpdateVersion: '1.2.3', language: 'zh' })
  const before = getSettings()
  const events = []
  const listener = (next) => events.push(next)
  settingsEvents.on('changed', listener)
  try {
    db.exec(
      "CREATE TRIGGER fail_settings_write BEFORE INSERT ON settings WHEN NEW.key = 'mcpPort' BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    assert.throws(
      () => updateSettings({ themeMode: 'light', uiFontSize: 16, mcpPort: 20000 }),
      /disk full/
    )
    assert.deepEqual(getSettings(), before)
    assert.equal(events.length, 0)

    db.exec('DROP TRIGGER fail_settings_write')
    db.exec(
      "CREATE TRIGGER fail_settings_delete BEFORE DELETE ON settings WHEN OLD.key = 'ignoredUpdateVersion' BEGIN SELECT RAISE(ABORT, 'delete blocked'); END"
    )
    assert.throws(
      () => updateSettings({ themeMode: 'light', ignoredUpdateVersion: null }),
      /delete blocked/
    )
    assert.deepEqual(getSettings(), before)
    assert.equal(events.length, 0)

    // After the failures, a normal update commits once and notifies once.
    const next = updateSettings({ themeMode: 'light', uiFontSize: 16 })
    assert.equal(events.length, 1)
    assert.equal(next.themeMode, 'light')
    assert.equal(next.uiFontSize, 16)
  } finally {
    settingsEvents.off('changed', listener)
  }
})

test('old settings without new fields default to dark and standard while keeping fonts', () => {
  const db = createDb()
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('uiFontSize', '15')
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('terminalFontFamily', 'Consolas')
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('terminalFontSize', '14.5')
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('terminalLineHeight', '1.4')
  setSettingsDbProvider(() => db)
  const settings = getSettings()
  assert.equal(settings.themeMode, 'dark')
  assert.equal(settings.uiDensity, 'standard')
  assert.equal(settings.uiFontSize, 15)
  assert.equal(settings.terminalFontFamily, 'Consolas')
  assert.equal(settings.terminalFontSize, 14.5)
  assert.equal(settings.terminalLineHeight, 1.4)
})

test('reset appearance patch restores six fields without touching other settings', () => {
  setup()
  updateSettings({
    themeMode: 'light',
    uiDensity: 'comfortable',
    uiFontSize: 18,
    terminalFontFamily: 'Consolas',
    terminalFontSize: 24,
    terminalLineHeight: 1.8,
    language: 'en',
    mcpPort: 19000,
    terminalLogEnabled: true
  })
  const restored = updateSettings({
    themeMode: 'dark',
    uiDensity: 'standard',
    uiFontSize: 13,
    terminalFontFamily: 'Cascadia Mono',
    terminalFontSize: 13.5,
    terminalLineHeight: 1.24
  })
  assert.equal(restored.themeMode, 'dark')
  assert.equal(restored.uiDensity, 'standard')
  assert.equal(restored.uiFontSize, 13)
  assert.equal(restored.terminalFontFamily, 'Cascadia Mono')
  assert.equal(restored.terminalFontSize, 13.5)
  assert.equal(restored.terminalLineHeight, 1.24)
  assert.equal(restored.language, 'en')
  assert.equal(restored.mcpPort, 19000)
  assert.equal(restored.terminalLogEnabled, true)
})

test('restoreWorkspace defaults off, validates booleans and persists independently of appearance', () => {
  setup()
  const initial = getSettings()
  assert.equal(initial.restoreWorkspace, false)
  assert.equal(initial.aiSaveHistory, true)

  const enabled = updateSettings({ restoreWorkspace: true })
  assert.equal(enabled.restoreWorkspace, true)
  // Other settings remain untouched.
  assert.equal(enabled.aiSaveHistory, true)
  assert.equal(enabled.themeMode, initial.themeMode)

  // Invalid values are rejected without partial writes.
  assert.throws(() => updateSettings({ restoreWorkspace: 'true' }), /无效的工作区恢复设置/)
  assert.throws(
    () => updateSettings({ themeMode: 'light', restoreWorkspace: 1 }),
    /无效的工作区恢复设置/
  )
  assert.equal(getSettings().restoreWorkspace, true)
  assert.equal(getSettings().themeMode, initial.themeMode)

  const disabled = updateSettings({ restoreWorkspace: false })
  assert.equal(disabled.restoreWorkspace, false)
})

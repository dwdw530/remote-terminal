import test from 'node:test'
import assert from 'node:assert/strict'
import {
  APPEARANCE_LIMITS,
  DEFAULT_APPEARANCE_SETTINGS,
  isNewerAppearanceSnapshot,
  normalizeAppearanceSnapshot,
  parseStoredAppearanceSettings,
  validateAppearancePatch
} from './appearance.ts'

test('appearance updates reject invalid types, bounds and fractional steps', () => {
  for (const key of Object.keys(APPEARANCE_LIMITS)) {
    for (const value of [null, true, '', '13', {}, [], NaN, Infinity, -Infinity]) {
      assert.throws(() => validateAppearancePatch({ [key]: value }), Error, `${key}: ${value}`)
    }
  }
  const invalid = {
    uiFontSize: [11, 19, 12.5],
    terminalFontSize: [9.5, 24.5, 13.25],
    terminalLineHeight: [0.99, 1.81, 1.245]
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.throws(() => validateAppearancePatch({ [key]: value }), Error, `${key}: ${value}`)
    }
  }
})

test('terminal font updates reject arbitrary CSS and unapproved font names', () => {
  for (const terminalFontFamily of [
    null,
    true,
    {},
    '',
    'consolas',
    'Unknown Font',
    'Consolas; background: url(https://example.com)',
    "'Cascadia Mono', monospace"
  ]) {
    assert.throws(() => validateAppearancePatch({ terminalFontFamily }), /无效的终端字体设置/)
  }
})

test('damaged stored appearance fields do not discard valid preferences', () => {
  const settings = parseStoredAppearanceSettings({
    uiFontSize: '18',
    terminalFontFamily: 'Unknown Font',
    terminalFontSize: '15.5',
    terminalLineHeight: 'NaN'
  })
  assert.equal(settings.uiFontSize, 18)
  assert.equal(settings.terminalFontSize, 15.5)
  assert.equal(settings.terminalFontFamily, DEFAULT_APPEARANCE_SETTINGS.terminalFontFamily)
  assert.equal(settings.terminalLineHeight, DEFAULT_APPEARANCE_SETTINGS.terminalLineHeight)
})

test('stored fractional font sizes and line heights retain their precision', () => {
  const settings = parseStoredAppearanceSettings({
    uiFontSize: '14',
    terminalFontFamily: 'Consolas',
    terminalFontSize: '13.5',
    terminalLineHeight: '1.24'
  })
  assert.equal(settings.terminalFontSize, 13.5)
  assert.equal(settings.terminalLineHeight, 1.24)
  assert.equal(settings.terminalFontFamily, 'Consolas')
})

test('theme mode and density accept only their documented enums', () => {
  for (const value of ['dark', 'light', 'system']) {
    assert.equal(validateAppearancePatch({ themeMode: value }).themeMode, value)
  }
  for (const value of ['compact', 'standard', 'comfortable']) {
    assert.equal(validateAppearancePatch({ uiDensity: value }).uiDensity, value)
  }
  for (const value of [
    null,
    true,
    0,
    {},
    [],
    '',
    'Dark',
    'auto',
    'dark; color: red',
    'system ',
    'url(https://example.com)'
  ]) {
    assert.throws(() => validateAppearancePatch({ themeMode: value }), /无效的主题模式设置/)
  }
  for (const value of [null, true, 0, {}, [], '', 'Compact', 'normal', 'compact; gap: 0']) {
    assert.throws(() => validateAppearancePatch({ uiDensity: value }), /无效的界面密度设置/)
  }
  // A valid mode does not rescue an invalid density in the same patch.
  assert.throws(
    () => validateAppearancePatch({ themeMode: 'light', uiDensity: 'dense' }),
    /无效的界面密度设置/
  )
})

test('old stored appearance defaults theme and density while keeping fonts', () => {
  const settings = parseStoredAppearanceSettings({
    uiFontSize: '15',
    terminalFontFamily: 'Consolas',
    terminalFontSize: '14.5',
    terminalLineHeight: '1.4'
  })
  assert.equal(settings.themeMode, 'dark')
  assert.equal(settings.uiDensity, 'standard')
  assert.equal(settings.uiFontSize, 15)
  assert.equal(settings.terminalFontFamily, 'Consolas')
  assert.equal(settings.terminalFontSize, 14.5)
  assert.equal(settings.terminalLineHeight, 1.4)
})

test('damaged theme or density falls back alone', () => {
  const settings = parseStoredAppearanceSettings({
    themeMode: 'neon',
    uiDensity: 'comfortable',
    uiFontSize: '16',
    terminalFontFamily: 'Fira Code',
    terminalFontSize: '16',
    terminalLineHeight: '1.5'
  })
  assert.equal(settings.themeMode, 'dark')
  assert.equal(settings.uiDensity, 'comfortable')
  assert.equal(settings.uiFontSize, 16)
  assert.equal(settings.terminalFontFamily, 'Fira Code')
})

test('normalizeAppearanceSnapshot narrows untrusted bootstrap values', () => {
  const fallback = normalizeAppearanceSnapshot(null)
  assert.equal(fallback.resolvedTheme, 'dark')
  assert.equal(fallback.revision, 0)
  assert.equal(fallback.preferences.themeMode, 'dark')
  assert.equal(fallback.preferences.uiDensity, 'standard')

  const narrowed = normalizeAppearanceSnapshot({
    preferences: {
      themeMode: 'system',
      uiDensity: 'compact',
      uiFontSize: 15,
      terminalFontFamily: 'Consolas',
      terminalFontSize: 16,
      terminalLineHeight: 1.5,
      extra: 'ignored'
    },
    resolvedTheme: 'light',
    revision: 7,
    language: 'en'
  })
  assert.deepEqual(narrowed, {
    preferences: {
      themeMode: 'system',
      uiDensity: 'compact',
      uiFontSize: 15,
      terminalFontFamily: 'Consolas',
      terminalFontSize: 16,
      terminalLineHeight: 1.5
    },
    resolvedTheme: 'light',
    revision: 7
  })
  assert.equal('language' in narrowed, false)

  const malformed = normalizeAppearanceSnapshot({
    preferences: { themeMode: 'neon', uiDensity: 'dense', uiFontSize: '15' },
    resolvedTheme: 'blue',
    revision: -2
  })
  assert.equal(malformed.preferences.themeMode, 'dark')
  assert.equal(malformed.preferences.uiDensity, 'standard')
  assert.equal(malformed.preferences.uiFontSize, 13)
  assert.equal(malformed.resolvedTheme, 'dark')
  assert.equal(malformed.revision, 0)
})

test('out-of-order snapshots never overwrite a newer revision', () => {
  const base = {
    preferences: { ...DEFAULT_APPEARANCE_SETTINGS },
    resolvedTheme: 'dark',
    revision: 3
  }
  const newer = {
    preferences: { ...DEFAULT_APPEARANCE_SETTINGS, themeMode: 'light' },
    resolvedTheme: 'light',
    revision: 4
  }
  assert.equal(isNewerAppearanceSnapshot(base, newer), true)
  assert.equal(isNewerAppearanceSnapshot(newer, base), false)
  assert.equal(isNewerAppearanceSnapshot(newer, { ...newer }), false)
  // Same revision with a different resolved theme (system event) still applies.
  assert.equal(
    isNewerAppearanceSnapshot(newer, { ...newer, resolvedTheme: 'dark' }),
    true
  )
})

test('stored appearance accepts range endpoints and recovers absent or invalid numbers', () => {
  for (const endpoint of ['min', 'max']) {
    const settings = parseStoredAppearanceSettings({
      uiFontSize: String(APPEARANCE_LIMITS.uiFontSize[endpoint]),
      terminalFontFamily: 'Fira Code',
      terminalFontSize: String(APPEARANCE_LIMITS.terminalFontSize[endpoint]),
      terminalLineHeight: String(APPEARANCE_LIMITS.terminalLineHeight[endpoint])
    })
    for (const key of Object.keys(APPEARANCE_LIMITS)) {
      assert.equal(settings[key], APPEARANCE_LIMITS[key][endpoint])
    }
  }
  for (const value of [null, '', 'Infinity', 'invalid', '0']) {
    const settings = parseStoredAppearanceSettings({
      uiFontSize: value,
      terminalFontFamily: 'Consolas',
      terminalFontSize: value,
      terminalLineHeight: value
    })
    for (const key of Object.keys(APPEARANCE_LIMITS)) {
      assert.equal(settings[key], DEFAULT_APPEARANCE_SETTINGS[key])
    }
    assert.equal(settings.terminalFontFamily, 'Consolas')
  }
})

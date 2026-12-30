import test from 'node:test'
import assert from 'node:assert/strict'
import {
  APPEARANCE_LIMITS,
  DEFAULT_APPEARANCE_SETTINGS,
  isNewerAppearanceSnapshot,
  normalizeAppearanceSnapshot,
  parseStoredAppearanceSettings,
  pickAppearanceSettings,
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
      terminalLineHeight: 1.5,
      terminalCursorStyle: 'bar',
      terminalCursorBlink: true,
      terminalScrollbackLines: 10000
    },
    resolvedTheme: 'light',
    revision: 7
  })
  assert.equal('language' in narrowed, false)

  const withCursor = normalizeAppearanceSnapshot({
    preferences: {
      themeMode: 'dark',
      terminalCursorStyle: 'block',
      terminalCursorBlink: false,
      terminalScrollbackLines: 2000
    },
    resolvedTheme: 'dark',
    revision: 3
  })
  assert.equal(withCursor.preferences.terminalCursorStyle, 'block')
  assert.equal(withCursor.preferences.terminalCursorBlink, false)
  assert.equal(withCursor.preferences.terminalScrollbackLines, 2000)
  const badCursor = normalizeAppearanceSnapshot({
    preferences: {
      terminalCursorStyle: 'beam',
      terminalCursorBlink: 'yes',
      terminalScrollbackLines: 1234
    },
    resolvedTheme: 'dark',
    revision: 1
  })
  assert.equal(badCursor.preferences.terminalCursorStyle, 'bar')
  assert.equal(badCursor.preferences.terminalCursorBlink, true)
  assert.equal(badCursor.preferences.terminalScrollbackLines, 10000)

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
  // Cursor-only and scrollback-only preference changes are visible at the same revision.
  assert.equal(
    isNewerAppearanceSnapshot(newer, {
      ...newer,
      preferences: { ...newer.preferences, terminalCursorStyle: 'block' }
    }),
    true
  )
  assert.equal(
    isNewerAppearanceSnapshot(newer, {
      ...newer,
      preferences: { ...newer.preferences, terminalCursorBlink: false }
    }),
    true
  )
  assert.equal(
    isNewerAppearanceSnapshot(newer, {
      ...newer,
      preferences: { ...newer.preferences, terminalScrollbackLines: 2000 }
    }),
    true
  )
})

test('cursor and scrollback preferences validate enums, booleans and documented tiers', () => {
  assert.deepEqual(validateAppearancePatch({ terminalCursorStyle: 'block' }), {
    terminalCursorStyle: 'block'
  })
  assert.deepEqual(validateAppearancePatch({ terminalCursorStyle: 'underline' }), {
    terminalCursorStyle: 'underline'
  })
  for (const value of [null, true, 0, {}, [], '', 'Block', 'beam', 'bar; width: 2px']) {
    assert.throws(
      () => validateAppearancePatch({ terminalCursorStyle: value }),
      /无效的终端光标形状设置/
    )
  }
  for (const value of [true, false]) {
    assert.deepEqual(validateAppearancePatch({ terminalCursorBlink: value }), {
      terminalCursorBlink: value
    })
  }
  for (const value of [null, 'true', 1, 0, {}, []]) {
    assert.throws(
      () => validateAppearancePatch({ terminalCursorBlink: value }),
      /无效的终端光标闪烁设置/
    )
  }
  for (const value of [2000, 5000, 10000, 20000]) {
    assert.deepEqual(validateAppearancePatch({ terminalScrollbackLines: value }), {
      terminalScrollbackLines: value
    })
  }
  for (const value of [null, '2000', 0, 1000, 10001, 40000, 2000.5, NaN, Infinity]) {
    assert.throws(
      () => validateAppearancePatch({ terminalScrollbackLines: value }),
      /终端回滚行数只能选择/
    )
  }
  // A valid cursor does not rescue an invalid scrollback tier in the same patch.
  assert.throws(
    () => validateAppearancePatch({ terminalCursorStyle: 'block', terminalScrollbackLines: 1234 }),
    /终端回滚行数只能选择/
  )
})

test('old stored profiles default the cursor group while keeping valid preferences', () => {
  const settings = parseStoredAppearanceSettings({
    terminalFontFamily: 'Consolas',
    terminalFontSize: '14.5',
    terminalLineHeight: '1.4'
  })
  assert.equal(settings.terminalCursorStyle, 'bar')
  assert.equal(settings.terminalCursorBlink, true)
  assert.equal(settings.terminalScrollbackLines, 10000)
  const kept = parseStoredAppearanceSettings({
    terminalCursorStyle: 'underline',
    terminalCursorBlink: 'false',
    terminalScrollbackLines: '20000'
  })
  assert.equal(kept.terminalCursorStyle, 'underline')
  assert.equal(kept.terminalCursorBlink, false)
  assert.equal(kept.terminalScrollbackLines, 20000)
  // Individually damaged cursor fields fall back alone.
  const damaged = parseStoredAppearanceSettings({
    terminalCursorStyle: 'beam',
    terminalCursorBlink: 'maybe',
    terminalScrollbackLines: '1234'
  })
  assert.equal(damaged.terminalCursorStyle, 'bar')
  assert.equal(damaged.terminalCursorBlink, true)
  assert.equal(damaged.terminalScrollbackLines, 10000)
  assert.deepEqual(
    pickAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS, terminalCursorStyle: 'block' }),
    { ...DEFAULT_APPEARANCE_SETTINGS, terminalCursorStyle: 'block' }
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

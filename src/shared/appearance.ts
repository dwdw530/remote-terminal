import type {
  AppearanceSettings,
  ResolvedTheme,
  TerminalCursorStyle,
  ThemeMode,
  TerminalFontFamily,
  UiDensity
} from './types'

export const TERMINAL_FONT_FAMILIES: readonly TerminalFontFamily[] = [
  'Cascadia Mono',
  'Consolas',
  'JetBrains Mono',
  'Fira Code',
  'Sarasa Mono SC',
  'Courier New'
]

export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light', 'system']
export const UI_DENSITIES: readonly UiDensity[] = ['compact', 'standard', 'comfortable']
export const TERMINAL_CURSOR_STYLES: readonly TerminalCursorStyle[] = ['bar', 'block', 'underline']
export const TERMINAL_SCROLLBACK_OPTIONS: readonly number[] = [2000, 5000, 10000, 20000]

/** Defaults for the original six appearance fields (reset scope of "恢复外观默认值"). */
export const DEFAULT_BASE_APPEARANCE_SETTINGS: Readonly<
  Pick<
    AppearanceSettings,
    | 'themeMode'
    | 'uiDensity'
    | 'uiFontSize'
    | 'terminalFontFamily'
    | 'terminalFontSize'
    | 'terminalLineHeight'
  >
> = Object.freeze({
  themeMode: 'dark',
  uiDensity: 'standard',
  uiFontSize: 13,
  terminalFontFamily: 'Cascadia Mono',
  terminalFontSize: 13.5,
  terminalLineHeight: 1.24
})

/** Defaults for the cursor & scrollback group (reset scope of "恢复本组默认值"). */
export const DEFAULT_TERMINAL_PREFERENCE_SETTINGS: Readonly<
  Pick<AppearanceSettings, 'terminalCursorStyle' | 'terminalCursorBlink' | 'terminalScrollbackLines'>
> = Object.freeze({
  terminalCursorStyle: 'bar',
  terminalCursorBlink: true,
  terminalScrollbackLines: 10000
})

export const DEFAULT_APPEARANCE_SETTINGS: Readonly<AppearanceSettings> = Object.freeze({
  ...DEFAULT_BASE_APPEARANCE_SETTINGS,
  ...DEFAULT_TERMINAL_PREFERENCE_SETTINGS
})

export const APPEARANCE_LIMITS = {
  uiFontSize: { min: 12, max: 18, step: 1 },
  terminalFontSize: { min: 10, max: 24, step: 0.5 },
  terminalLineHeight: { min: 1, max: 1.8, step: 0.01 }
} as const

type NumericAppearanceKey = keyof typeof APPEARANCE_LIMITS

const NUMERIC_KEYS: readonly NumericAppearanceKey[] = [
  'uiFontSize',
  'terminalFontSize',
  'terminalLineHeight'
]

const NUMERIC_ERRORS: Record<NumericAppearanceKey, string> = {
  uiFontSize: '界面文字大小必须是 12-18 之间的整数',
  terminalFontSize: '终端字号必须在 10-24 之间，步进为 0.5',
  terminalLineHeight: '终端行高必须在 1.0-1.8 之间，步进为 0.01'
}

function isValidNumber(key: NumericAppearanceKey, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  const { min, max, step } = APPEARANCE_LIMITS[key]
  if (value < min || value > max) return false
  const steps = (value - min) / step
  return Math.abs(steps - Math.round(steps)) < 1e-8
}

function isTerminalFontFamily(value: unknown): value is TerminalFontFamily {
  return TERMINAL_FONT_FAMILIES.some((font) => font === value)
}

function isThemeMode(value: unknown): value is ThemeMode {
  return THEME_MODES.some((mode) => mode === value)
}

function isUiDensity(value: unknown): value is UiDensity {
  return UI_DENSITIES.some((density) => density === value)
}

function isTerminalCursorStyle(value: unknown): value is TerminalCursorStyle {
  return TERMINAL_CURSOR_STYLES.some((style) => style === value)
}

export function isTerminalScrollbackLines(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    TERMINAL_SCROLLBACK_OPTIONS.includes(value)
  )
}

/** Validate all appearance fields before the settings store writes any of them. */
export function validateAppearancePatch(patch: Record<string, unknown>): Partial<AppearanceSettings> {
  const appearance: Partial<AppearanceSettings> = {}
  for (const key of NUMERIC_KEYS) {
    const value = patch[key]
    if (value === undefined) continue
    if (!isValidNumber(key, value)) throw new Error(NUMERIC_ERRORS[key])
    appearance[key] = value
  }
  if (patch.terminalFontFamily !== undefined) {
    if (!isTerminalFontFamily(patch.terminalFontFamily)) throw new Error('无效的终端字体设置')
    appearance.terminalFontFamily = patch.terminalFontFamily
  }
  if (patch.themeMode !== undefined) {
    if (!isThemeMode(patch.themeMode)) throw new Error('无效的主题模式设置')
    appearance.themeMode = patch.themeMode
  }
  if (patch.uiDensity !== undefined) {
    if (!isUiDensity(patch.uiDensity)) throw new Error('无效的界面密度设置')
    appearance.uiDensity = patch.uiDensity
  }
  if (patch.terminalCursorStyle !== undefined) {
    if (!isTerminalCursorStyle(patch.terminalCursorStyle)) throw new Error('无效的终端光标形状设置')
    appearance.terminalCursorStyle = patch.terminalCursorStyle
  }
  if (patch.terminalCursorBlink !== undefined) {
    if (typeof patch.terminalCursorBlink !== 'boolean') throw new Error('无效的终端光标闪烁设置')
    appearance.terminalCursorBlink = patch.terminalCursorBlink
  }
  if (patch.terminalScrollbackLines !== undefined) {
    if (!isTerminalScrollbackLines(patch.terminalScrollbackLines)) {
      throw new Error('终端回滚行数只能选择 2000、5000、10000 或 20000')
    }
    appearance.terminalScrollbackLines = patch.terminalScrollbackLines
  }
  return appearance
}

/** Old profiles and individually damaged values retain safe, usable defaults. */
export function parseStoredAppearanceSettings(
  values: Partial<Record<keyof AppearanceSettings, string | null>>
): AppearanceSettings {
  const uiFontSize = Number(values.uiFontSize)
  const terminalFontSize = Number(values.terminalFontSize)
  const terminalLineHeight = Number(values.terminalLineHeight)
  const terminalScrollbackLines = Number(values.terminalScrollbackLines)
  const blinkRaw = values.terminalCursorBlink
  const terminalCursorBlink =
    blinkRaw === 'true' ? true : blinkRaw === 'false' ? false : DEFAULT_APPEARANCE_SETTINGS.terminalCursorBlink
  return {
    themeMode: isThemeMode(values.themeMode)
      ? values.themeMode
      : DEFAULT_APPEARANCE_SETTINGS.themeMode,
    uiDensity: isUiDensity(values.uiDensity)
      ? values.uiDensity
      : DEFAULT_APPEARANCE_SETTINGS.uiDensity,
    uiFontSize: isValidNumber('uiFontSize', uiFontSize)
      ? uiFontSize
      : DEFAULT_APPEARANCE_SETTINGS.uiFontSize,
    terminalFontFamily: isTerminalFontFamily(values.terminalFontFamily)
      ? values.terminalFontFamily
      : DEFAULT_APPEARANCE_SETTINGS.terminalFontFamily,
    terminalFontSize: isValidNumber('terminalFontSize', terminalFontSize)
      ? terminalFontSize
      : DEFAULT_APPEARANCE_SETTINGS.terminalFontSize,
    terminalLineHeight: isValidNumber('terminalLineHeight', terminalLineHeight)
      ? terminalLineHeight
      : DEFAULT_APPEARANCE_SETTINGS.terminalLineHeight,
    terminalCursorStyle: isTerminalCursorStyle(values.terminalCursorStyle)
      ? values.terminalCursorStyle
      : DEFAULT_APPEARANCE_SETTINGS.terminalCursorStyle,
    terminalCursorBlink,
    terminalScrollbackLines: isTerminalScrollbackLines(terminalScrollbackLines)
      ? terminalScrollbackLines
      : DEFAULT_APPEARANCE_SETTINGS.terminalScrollbackLines
  }
}

/** Selects only the appearance fields from a wider settings object. */
export function pickAppearanceSettings(source: AppearanceSettings): AppearanceSettings {
  return {
    themeMode: source.themeMode,
    uiDensity: source.uiDensity,
    uiFontSize: source.uiFontSize,
    terminalFontFamily: source.terminalFontFamily,
    terminalFontSize: source.terminalFontSize,
    terminalLineHeight: source.terminalLineHeight,
    terminalCursorStyle: source.terminalCursorStyle,
    terminalCursorBlink: source.terminalCursorBlink,
    terminalScrollbackLines: source.terminalScrollbackLines
  }
}

export function sameAppearancePreferences(a: AppearanceSettings, b: AppearanceSettings): boolean {
  return (
    a.themeMode === b.themeMode &&
    a.uiDensity === b.uiDensity &&
    a.uiFontSize === b.uiFontSize &&
    a.terminalFontFamily === b.terminalFontFamily &&
    a.terminalFontSize === b.terminalFontSize &&
    a.terminalLineHeight === b.terminalLineHeight &&
    a.terminalCursorStyle === b.terminalCursorStyle &&
    a.terminalCursorBlink === b.terminalCursorBlink &&
    a.terminalScrollbackLines === b.terminalScrollbackLines
  )
}

/**
 * True when `next` should replace `current`: older revisions are dropped and
 * identical snapshots do not trigger a re-render.
 */
export function isNewerAppearanceSnapshot(
  current: { resolvedTheme: ResolvedTheme; revision: number; preferences: AppearanceSettings },
  next: { resolvedTheme: ResolvedTheme; revision: number; preferences: AppearanceSettings }
): boolean {
  if (next.revision < current.revision) return false
  if (next.revision === current.revision) {
    return (
      next.resolvedTheme !== current.resolvedTheme ||
      !sameAppearancePreferences(current.preferences, next.preferences)
    )
  }
  return true
}

/** Narrows an untrusted snapshot (for example a preload bootstrap argument). */
export function normalizeAppearanceSnapshot(value: unknown): {
  preferences: AppearanceSettings
  resolvedTheme: ResolvedTheme
  revision: number
} {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const prefs =
    record.preferences && typeof record.preferences === 'object'
      ? (record.preferences as Record<string, unknown>)
      : {}
  const parsed = parseStoredAppearanceSettings({
    themeMode: typeof prefs.themeMode === 'string' ? prefs.themeMode : null,
    uiDensity: typeof prefs.uiDensity === 'string' ? prefs.uiDensity : null,
    uiFontSize: typeof prefs.uiFontSize === 'number' ? String(prefs.uiFontSize) : null,
    terminalFontFamily: typeof prefs.terminalFontFamily === 'string' ? prefs.terminalFontFamily : null,
    terminalFontSize:
      typeof prefs.terminalFontSize === 'number' ? String(prefs.terminalFontSize) : null,
    terminalLineHeight:
      typeof prefs.terminalLineHeight === 'number' ? String(prefs.terminalLineHeight) : null,
    terminalCursorStyle:
      typeof prefs.terminalCursorStyle === 'string' ? prefs.terminalCursorStyle : null,
    terminalCursorBlink: typeof prefs.terminalCursorBlink === 'boolean'
      ? String(prefs.terminalCursorBlink)
      : null,
    terminalScrollbackLines:
      typeof prefs.terminalScrollbackLines === 'number'
        ? String(prefs.terminalScrollbackLines)
        : null
  })
  const revision =
    typeof record.revision === 'number' && Number.isInteger(record.revision) && record.revision >= 0
      ? record.revision
      : 0
  return {
    preferences: parsed,
    resolvedTheme: record.resolvedTheme === 'light' ? 'light' : 'dark',
    revision
  }
}

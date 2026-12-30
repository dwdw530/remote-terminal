import { useEffect, useState } from 'react'
import type {
  AppearanceSettings,
  ResolvedTheme,
  ThemeMode,
  UiDensity
} from '@shared/types'
import {
  APPEARANCE_LIMITS,
  DEFAULT_BASE_APPEARANCE_SETTINGS,
  DEFAULT_TERMINAL_PREFERENCE_SETTINGS,
  TERMINAL_CURSOR_STYLES,
  TERMINAL_FONT_FAMILIES,
  TERMINAL_SCROLLBACK_OPTIONS
} from '@shared/appearance'
import { SEARCH_DECORATIONS, TERMINAL_PALETTES } from '@shared/appearanceTheme'
import { TERMINAL_FONT_STACKS } from '../terminal/theme'
import { t, useLanguage } from '../i18n'

interface AppearanceSettingsSectionProps {
  settings: AppearanceSettings
  resolvedTheme: ResolvedTheme
  onChange: (
    patch: Partial<AppearanceSettings>
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  /** Number of existing terminal panes whose scrollback cap differs from the new-terminal default. */
  differingScrollbackCount?: number
  /** Number of open terminal panes (excluding pending placeholders). */
  openTerminalCount?: number
  /** Scrolls the cursor & scrollback group into view when opened from a pane's gear button. */
  focusTerminalPreferences?: boolean
}

function numberOptions({ min, max, step }: { min: number; max: number; step: number }): number[] {
  return Array.from({ length: Math.round((max - min) / step) + 1 }, (_, index) =>
    Number((min + index * step).toFixed(2))
  )
}

const UI_FONT_SIZES = numberOptions(APPEARANCE_LIMITS.uiFontSize)
const TERMINAL_FONT_SIZES = numberOptions(APPEARANCE_LIMITS.terminalFontSize)
const TERMINAL_LINE_HEIGHTS = numberOptions(APPEARANCE_LIMITS.terminalLineHeight)

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: 'dark', label: 'Obsidian 深色' },
  { value: 'light', label: '浅色' },
  { value: 'system', label: '跟随系统' }
]

const DENSITY_OPTIONS: Array<{ value: UiDensity; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'comfortable', label: '宽松' }
]

const CURSOR_STYLE_LABELS: Record<(typeof TERMINAL_CURSOR_STYLES)[number], string> = {
  bar: '竖线',
  block: '方块',
  underline: '下划线'
}

const ANSI_SWATCHES: Array<{ name: string; normal: keyof typeof TERMINAL_PALETTES.dark; bright: keyof typeof TERMINAL_PALETTES.dark }> = [
  { name: '黑', normal: 'black', bright: 'brightBlack' },
  { name: '红', normal: 'red', bright: 'brightRed' },
  { name: '绿', normal: 'green', bright: 'brightGreen' },
  { name: '黄', normal: 'yellow', bright: 'brightYellow' },
  { name: '蓝', normal: 'blue', bright: 'brightBlue' },
  { name: '品红', normal: 'magenta', bright: 'brightMagenta' },
  { name: '青', normal: 'cyan', bright: 'brightCyan' },
  { name: '白', normal: 'white', bright: 'brightWhite' }
]

export function AppearanceSettingsSection({
  settings,
  resolvedTheme,
  onChange,
  differingScrollbackCount = 0,
  openTerminalCount = 0,
  focusTerminalPreferences = false
}: AppearanceSettingsSectionProps): React.JSX.Element {
  useLanguage()
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    if (!focusTerminalPreferences) return
    document.getElementById('appearance-terminal-preferences')?.scrollIntoView({ block: 'start' })
  }, [focusTerminalPreferences])

  async function save(
    patch: Partial<AppearanceSettings>,
    successMessage = '已保存并应用'
  ): Promise<void> {
    setSaving(true)
    setFeedback('')
    try {
      const result = await onChange(patch)
      if (result.ok) {
        setFeedback(successMessage)
      } else {
        setFeedback(t('保存失败：{error}', { error: result.error }))
      }
    } catch (err) {
      setFeedback(t('保存失败：{error}', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setSaving(false)
    }
  }

  const cursorSummary = `${t(CURSOR_STYLE_LABELS[settings.terminalCursorStyle])} · ${
    settings.terminalCursorBlink ? t('闪烁') : t('常亮')
  }`
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const previewAnimated = settings.terminalCursorBlink && !prefersReducedMotion

  const palette = TERMINAL_PALETTES[resolvedTheme]
  // ANSI black/bright black would vanish on the dark terminal background, so
  // those samples use a light contrasting chip backdrop (white samples already
  // contrast against both terminal backgrounds).
  const blackSampleBackdrop = resolvedTheme === 'dark' ? palette.brightWhite : palette.background

  return (
    <div className="appearance-settings">
      <p className="appearance-hint">
        {t('更改会自动保存并立即应用，无需断开 SSH 连接。')}
      </p>
      <fieldset className="appearance-section" disabled={saving}>
        <legend>{t('应用界面')}</legend>
        <label htmlFor="appearance-theme-mode">
          {t('主题模式')}
          <select
            id="appearance-theme-mode"
            aria-describedby="appearance-theme-hint"
            value={settings.themeMode}
            onChange={(e) => void save({ themeMode: e.target.value as ThemeMode })}
          >
            {THEME_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{t(option.label)}</option>
            ))}
          </select>
        </label>
        <p id="appearance-theme-hint" className="appearance-hint">
          {settings.themeMode === 'system'
            ? t('当前使用：{theme}', {
                theme: resolvedTheme === 'light' ? t('浅色') : t('Obsidian 深色')
              })
            : t('应用界面、终端、搜索高亮和监控图表会一起切换。')}
        </p>
        <label htmlFor="appearance-ui-density">
          {t('界面密度')}
          <select
            id="appearance-ui-density"
            aria-describedby="appearance-density-hint"
            value={settings.uiDensity}
            onChange={(e) => void save({ uiDensity: e.target.value as UiDensity })}
          >
            {DENSITY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{t(option.label)}</option>
            ))}
          </select>
        </label>
        <p id="appearance-density-hint" className="appearance-hint">
          {t('只调整控件与间距，不改变文字大小。')}
        </p>
        <label htmlFor="appearance-ui-font-size">
          {t('界面文字大小')}
          <select
            id="appearance-ui-font-size"
            aria-describedby="appearance-ui-hint"
            value={settings.uiFontSize}
            onChange={(e) => void save({ uiFontSize: Number(e.target.value) })}
          >
            {UI_FONT_SIZES.map((size) => <option key={size} value={size}>{size}px</option>)}
          </select>
        </label>
        <p id="appearance-ui-hint" className="appearance-hint">
          {t('调整侧边栏、工具栏、弹窗和状态栏，不改变终端字符大小。')}
        </p>
      </fieldset>
      <fieldset className="appearance-section" disabled={saving}>
        <legend>{t('终端文字')}</legend>
        <p className="appearance-hint">
          {t('终端外观设置对所有已打开和今后打开的终端生效。')}
        </p>
        <label htmlFor="appearance-terminal-font-family">
          {t('终端字体')}
          <select
            id="appearance-terminal-font-family"
            aria-describedby="appearance-font-hint"
            value={settings.terminalFontFamily}
            onChange={(e) => void save({
              terminalFontFamily: e.target.value as AppearanceSettings['terminalFontFamily']
            })}
          >
            {TERMINAL_FONT_FAMILIES.map((font) => <option key={font} value={font}>{font}</option>)}
          </select>
        </label>
        <p id="appearance-font-hint" className="appearance-hint">
          {t('使用本机已安装的字体；未安装时回退到可用的等宽字体。')}
        </p>
        <div className="form-grid">
          <label htmlFor="appearance-terminal-font-size">
            {t('终端字号')}
            <select
              id="appearance-terminal-font-size"
              aria-describedby="appearance-terminal-font-size-hint"
              value={settings.terminalFontSize}
              onChange={(e) => void save({ terminalFontSize: Number(e.target.value) })}
            >
              {TERMINAL_FONT_SIZES.map((size) => <option key={size} value={size}>{size}px</option>)}
            </select>
          </label>
          <label htmlFor="appearance-terminal-line-height">
            {t('终端行高')}
            <select
              id="appearance-terminal-line-height"
              value={settings.terminalLineHeight}
              onChange={(e) => void save({ terminalLineHeight: Number(e.target.value) })}
            >
              {TERMINAL_LINE_HEIGHTS.map((height) => (
                <option key={height} value={height}>{height.toFixed(2)}×</option>
              ))}
            </select>
          </label>
        </div>
        <p id="appearance-terminal-font-size-hint" className="appearance-hint">
          {t('终端内按 Ctrl＋滚轮调整，所有终端同步。')}
        </p>
      </fieldset>
      <fieldset
        className="appearance-section"
        id="appearance-terminal-preferences"
        disabled={saving}
      >
        <legend>{t('光标与回滚')}</legend>
        <div className="form-grid">
          <label htmlFor="appearance-terminal-cursor-style">
            {t('光标形状')}
            <select
              id="appearance-terminal-cursor-style"
              aria-describedby="appearance-cursor-hint"
              value={settings.terminalCursorStyle}
              onChange={(e) =>
                void save(
                  {
                    terminalCursorStyle:
                      e.target.value as AppearanceSettings['terminalCursorStyle']
                  },
                  '默认光标已更新'
                )
              }
            >
              {TERMINAL_CURSOR_STYLES.map((style) => (
                <option key={style} value={style}>
                  {t(CURSOR_STYLE_LABELS[style])}
                </option>
              ))}
            </select>
          </label>
          <label className="appearance-check" htmlFor="appearance-terminal-cursor-blink">
            <input
              id="appearance-terminal-cursor-blink"
              type="checkbox"
              checked={settings.terminalCursorBlink}
              onChange={(e) =>
                void save(
                  { terminalCursorBlink: e.target.checked },
                  '默认光标已更新'
                )
              }
            />
            {t('闪烁')}
          </label>
        </div>
        <p id="appearance-cursor-hint" className="appearance-hint">
          {t('所有终端立即采用新的默认光标。程序可临时改变光标。')}
        </p>
        <label htmlFor="appearance-terminal-scrollback">
          {t('新终端回滚行数')}
          <select
            id="appearance-terminal-scrollback"
            aria-describedby="appearance-scrollback-hint"
            value={settings.terminalScrollbackLines}
            onChange={(e) =>
              void save(
                { terminalScrollbackLines: Number(e.target.value) },
                '已保存，新建终端时生效'
              )
            }
          >
            {TERMINAL_SCROLLBACK_OPTIONS.map((lines) => (
              <option key={lines} value={lines}>
                {lines.toLocaleString('en-US')} {t('行')}
              </option>
            ))}
          </select>
        </label>
        <p id="appearance-scrollback-hint" className="appearance-hint">
          {t('每个终端单独保留，行数越多，占用的内存越多。')}
        </p>
        {openTerminalCount > 0 && differingScrollbackCount > 0 && (
          <p className="appearance-hint" data-testid="appearance-scrollback-diff">
            {t('{different} 个已打开的终端沿用原上限，重连也不变；本设置对新终端生效。', {
              different: differingScrollbackCount
            })}
          </p>
        )}
        <div className="appearance-reset">
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={saving}
            onClick={() =>
              void save(DEFAULT_TERMINAL_PREFERENCE_SETTINGS, '已恢复本组默认值')
            }
          >
            {t('恢复本组默认值')}
          </button>
          <span className="appearance-hint">
            {t('仅重置光标形状、闪烁和新终端回滚行数，不清空任何终端输出。')}
          </span>
        </div>
      </fieldset>
      <div
        className="appearance-preview"
        style={
          {
            '--terminal-preview-bg': palette.background,
            '--terminal-preview-fg': palette.foreground,
            '--terminal-preview-accent': palette.cursor
          } as React.CSSProperties
        }
      >
        <div className="appearance-preview-title">
          {t('终端预览（静态示例，非实时连接）')}
        </div>
        <pre style={{
          fontFamily: TERMINAL_FONT_STACKS[settings.terminalFontFamily],
          fontSize: settings.terminalFontSize,
          lineHeight: settings.terminalLineHeight
        }}>
          <span className="appearance-preview-prompt">ops@remote:~$</span>
          {' ls\nconfig.yaml  logs/\n'}
          {t('中文显示 · 0123456789')}
          <span
            className={`appearance-preview-cursor cursor-${settings.terminalCursorStyle}${
              previewAnimated ? ' is-blinking' : ''
            }`}
            aria-hidden="true"
          />
        </pre>
        <div className="appearance-hint" data-testid="appearance-cursor-summary">
          {t('光标预览：{summary}', { summary: cursorSummary })}
        </div>
        <div
          className="appearance-preview-ansi"
          style={{
            fontFamily: TERMINAL_FONT_STACKS[settings.terminalFontFamily],
            fontSize: settings.terminalFontSize,
            lineHeight: settings.terminalLineHeight
          }}
        >
          {ANSI_SWATCHES.map((swatch) => {
            const backdrop =
              swatch.normal === 'black' || swatch.normal === 'brightBlack'
                ? blackSampleBackdrop
                : palette.background
            return (
              <span key={swatch.name} className="appearance-ansi-item">
                <span
                  className="appearance-ansi-chip"
                  style={{ color: palette[swatch.normal], background: backdrop }}
                >
                  {t(swatch.name)}
                </span>
                <span
                  className="appearance-ansi-chip"
                  style={{ color: palette[swatch.bright], background: backdrop }}
                >
                  {t(swatch.name)}
                </span>
              </span>
            )
          })}
          <span className="appearance-ansi-item">
            <span
              className="appearance-ansi-chip appearance-ansi-inverse"
              style={{ color: palette.black, background: palette.white }}
            >
              {t('黑底')}
            </span>
            <span
              className="appearance-ansi-chip appearance-ansi-inverse"
              style={{ color: palette.brightWhite, background: palette.black }}
            >
              {t('白底')}
            </span>
          </span>
        </div>
        <div
          className="appearance-preview-search"
          style={{
            fontFamily: TERMINAL_FONT_STACKS[settings.terminalFontFamily],
            fontSize: settings.terminalFontSize,
            color: palette.foreground
          }}
        >
          <span
            className="appearance-search-match"
            style={{
              background: SEARCH_DECORATIONS[resolvedTheme].matchBackground,
              outlineColor: SEARCH_DECORATIONS[resolvedTheme].matchBorder
            }}
          >
            {t('匹配高亮')}
          </span>
          <span
            className="appearance-search-active"
            style={{
              background: SEARCH_DECORATIONS[resolvedTheme].activeMatchBackground,
              outlineColor: SEARCH_DECORATIONS[resolvedTheme].activeMatchBorder
            }}
          >
            {t('当前匹配')}
          </span>
        </div>
      </div>
      <div className="appearance-reset">
        <button
          type="button"
          className="btn-ghost btn-xs"
          disabled={saving}
          onClick={() => void save(DEFAULT_BASE_APPEARANCE_SETTINGS, '已恢复默认外观')}
        >
          {t('恢复外观默认值')}
        </button>
        <span className="appearance-hint">
          {t('仅重置主题、密度、界面文字和终端字体字号行高；不影响光标与回滚、语言、会话、凭据、日志、AI、MCP 或运行中任务。')}
        </span>
      </div>
      <p className="appearance-feedback appearance-hint" role="status" aria-live="polite">
        {saving ? t('保存中…') : feedback ? t(feedback) : t('设置会自动保存')}
      </p>
    </div>
  )
}

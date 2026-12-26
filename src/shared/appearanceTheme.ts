import type { ResolvedTheme } from './types'

/**
 * Pure appearance palette data shared by the main process (window background),
 * the renderer (charts/preview) and the terminal registry. CSS mirrors these
 * values in styles.css for :root[data-theme='dark'|'light'].
 */
export interface ThemeColors {
  bgRoot: string
  bgSurface: string
  bgElevated: string
  bgTerminal: string
  bgInput: string
  border: string
  borderStrong: string
  text: string
  textDim: string
  textFaint: string
  accent: string
  accentStrong: string
  ok: string
  warn: string
  danger: string
  paneBar: string
  statusBar: string
}

export const THEME_COLORS: Readonly<Record<ResolvedTheme, ThemeColors>> = Object.freeze({
  dark: Object.freeze({
    bgRoot: '#090c10',
    bgSurface: '#0f141b',
    bgElevated: '#151c26',
    bgTerminal: '#0b0e14',
    bgInput: '#0a0e14',
    border: '#1e2736',
    borderStrong: '#2d3a4f',
    text: '#e2e8f0',
    textDim: '#8b9bb4',
    textFaint: '#8493ab',
    accent: '#38bdf8',
    accentStrong: '#0ea5e9',
    ok: '#4ade80',
    warn: '#f59e0b',
    danger: '#f87171',
    paneBar: '#101620',
    statusBar: '#0b0f15'
  }),
  light: Object.freeze({
    bgRoot: '#f3f6fa',
    bgSurface: '#ffffff',
    bgElevated: '#edf2f8',
    bgTerminal: '#fbfcfe',
    bgInput: '#ffffff',
    border: '#d7e0ea',
    borderStrong: '#b8c7d8',
    text: '#1b2a3d',
    textDim: '#4b6078',
    textFaint: '#52677f',
    accent: '#006faa',
    accentStrong: '#005b8f',
    ok: '#18743f',
    warn: '#9c6100',
    danger: '#b9383e',
    paneBar: '#eff4fa',
    statusBar: '#eaf0f7'
  })
})

export interface TerminalPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  selectionInactiveBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

/** Obsidian dark stays the reference palette; the light palette is tuned for #fbfcfe. */
export const TERMINAL_PALETTES: Readonly<Record<ResolvedTheme, TerminalPalette>> = Object.freeze({
  dark: Object.freeze({
    background: '#0b0e14',
    foreground: '#dbe4f0',
    cursor: '#38bdf8',
    cursorAccent: '#0b0e14',
    selectionBackground: 'rgba(56, 189, 248, 0.28)',
    selectionInactiveBackground: 'rgba(148, 163, 184, 0.18)',
    black: '#1c212b',
    red: '#f07178',
    green: '#87d37c',
    yellow: '#e6b450',
    blue: '#59c2ff',
    magenta: '#d2a6ff',
    cyan: '#73d0ff',
    white: '#cbd5e1',
    brightBlack: '#5c6773',
    brightRed: '#ff8a8f',
    brightGreen: '#aae682',
    brightYellow: '#ffd580',
    brightBlue: '#7ccfff',
    brightMagenta: '#dfbfff',
    brightCyan: '#95e6cb',
    brightWhite: '#f8fafc'
  }),
  light: Object.freeze({
    background: '#fbfcfe',
    foreground: '#1b2a3d',
    cursor: '#006faa',
    cursorAccent: '#fbfcfe',
    selectionBackground: 'rgba(0, 111, 170, 0.20)',
    selectionInactiveBackground: 'rgba(75, 96, 120, 0.16)',
    black: '#263445',
    red: '#b33b42',
    green: '#24703c',
    yellow: '#886100',
    blue: '#215fba',
    magenta: '#86449c',
    cyan: '#146d84',
    white: '#586b82',
    brightBlack: '#5e6f83',
    brightRed: '#c12f3b',
    brightGreen: '#167243',
    brightYellow: '#8d5b00',
    brightBlue: '#0b64c7',
    brightMagenta: '#8943a4',
    brightCyan: '#006e89',
    brightWhite: '#203147'
  })
})

/** SearchAddon requires #RRGGBB for backgrounds; borders/ruler follow theme roles. */
export interface SearchDecorationPalette {
  matchBackground: string
  matchBorder: string
  matchOverviewRuler: string
  activeMatchBackground: string
  activeMatchBorder: string
  activeMatchColorOverviewRuler: string
}

export const SEARCH_DECORATIONS: Readonly<Record<ResolvedTheme, SearchDecorationPalette>> =
  Object.freeze({
    dark: Object.freeze({
      matchBackground: '#473b24',
      matchBorder: 'rgba(230, 180, 80, 0.55)',
      matchOverviewRuler: '#e6b450',
      activeMatchBackground: '#164d68',
      activeMatchBorder: '#38bdf8',
      activeMatchColorOverviewRuler: '#38bdf8'
    }),
    light: Object.freeze({
      matchBackground: '#fff0bd',
      matchBorder: 'rgba(156, 97, 0, 0.55)',
      matchOverviewRuler: '#9c6100',
      activeMatchBackground: '#cde8f7',
      activeMatchBorder: '#006faa',
      activeMatchColorOverviewRuler: '#006faa'
    })
  })


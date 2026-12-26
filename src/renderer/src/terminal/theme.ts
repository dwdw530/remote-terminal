import type { ITheme } from '@xterm/xterm'
import type { ResolvedTheme, TerminalFontFamily } from '@shared/types'
import {
  SEARCH_DECORATIONS,
  TERMINAL_PALETTES,
  type SearchDecorationPalette
} from '@shared/appearanceTheme'

const FALLBACK_FONT_STACK =
  "'Cascadia Mono', 'JetBrains Mono', 'Fira Code', 'Sarasa Mono SC', Consolas, 'Courier New', monospace"

export const TERMINAL_FONT_STACKS: Readonly<Record<TerminalFontFamily, string>> = {
  'Cascadia Mono': FALLBACK_FONT_STACK,
  Consolas: `Consolas, ${FALLBACK_FONT_STACK}`,
  'JetBrains Mono': `'JetBrains Mono', ${FALLBACK_FONT_STACK}`,
  'Fira Code': `'Fira Code', ${FALLBACK_FONT_STACK}`,
  'Sarasa Mono SC': `'Sarasa Mono SC', ${FALLBACK_FONT_STACK}`,
  'Courier New': `'Courier New', ${FALLBACK_FONT_STACK}`
}

/** Shared palette objects; never mutate or clone per terminal instance. */
export function terminalThemeFor(resolvedTheme: ResolvedTheme): ITheme {
  return TERMINAL_PALETTES[resolvedTheme]
}

export function searchDecorationsFor(resolvedTheme: ResolvedTheme): SearchDecorationPalette {
  return SEARCH_DECORATIONS[resolvedTheme]
}

import { EventEmitter } from 'events'
import type {
  AppearanceSettings,
  AppearanceStateSnapshot,
  ResolvedTheme,
  ThemeMode
} from '../shared/types'
import { pickAppearanceSettings } from '../shared/appearance.ts'

export interface NativeThemeLike {
  themeSource: string
  readonly shouldUseDarkColors: boolean
  on(event: 'updated', listener: () => void): unknown
  removeListener(event: 'updated', listener: () => void): unknown
}

export interface AppearanceControllerDeps {
  nativeTheme: NativeThemeLike
  getAppearance: () => AppearanceSettings
}

/**
 * Single source of truth for the resolved theme. The main process mirrors the
 * saved mode into nativeTheme.themeSource, resolves the effective theme from
 * nativeTheme.shouldUseDarkColors and publishes immutable snapshots. System
 * theme changes only update the in-memory snapshot; they never write settings.
 */
export class AppearanceController {
  private readonly nativeTheme: NativeThemeLike
  private readonly getAppearance: () => AppearanceSettings
  private readonly emitter = new EventEmitter()
  private snapshot: AppearanceStateSnapshot
  private listening = false
  private disposed = false

  private readonly onNativeUpdated = (): void => {
    if (this.disposed) return
    this.refresh()
  }

  constructor(deps: AppearanceControllerDeps) {
    this.nativeTheme = deps.nativeTheme
    this.getAppearance = deps.getAppearance
    const preferences = pickAppearanceSettings(this.getAppearance())
    this.applyThemeSource(preferences.themeMode)
    this.snapshot = {
      preferences,
      resolvedTheme: this.resolveTheme(preferences.themeMode),
      revision: 1
    }
  }

  /** Registers the single nativeTheme listener; safe to call once at startup. */
  start(): void {
    if (this.listening || this.disposed) return
    this.nativeTheme.on('updated', this.onNativeUpdated)
    this.listening = true
  }

  getSnapshot(): AppearanceStateSnapshot {
    return {
      preferences: { ...this.snapshot.preferences },
      resolvedTheme: this.snapshot.resolvedTheme,
      revision: this.snapshot.revision
    }
  }

  /**
   * Re-reads persisted appearance after a settings update. Only publishes when
   * the visible appearance actually changed.
   */
  syncFromSettings(): AppearanceStateSnapshot {
    if (this.disposed) return this.getSnapshot()
    const preferences = pickAppearanceSettings(this.getAppearance())
    this.applyThemeSource(preferences.themeMode)
    const resolvedTheme = this.resolveTheme(preferences.themeMode)
    const previous = this.snapshot
    if (
      previous.resolvedTheme === resolvedTheme &&
      samePreferences(previous.preferences, preferences)
    ) {
      return this.getSnapshot()
    }
    this.snapshot = {
      preferences,
      resolvedTheme,
      revision: previous.revision + 1
    }
    this.emitter.emit('changed', this.getSnapshot())
    return this.getSnapshot()
  }

  onChanged(listener: (snapshot: AppearanceStateSnapshot) => void): () => void {
    this.emitter.on('changed', listener)
    return () => {
      this.emitter.removeListener('changed', listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.listening) {
      this.nativeTheme.removeListener('updated', this.onNativeUpdated)
      this.listening = false
    }
    this.emitter.removeAllListeners()
  }

  /** System theme events while in fixed mode do not change the resolved theme. */
  private refresh(): void {
    const resolvedTheme = this.resolveTheme(this.snapshot.preferences.themeMode)
    if (resolvedTheme === this.snapshot.resolvedTheme) return
    this.snapshot = {
      preferences: this.snapshot.preferences,
      resolvedTheme,
      revision: this.snapshot.revision + 1
    }
    this.emitter.emit('changed', this.getSnapshot())
  }

  private applyThemeSource(mode: ThemeMode): void {
    if (this.nativeTheme.themeSource !== mode) {
      this.nativeTheme.themeSource = mode
    }
  }

  private resolveTheme(mode: ThemeMode): ResolvedTheme {
    if (mode === 'dark') return 'dark'
    if (mode === 'light') return 'light'
    return this.nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  }
}

function samePreferences(a: AppearanceSettings, b: AppearanceSettings): boolean {
  return (
    a.themeMode === b.themeMode &&
    a.uiDensity === b.uiDensity &&
    a.uiFontSize === b.uiFontSize &&
    a.terminalFontFamily === b.terminalFontFamily &&
    a.terminalFontSize === b.terminalFontSize &&
    a.terminalLineHeight === b.terminalLineHeight
  )
}

import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import type {
  AppearanceSettings,
  AppearanceStateSnapshot,
  NegotiatedInfo,
  ResolvedTheme,
  TerminalDataEvent,
  TerminalExitEvent
} from '@shared/types'
import { DEFAULT_APPEARANCE_SETTINGS } from '@shared/appearance'
import { searchDecorationsFor, TERMINAL_FONT_STACKS, terminalThemeFor } from './theme'
import { TerminalWheelAccumulator } from './fontWheel'
import { normalizePasteNewlines } from '@shared/sendGuard'
import { t } from '../i18n'

export type PaneConnectionStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error'
export type RendererKind = 'webgl' | 'dom'

export interface PaneSnapshot {
  status: PaneConnectionStatus
  message: string
  renderer: RendererKind
  cols: number
  rows: number
  terminalId: string | null
  negotiated?: NegotiatedInfo
  searchResultIndex: number
  searchResultCount: number
  /** True once any remote output or local notice has been written to this terminal. */
  hasOutput: boolean
  /** Scrollback cap fixed when this xterm instance was created. */
  scrollbackLines: number
}

export interface ShortcutHooks {
  onToggleSearch: () => void
  onSplitHorizontal: () => void
  onSplitVertical: () => void
  onAiDiagnose: () => void
  /** Ctrl+wheel over this terminal: positive zooms in, negative zooms out. */
  onAdjustTerminalFontSize?: (steps: number) => void
  /** Whole-block paste requested via Ctrl+V / right-click / native menu. */
  onPasteClipboard?: () => void
  /** Paste event carrying clipboard text directly (native menu / browser paste). */
  onPasteText?: (text: string) => void
  /** Global quick find shortcut requested from inside the terminal. */
  onQuickFind?: () => void
}

interface EarlyQueue {
  chunks: TerminalDataEvent[]
  exit?: TerminalExitEvent
}

const WRITE_BATCH_MS = 16

/** Runtime appearance consumed by every terminal: fonts plus resolved theme. */
export interface TerminalRuntimeAppearance extends AppearanceSettings {
  resolvedTheme: ResolvedTheme
}

export class TerminalInstance {
  readonly paneId: string
  readonly sessionId: string
  readonly hostEl: HTMLDivElement
  readonly term: Terminal

  private readonly fitAddon: FitAddon
  private readonly searchAddon: SearchAddon
  private webglAddon: WebglAddon | null = null
  private opened = false
  private disposed = false
  private readonly wheelAccumulator = new TerminalWheelAccumulator()
  private readonly onWindowKeyUp = (ev: KeyboardEvent): void => {
    if (ev.key === 'Control' || ev.code === 'ControlLeft' || ev.code === 'ControlRight') {
      this.wheelAccumulator.reset()
    }
  }
  private readonly onWindowBlur = (): void => {
    this.wheelAccumulator.reset()
  }
  /**
   * Capture paste events before xterm's hidden textarea listener so native
   * menu Paste (role: paste) and browser paste obey the same send guard as
   * Ctrl+V and right-click.
   */
  private readonly onHostPaste = (ev: ClipboardEvent): void => {
    if (this.disposed) return
    const text =
      ev.clipboardData?.getData('text/plain') ?? ev.clipboardData?.getData('text') ?? ''
    if (!text) return
    ev.preventDefault()
    ev.stopPropagation()
    // The pane hook routes through the send guard; never paste bypassing it.
    this.hooks?.onPasteText?.(text)
  }
  /**
   * xterm 6.0's scrollable element consumes wheel events in the bubble phase
   * (and stops propagation) once scrollback exists, so listen in the capture
   * phase on the host before the terminal's own wheel handling.
   */
  private readonly onHostWheel = (ev: WheelEvent): void => {
    if (this.disposed) return
    const result = this.wheelAccumulator.feed(ev)
    if (result.handled) {
      // Consume the gesture so Chrome never zooms the page and xterm neither
      // scrolls nor encodes a remote mouse wheel report.
      ev.preventDefault()
      ev.stopPropagation()
      if (result.steps !== 0) this.hooks?.onAdjustTerminalFontSize?.(result.steps)
      return
    }
    // Other Ctrl combinations (Shift/Alt/Meta, horizontal or zero delta) do
    // not change font size, but must not trigger Chrome page zoom either.
    // Leaving propagation intact still lets xterm handle the event normally.
    if (ev.ctrlKey) ev.preventDefault()
  }

  private terminalId: string | null = null
  private lastSentCols = 0
  private lastSentRows = 0
  private pendingChunks: string[] = []
  private pendingBytes = 0
  private flushTimer: number | null = null
  private connecting = false

  private snapshot: PaneSnapshot = {
    status: 'idle',
    message: '',
    renderer: 'dom',
    cols: 80,
    rows: 24,
    terminalId: null,
    searchResultIndex: -1,
    searchResultCount: 0,
    hasOutput: false,
    scrollbackLines: DEFAULT_APPEARANCE_SETTINGS.terminalScrollbackLines
  }

  private listeners = new Set<(snap: PaneSnapshot) => void>()
  private hooks: ShortcutHooks | null = null
  private readonly registry: TerminalRegistry
  private resolvedTheme: ResolvedTheme
  private searchQuery: {
    term: string
    direction: 'next' | 'prev'
    opts: Omit<ISearchOptions, 'decorations'>
  } | null = null
  private searchMatchPosition: { start: { x: number; y: number }; end: { x: number; y: number } } | null = null

  constructor(
    registry: TerminalRegistry,
    paneId: string,
    sessionId: string,
    appearance: TerminalRuntimeAppearance
  ) {
    this.registry = registry
    this.paneId = paneId
    this.sessionId = sessionId
    this.resolvedTheme = appearance.resolvedTheme
    this.snapshot = { ...this.snapshot, scrollbackLines: appearance.terminalScrollbackLines }

    this.hostEl = document.createElement('div')
    this.hostEl.className = 'xterm-host'

    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: appearance.terminalCursorBlink,
      cursorStyle: appearance.terminalCursorStyle,
      fontFamily: TERMINAL_FONT_STACKS[appearance.terminalFontFamily],
      fontSize: appearance.terminalFontSize,
      lineHeight: appearance.terminalLineHeight,
      scrollback: appearance.terminalScrollbackLines,
      fastScrollSensitivity: 5,
      smoothScrollDuration: 0,
      theme: terminalThemeFor(appearance.resolvedTheme)
    })

    this.fitAddon = new FitAddon()
    this.searchAddon = new SearchAddon({ highlightLimit: 1000 })
    this.term.loadAddon(this.fitAddon)
    this.term.loadAddon(this.searchAddon)

    this.searchAddon.onDidChangeResults((ev) => {
      this.patchSnapshot({
        searchResultIndex: ev.resultIndex,
        searchResultCount: ev.resultCount
      })
    })

    this.term.onData((data) => {
      if (!this.terminalId || this.snapshot.status !== 'connected') return
      this.registry.dispatchInput(this.paneId, data)
    })

    this.term.attachCustomKeyEventHandler((ev) => {
      if (
        ev.type === 'keyup' &&
        (ev.key === 'Control' || ev.code === 'ControlLeft' || ev.code === 'ControlRight')
      ) {
        this.wheelAccumulator.reset()
        return true
      }
      if (ev.type !== 'keydown') return true
      const mod = ev.ctrlKey && !ev.altKey && !ev.metaKey

      // Ctrl+Shift+C: always copy current selection.
      if (mod && ev.shiftKey && ev.code === 'KeyC') {
        const text = this.term.getSelection()
        if (text) void navigator.clipboard.writeText(text)
        ev.preventDefault()
        return false
      }

      // Ctrl+C with active selection copies without sending SIGINT; no selection passes \x03 through.
      if (mod && !ev.shiftKey && ev.code === 'KeyC' && this.term.hasSelection()) {
        const text = this.term.getSelection()
        if (text) void navigator.clipboard.writeText(text)
        this.term.clearSelection()
        ev.preventDefault()
        return false
      }

      // Ctrl+Shift+V or Ctrl+V: paste from clipboard using xterm bracketed paste support.
      if (mod && ev.code === 'KeyV') {
        void this.pasteFromClipboard()
        ev.preventDefault()
        return false
      }

      // Ctrl+Shift+P: open global quick find.
      if (mod && ev.shiftKey && ev.code === 'KeyP') {
        this.hooks?.onQuickFind?.()
        ev.preventDefault()
        return false
      }

      // Ctrl+Shift+F: open/focus terminal search.
      if (mod && ev.shiftKey && ev.code === 'KeyF') {
        this.hooks?.onToggleSearch()
        ev.preventDefault()
        return false
      }

      // Ctrl+Shift+D / Ctrl+Shift+E: split horizontal / vertical.
      if (mod && ev.shiftKey && ev.code === 'KeyD') {
        this.hooks?.onSplitHorizontal()
        ev.preventDefault()
        return false
      }
      if (mod && ev.shiftKey && ev.code === 'KeyE') {
        this.hooks?.onSplitVertical()
        ev.preventDefault()
        return false
      }

      // Ctrl+Shift+A: AI diagnose current selection (or default prompt).
      if (mod && ev.shiftKey && ev.code === 'KeyA') {
        this.hooks?.onAiDiagnose()
        ev.preventDefault()
        return false
      }

      return true
    })

    this.hostEl.addEventListener('wheel', this.onHostWheel, { capture: true, passive: false })
    this.hostEl.addEventListener('paste', this.onHostPaste, { capture: true })
    window.addEventListener('keyup', this.onWindowKeyUp, true)
    window.addEventListener('blur', this.onWindowBlur)
  }

  getSnapshot(): PaneSnapshot {
    return this.snapshot
  }

  /** Sends raw input to this pane's SSH terminal channel (used by sync dispatch). */
  sendRaw(data: string): boolean {
    if (this.disposed || !this.terminalId || this.snapshot.status !== 'connected') return false
    window.remoteApi.terminal.write({ terminalId: this.terminalId, data })
    return true
  }

  subscribe(listener: (snap: PaneSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setHooks(hooks: ShortcutHooks | null): void {
    this.hooks = hooks
  }

  applyAppearance(appearance: TerminalRuntimeAppearance): void {
    if (this.disposed) return
    const fontFamily = TERMINAL_FONT_STACKS[appearance.terminalFontFamily]
    const options = this.term.options
    const fontChanged =
      options.fontFamily !== fontFamily ||
      options.fontSize !== appearance.terminalFontSize ||
      options.lineHeight !== appearance.terminalLineHeight
    const themeChanged = this.resolvedTheme !== appearance.resolvedTheme
    const cursorChanged =
      options.cursorStyle !== appearance.terminalCursorStyle ||
      options.cursorBlink !== appearance.terminalCursorBlink
    // Scrollback is fixed per xterm instance on purpose: changing the default
    // must not truncate output that is already being searched or selected.
    if (!fontChanged && !themeChanged && !cursorChanged) return
    if (fontChanged) {
      options.fontFamily = fontFamily
      options.fontSize = appearance.terminalFontSize
      options.lineHeight = appearance.terminalLineHeight
    }
    if (cursorChanged) {
      options.cursorStyle = appearance.terminalCursorStyle
      options.cursorBlink = appearance.terminalCursorBlink
    }
    if (themeChanged) {
      this.resolvedTheme = appearance.resolvedTheme
      options.theme = terminalThemeFor(appearance.resolvedTheme)
      this.refreshSearchDecorations()
    }
    if (fontChanged) this.fit()
  }

  mount(container: HTMLElement): void {
    if (this.disposed) return
    if (this.hostEl.parentElement !== container) {
      container.replaceChildren(this.hostEl)
    }
    if (!this.opened) {
      this.term.open(this.hostEl)
      this.opened = true
      this.attachWebgl()
    }
    this.fit()
  }

  focus(): void {
    if (!this.disposed && this.opened) {
      this.term.focus()
    }
  }

  fit(): { cols: number; rows: number } {
    if (this.disposed || !this.opened) {
      return { cols: this.snapshot.cols, rows: this.snapshot.rows }
    }
    const { clientWidth, clientHeight } = this.hostEl
    if (clientWidth < 20 || clientHeight < 20) {
      return { cols: this.snapshot.cols, rows: this.snapshot.rows }
    }
    try {
      this.fitAddon.fit()
    } catch {
      return { cols: this.snapshot.cols, rows: this.snapshot.rows }
    }
    const cols = this.term.cols
    const rows = this.term.rows
    if (cols !== this.snapshot.cols || rows !== this.snapshot.rows) {
      this.patchSnapshot({ cols, rows })
    }
    this.syncRemoteSize()
    return { cols, rows }
  }

  async connect(isReconnect = false): Promise<void> {
    if (this.disposed || this.connecting) return
    this.connecting = true

    if (isReconnect && this.opened) {
      this.term.write(`\r\n\x1b[90m── ${t('── 正在重新建立 SSH 终端连接… ──')} ──\x1b[0m\r\n`)
    }

    this.patchSnapshot({ status: 'connecting', message: '' })
    const { cols, rows } = this.fit()

    const res = await window.remoteApi.terminal.open({
      sessionId: this.sessionId,
      cols,
      rows,
      term: 'xterm-256color'
    })
    this.connecting = false

    if (this.disposed) {
      if (res.ok) {
        this.registry.unbindTerminal(res.data.terminalId)
        void window.remoteApi.terminal.close(res.data.terminalId)
      }
      return
    }

    if (!res.ok) {
      this.patchSnapshot({ status: 'error', message: res.error, terminalId: null })
      return
    }

    this.terminalId = res.data.terminalId
    this.lastSentCols = cols
    this.lastSentRows = rows
    this.patchSnapshot({
      status: 'connected',
      message: '',
      terminalId: res.data.terminalId,
      negotiated: res.data.negotiated
    })

    this.registry.bindTerminal(res.data.terminalId, this)
    this.fit()
    this.focus()
  }

  async pasteFromClipboard(): Promise<void> {
    if (this.disposed || this.snapshot.status !== 'connected') return
    // The pane hook routes through the send guard; never paste bypassing it.
    this.hooks?.onPasteClipboard?.()
  }

  /**
   * Sends pasted text using this terminal's own bracketed-paste mode, so a
   * source pane's wrapping characters are never copied to targets with a
   * different mode.
   */
  sendPasteText(text: string): boolean {
    if (this.disposed || !this.terminalId || this.snapshot.status !== 'connected') return false
    const normalized = normalizePasteNewlines(text)
    const payload = this.term.modes.bracketedPasteMode
      ? `\x1b[200~${normalized}\x1b[201~`
      : normalized
    if (!payload) return false
    window.remoteApi.terminal.write({ terminalId: this.terminalId, data: payload })
    return true
  }

  /** Returns the visible scrollback/buffer text for "copy on close" actions. */
  getBufferText(): string {
    if (this.disposed) return ''
    const buffer = this.term.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buffer.length; i += 1) {
      const line = buffer.getLine(i)
      lines.push(line ? line.translateToString(true) : '')
    }
    return lines.join('\n').replace(/[ \t]+$/gm, '').trimEnd()
  }

  copySelection(): boolean {
    const text = this.term.getSelection()
    if (!text) return false
    void navigator.clipboard.writeText(text)
    return true
  }

  find(term: string, direction: 'next' | 'prev', opts: Omit<ISearchOptions, 'decorations'>): boolean {
    if (!term) {
      this.clearSearch()
      return false
    }
    this.searchQuery = { term, direction, opts }
    const fullOpts: ISearchOptions = {
      ...opts,
      decorations: searchDecorationsFor(this.resolvedTheme)
    }
    const found =
      direction === 'next'
        ? this.searchAddon.findNext(term, fullOpts)
        : this.searchAddon.findPrevious(term, fullOpts)
    this.searchMatchPosition = this.term.getSelectionPosition() ?? null
    return found
  }

  clearSearch(): void {
    this.searchQuery = null
    this.searchMatchPosition = null
    this.searchAddon.clearDecorations()
    this.patchSnapshot({ searchResultIndex: -1, searchResultCount: 0 })
  }

  /**
   * Re-runs the active query with the new theme's decorations. clearDecorations()
   * drops the selection, so the current match (or the user's own selection) is
   * restored immediately; when the selection is the active match, findPrevious
   * re-finds it at the same position without scrolling.
   */
  private refreshSearchDecorations(): void {
    if (!this.searchQuery) return
    const { term, opts } = this.searchQuery
    const selection = this.term.getSelectionPosition() ?? null
    const rangeLength = (
      range: { start: { x: number; y: number }; end: { x: number; y: number } } | null
    ): number =>
      range
        ? (range.end.y - range.start.y) * this.term.cols + (range.end.x - range.start.x)
        : 0
    const selectionIsMatch =
      selection !== null &&
      this.searchMatchPosition !== null &&
      selection.start.x === this.searchMatchPosition.start.x &&
      selection.start.y === this.searchMatchPosition.start.y
    const userSelection = selection && !selectionIsMatch ? selection : null
    // Keep the current match as the incremental anchor so the active index
    // survives the decoration refresh; fall back to a user selection if any.
    const anchor = selectionIsMatch ? selection : (this.searchMatchPosition ?? selection)
    this.searchAddon.clearDecorations()
    if (anchor) {
      this.term.select(anchor.start.x, anchor.start.y, Math.max(1, rangeLength(anchor)))
    }
    // The runtime accepts a third { noScroll } argument that the typings omit.
    const addon = this.searchAddon as SearchAddon & {
      findPrevious(term: string, options: ISearchOptions, extra: { noScroll: boolean }): boolean
    }
    addon.findPrevious(
      term,
      { ...opts, decorations: searchDecorationsFor(this.resolvedTheme), incremental: true },
      { noScroll: true }
    )
    if (userSelection) {
      // The user had selected unrelated text; keep that selection intact.
      this.term.select(userSelection.start.x, userSelection.start.y, Math.max(1, rangeLength(userSelection)))
    } else if (this.term.getSelectionPosition()) {
      this.searchMatchPosition = this.term.getSelectionPosition() ?? null
    }
  }

  /** Called by TerminalRegistry when data arrives for this pane's active channel. */
  handleRemoteData(event: TerminalDataEvent): void {
    if (this.disposed) return
    if (!this.snapshot.hasOutput && event.data) {
      this.patchSnapshot({ hasOutput: true })
    }
    this.pendingChunks.push(event.data)
    this.pendingBytes += event.bytes
    if (this.flushTimer === null) {
      this.flushTimer = window.setTimeout(() => {
        this.flushTimer = null
        this.flushPending()
      }, WRITE_BATCH_MS)
    }
  }

  handleRemoteExit(event: TerminalExitEvent): void {
    if (this.disposed || this.terminalId !== event.terminalId) return
    this.flushPending()
    this.registry.unbindTerminal(event.terminalId)
    this.terminalId = null

    const parts: string[] = []
    if (event.reason) parts.push(event.reason)
    if (typeof event.code === 'number') parts.push(t('退出码 {code}', { code: event.code }))
    if (event.signal) parts.push(t('信号 {signal}', { signal: event.signal }))
    const summary = parts.length > 0 ? parts.join(' · ') : t('终端会话已结束')

    if (this.opened) {
      this.term.write(`\r\n\x1b[33m── ${summary} ──\x1b[0m\r\n`)
    }
    this.patchSnapshot({
      status: 'disconnected',
      message: summary,
      terminalId: null,
      hasOutput: true
    })
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.wheelAccumulator.reset()
    this.hostEl.removeEventListener('wheel', this.onHostWheel, { capture: true })
    this.hostEl.removeEventListener('paste', this.onHostPaste, { capture: true })
    window.removeEventListener('keyup', this.onWindowKeyUp, true)
    window.removeEventListener('blur', this.onWindowBlur)
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.terminalId) {
      const tid = this.terminalId
      this.terminalId = null
      this.registry.unbindTerminal(tid)
      void window.remoteApi.terminal.close(tid)
    }
    this.webglAddon?.dispose()
    this.webglAddon = null
    this.term.dispose()
    this.hostEl.remove()
    this.listeners.clear()
  }

  private attachWebgl(): void {
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        webgl.dispose()
        if (this.webglAddon === webgl) {
          this.webglAddon = null
          this.patchSnapshot({ renderer: 'dom' })
        }
      })
      this.term.loadAddon(webgl)
      this.webglAddon = webgl
      this.patchSnapshot({ renderer: 'webgl' })
    } catch {
      this.webglAddon = null
      this.patchSnapshot({ renderer: 'dom' })
    }
  }

  private flushPending(): void {
    if (this.disposed || this.pendingChunks.length === 0) return
    const payload =
      this.pendingChunks.length === 1 ? this.pendingChunks[0] : this.pendingChunks.join('')
    const bytes = this.pendingBytes
    const tid = this.terminalId
    this.pendingChunks = []
    this.pendingBytes = 0

    // Ack back to main only after xterm.js finishes parsing this batch.
    this.term.write(payload, () => {
      if (tid && !this.disposed) {
        window.remoteApi.terminal.ack({ terminalId: tid, bytes })
      }
    })
  }

  private syncRemoteSize(): void {
    if (!this.terminalId || this.snapshot.status !== 'connected') return
    const cols = this.term.cols
    const rows = this.term.rows
    if (cols === this.lastSentCols && rows === this.lastSentRows) return
    this.lastSentCols = cols
    this.lastSentRows = rows
    void window.remoteApi.terminal.resize({ terminalId: this.terminalId, cols, rows })
  }

  private patchSnapshot(patch: Partial<PaneSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) {
      listener(this.snapshot)
    }
  }
}

class TerminalRegistry {
  private byPane = new Map<string, TerminalInstance>()
  private byTerminalId = new Map<string, TerminalInstance>()
  private early = new Map<string, EarlyQueue>()
  private initialized = false
  private inputDispatcher: ((sourcePaneId: string, data: string) => void) | null = null
  private appearance: TerminalRuntimeAppearance = {
    ...DEFAULT_APPEARANCE_SETTINGS,
    resolvedTheme: 'dark'
  }

  applyAppearance(appearance: TerminalRuntimeAppearance): void {
    const previous = this.appearance
    this.appearance = appearance
    // Scrollback changes only affect future instances; existing ones keep their cap.
    if (
      previous.terminalFontFamily === appearance.terminalFontFamily &&
      previous.terminalFontSize === appearance.terminalFontSize &&
      previous.terminalLineHeight === appearance.terminalLineHeight &&
      previous.terminalCursorStyle === appearance.terminalCursorStyle &&
      previous.terminalCursorBlink === appearance.terminalCursorBlink &&
      previous.resolvedTheme === appearance.resolvedTheme
    ) return
    for (const instance of this.byPane.values()) instance.applyAppearance(appearance)
  }

  /** Scrollback cap that the next created terminal will use. */
  getNewTerminalScrollback(): number {
    return this.appearance.terminalScrollbackLines
  }

  applySnapshot(snapshot: AppearanceStateSnapshot): void {
    this.applyAppearance({ ...snapshot.preferences, resolvedTheme: snapshot.resolvedTheme })
  }

  setInputDispatcher(dispatcher: ((sourcePaneId: string, data: string) => void) | null): void {
    this.inputDispatcher = dispatcher
  }

  /** Dispatches keyboard input through the sync dispatcher, falling back to the source pane. */
  dispatchInput(sourcePaneId: string, data: string): void {
    if (!data) return
    if (this.inputDispatcher) {
      this.inputDispatcher(sourcePaneId, data)
      return
    }
    this.get(sourcePaneId)?.sendRaw(data)
  }

  /** Sends raw text directly to a specific pane (used for synced broadcast writes). */
  sendRaw(paneId: string, data: string): boolean {
    if (!data) return false
    const instance = this.get(paneId)
    return instance ? instance.sendRaw(data) : false
  }

  ensureListeners(): void {
    if (this.initialized) return
    this.initialized = true

    window.remoteApi.terminal.onData((event) => {
      const target = this.byTerminalId.get(event.terminalId)
      if (target) {
        target.handleRemoteData(event)
        return
      }
      // Buffer briefly if data arrives before terminal:open resolves on renderer side.
      let queue = this.early.get(event.terminalId)
      if (!queue) {
        queue = { chunks: [] }
        this.early.set(event.terminalId, queue)
      }
      if (queue.chunks.length < 200) queue.chunks.push(event)
    })

    window.remoteApi.terminal.onExit((event) => {
      const target = this.byTerminalId.get(event.terminalId)
      if (target) {
        target.handleRemoteExit(event)
        return
      }
      let queue = this.early.get(event.terminalId)
      if (!queue) {
        queue = { chunks: [] }
        this.early.set(event.terminalId, queue)
      }
      queue.exit = event
    })
  }

  getOrCreate(paneId: string, sessionId: string): TerminalInstance {
    this.ensureListeners()
    let instance = this.byPane.get(paneId)
    if (!instance) {
      // Creation-time snapshot of the latest confirmed preferences; a later
      // preference change never rewrites an existing instance's scrollback.
      instance = new TerminalInstance(this, paneId, sessionId, { ...this.appearance })
      this.byPane.set(paneId, instance)
    }
    return instance
  }

  get(paneId: string): TerminalInstance | undefined {
    return this.byPane.get(paneId)
  }

  bindTerminal(terminalId: string, instance: TerminalInstance): void {
    this.byTerminalId.set(terminalId, instance)
    const buffered = this.early.get(terminalId)
    if (buffered) {
      this.early.delete(terminalId)
      for (const chunk of buffered.chunks) {
        instance.handleRemoteData(chunk)
      }
      if (buffered.exit) {
        instance.handleRemoteExit(buffered.exit)
      }
    }
  }

  unbindTerminal(terminalId: string): void {
    this.byTerminalId.delete(terminalId)
    this.early.delete(terminalId)
  }

  destroy(paneId: string): void {
    const instance = this.byPane.get(paneId)
    if (!instance) return
    this.byPane.delete(paneId)
    instance.destroy()
  }

  destroyAll(): void {
    for (const paneId of [...this.byPane.keys()]) {
      this.destroy(paneId)
    }
  }
}

export const terminalRegistry = new TerminalRegistry()

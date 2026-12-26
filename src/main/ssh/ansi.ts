/**
 * Pure terminal escape-sequence stripping. Kept free of Electron/ssh2 imports so
 * both the logger and the unit tests can consume it.
 */
export function stripTerminalSequences(input: string): string {
  if (!input) return ''
  let out = input
  // OSC: ESC ] ... (BEL | ST)
  out = out.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  // DCS / SOS / PM / APC: ESC P|X|^|_ ... ST
  out = out.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g, '')
  // CSI sequences
  out = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  // Two-byte ESC sequences (charset selection, keypad modes, etc.)
  out = out.replace(/\x1b[@-_]/g, '')
  // Remaining lone ESC and C0/C1 control chars except tab/LF/CR
  out = out.replace(/\x1b/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  return out
}

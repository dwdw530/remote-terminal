export interface CommandPlaceholder {
  key: string
  defaultValue: string | null
}

const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_\u4e00-\u9fa5.-]{1,40})(?::([^{}]*))?\}\}/g

/** Extracts `{{param}}` / `{{param:default}}` placeholders in first-appearance order. */
export function extractCommandPlaceholders(template: string): CommandPlaceholder[] {
  const result: CommandPlaceholder[] = []
  const seen = new Map<string, CommandPlaceholder>()
  if (typeof template !== 'string' || !template) return result
  PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
    const key = match[1]
    const defaultValue = match[2] === undefined ? null : match[2]
    const existing = seen.get(key)
    if (!existing) {
      const entry: CommandPlaceholder = { key, defaultValue }
      seen.set(key, entry)
      result.push(entry)
      continue
    }
    // Merge the first non-empty default when earlier occurrences had none.
    if ((existing.defaultValue === null || existing.defaultValue === '') && defaultValue) {
      existing.defaultValue = defaultValue
    }
  }
  return result
}

/** Renders a template; missing required values without a default throw instead of sending partial commands. */
export function renderCommandTemplate(
  template: string,
  values: Record<string, string>
): string {
  if (typeof template !== 'string') return ''
  const safeValues = values && typeof values === 'object' ? values : {}
  const defaultsByKey = new Map<string, string | null>()
  for (const placeholder of extractCommandPlaceholders(template)) {
    defaultsByKey.set(placeholder.key, placeholder.defaultValue)
  }
  PLACEHOLDER_RE.lastIndex = 0
  return template.replace(PLACEHOLDER_RE, (_full, key: string, defaultValue: string | undefined) => {
    const provided = typeof safeValues[key] === 'string' ? safeValues[key] : ''
    const fallback = defaultValue || defaultsByKey.get(key) || ''
    const finalValue = provided !== '' ? provided : fallback
    if (finalValue === '') throw new Error(`缺少必填参数：${key}`)
    return finalValue
  })
}

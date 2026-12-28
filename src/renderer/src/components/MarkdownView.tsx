import { useState, type ReactNode } from 'react'
import { t } from '../i18n'

interface MarkdownViewProps {
  text: string
  onFillTerminal?: (code: string) => void
  className?: string
  /** Optional literal keyword to highlight in text nodes (case-insensitive). */
  highlight?: string
}

/** Splits plain text into highlighted and non-highlighted text nodes; never builds HTML. */
export function highlightTextNodes(
  text: string,
  query: string | undefined,
  keyPrefix: string
): ReactNode[] {
  const term = (query ?? '').trim()
  if (!term) return [text]
  const lowerText = text.toLowerCase()
  const lowerTerm = term.toLowerCase()
  const nodes: ReactNode[] = []
  let start = 0
  let seq = 0
  let idx = lowerText.indexOf(lowerTerm, start)
  while (idx !== -1) {
    if (idx > start) nodes.push(text.slice(start, idx))
    nodes.push(
      <mark key={`${keyPrefix}-hl-${seq++}`} className="md-hit">
        {text.slice(idx, idx + term.length)}
      </mark>
    )
    start = idx + term.length
    idx = lowerText.indexOf(lowerTerm, start)
  }
  if (start < text.length) nodes.push(text.slice(start))
  return nodes.length > 0 ? nodes : [text]
}

type Block =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }

const FENCE_RE = /^\s*```\s*([^\s`]*)\s*$/
const HEADING_RE = /^\s*(#{1,4})\s+(.*)$/
const UL_RE = /^\s*[-*+]\s+(.*)$/
const OL_RE = /^\s*\d+\.\s+(.*)$/
const QUOTE_RE = /^\s*>\s?(.*)$/

function isBlockStart(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    QUOTE_RE.test(line)
  )
}

/** Splits raw markdown into simple block nodes; no HTML is ever generated. */
export function parseMarkdownBlocks(input: string): Block[] {
  const lines = String(input ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    const fence = FENCE_RE.exec(line)
    if (fence) {
      const lang = fence[1] || 'text'
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') })
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: Math.min(4, heading[1].length),
        text: heading[2].trim()
      })
      i += 1
      continue
    }
    if (UL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i])
        if (!m) break
        items.push(m[1])
        i += 1
      }
      blocks.push({ kind: 'ul', items })
      continue
    }
    if (OL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i])
        if (!m) break
        items.push(m[1])
        i += 1
      }
      blocks.push({ kind: 'ol', items })
      continue
    }
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i])
        if (!m) break
        quoteLines.push(m[1])
        i += 1
      }
      blocks.push({ kind: 'quote', lines: quoteLines })
      continue
    }
    const paraLines: string[] = []
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i])
      i += 1
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: 'paragraph', lines: paraLines })
    } else {
      // Safety valve for a line that looked like a block start but matched nothing.
      blocks.push({ kind: 'paragraph', lines: [line] })
      i += 1
    }
  }
  return blocks
}

/** Renders inline code (`...`) and bold (**...**) into React text nodes. */
function renderInline(text: string, keyPrefix: string, highlight?: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let buffer = ''
  let i = 0
  let seq = 0
  const flush = (): void => {
    if (buffer) {
      nodes.push(...highlightTextNodes(buffer, highlight, `${keyPrefix}-txt-${seq++}`))
      buffer = ''
    }
  }
  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end !== -1) {
        flush()
        nodes.push(
          <code key={`${keyPrefix}-code-${seq++}`} className="md-inline-code">
            {highlightTextNodes(text.slice(i + 1, end), highlight, `${keyPrefix}-ic-${seq}`)}
          </code>
        )
        i = end + 1
        continue
      }
    }
    if (text[i] === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2)
      if (end !== -1 && end > i + 2) {
        flush()
        const inner = text.slice(i + 2, end)
        nodes.push(
          <strong key={`${keyPrefix}-bold-${seq++}`}>
            {renderInline(inner, `${keyPrefix}-bold-${seq}`, highlight)}
          </strong>
        )
        i = end + 2
        continue
      }
    }
    buffer += text[i]
    i += 1
  }
  flush()
  return nodes
}

function CodeBlock({
  lang,
  code,
  onFillTerminal,
  highlight
}: {
  lang: string
  code: string
  onFillTerminal?: (code: string) => void
  highlight?: string
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard access denied.
    }
  }
  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span className="md-code-lang mono">{lang || 'text'}</span>
        <div className="md-code-actions">
          <button type="button" className="btn-ghost btn-xs" onClick={() => void copy()}>
            {copied ? t('已复制') : t('复制')}
          </button>
          {onFillTerminal && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => onFillTerminal(code)}
              title={t('将代码填入当前终端（不自动回车）')}
            >
              {t('填入终端')}
            </button>
          )}
        </div>
      </div>
      <pre className="md-code-pre mono">
        <code>{highlightTextNodes(code, highlight, 'code')}</code>
      </pre>
    </div>
  )
}

/**
 * Zero-dependency, safe Markdown renderer. All content is rendered as React
 * nodes (no dangerouslySetInnerHTML), so remote/model text can never inject HTML.
 */
export function MarkdownView({
  text,
  onFillTerminal,
  className,
  highlight
}: MarkdownViewProps): React.JSX.Element {
  const blocks = parseMarkdownBlocks(text)
  return (
    <div className={`markdown-view ${className ?? ''}`.trim()}>
      {blocks.map((block, idx) => {
        const key = `md-${idx}`
        if (block.kind === 'code') {
          return (
            <CodeBlock
              key={key}
              lang={block.lang}
              code={block.code}
              onFillTerminal={onFillTerminal}
              highlight={highlight}
            />
          )
        }
        if (block.kind === 'heading') {
          const content = renderInline(block.text, key, highlight)
          if (block.level === 1) return <h1 key={key}>{content}</h1>
          if (block.level === 2) return <h2 key={key}>{content}</h2>
          if (block.level === 3) return <h3 key={key}>{content}</h3>
          return <h4 key={key}>{content}</h4>
        }
        if (block.kind === 'ul') {
          return (
            <ul key={key}>
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-li-${itemIdx}`}>
                  {renderInline(item, `${key}-li-${itemIdx}`, highlight)}
                </li>
              ))}
            </ul>
          )
        }
        if (block.kind === 'ol') {
          return (
            <ol key={key}>
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-li-${itemIdx}`}>
                  {renderInline(item, `${key}-li-${itemIdx}`, highlight)}
                </li>
              ))}
            </ol>
          )
        }
        if (block.kind === 'quote') {
          return (
            <blockquote key={key}>
              {block.lines.map((line, lineIdx) => (
                <div key={`${key}-q-${lineIdx}`}>
                  {renderInline(line, `${key}-q-${lineIdx}`, highlight)}
                </div>
              ))}
            </blockquote>
          )
        }
        return (
          <p key={key}>
            {block.lines.map((line, lineIdx) => (
              <span key={`${key}-l-${lineIdx}`}>
                {renderInline(line, `${key}-l-${lineIdx}`, highlight)}
                {lineIdx < block.lines.length - 1 ? <br /> : null}
              </span>
            ))}
          </p>
        )
      })}
    </div>
  )
}

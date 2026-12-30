import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  RemoteTextEol,
  RemoteTextEncoding,
  SftpReadFileResult
} from '@shared/types'
import { t, useLanguage } from '../i18n'

interface SftpFileEditorProps {
  sessionId: string
  path: string
  detached?: boolean
  onClose: () => void
  onSaved?: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
  onDirtyChange?: (dirty: boolean) => void
  /** Explicit attach action: selected lines when a selection exists, otherwise the whole file. */
  onAttachSnippet?: (
    sessionId: string,
    path: string,
    startLine?: number,
    endLine?: number
  ) => void
}

interface ConflictState {
  remoteExists: boolean
  remoteSize: number
  remoteMtime: number
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`
}

export function SftpFileEditor({
  sessionId,
  path,
  detached = false,
  onClose,
  onSaved,
  onNotice,
  onDirtyChange,
  onAttachSnippet
}: SftpFileEditorProps): React.JSX.Element {
  useLanguage()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [content, setContent] = useState('')
  const [original, setOriginal] = useState('')
  const [encoding, setEncoding] = useState<RemoteTextEncoding>('utf8')
  const [eol, setEol] = useState<RemoteTextEol>('lf')
  const [bom, setBom] = useState(false)
  const [size, setSize] = useState(0)
  const [mtime, setMtime] = useState(0)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const mountedRef = useRef(true)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const dirty = content !== original

  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => {
      onDirtyChange?.(false)
    }
  }, [dirty, onDirtyChange])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    setConflict(null)
    const res = await window.remoteApi.sftp.readFile({ sessionId, path })
    if (!mountedRef.current) return
    setLoading(false)
    if (!res.ok) {
      setError(res.error)
      return
    }
    const data: SftpReadFileResult = res.data
    setContent(data.content)
    setOriginal(data.content)
    setEncoding(data.encoding)
    setEol(data.eol)
    setBom(data.bom)
    setSize(data.size)
    setMtime(data.mtime)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [sessionId, path])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
    }
  }, [load])

  const save = useCallback(
    async (force: boolean) => {
      if (detached || saving || loading || error) return
      setSaving(true)
      const res = await window.remoteApi.sftp.saveFile({
        sessionId,
        path,
        content,
        encoding,
        eol,
        bom,
        expectedSize: size,
        expectedMtime: mtime,
        force
      })
      if (!mountedRef.current) return
      setSaving(false)
      if (!res.ok) {
        onNotice?.(res.error, 'error')
        return
      }
      if (res.data.status === 'conflict') {
        if (!force) {
          setConflict({
            remoteExists: res.data.remoteExists,
            remoteSize: res.data.remoteSize,
            remoteMtime: res.data.remoteMtime
          })
        } else {
          onNotice?.(t('远端文件状态异常，无法保存'), 'error')
        }
        return
      }
      setConflict(null)
      setOriginal(content)
      setSize(res.data.size)
      setMtime(res.data.mtime)
      onNotice?.(t('已保存：{path}', { path }))
      onSaved?.()
    },
    [detached, saving, loading, error, sessionId, path, content, encoding, eol, bom, size, mtime, onNotice, onSaved]
  )

  function handleClose(): void {
    if (dirty && !window.confirm(t('文件有未保存的修改，确认关闭？'))) return
    onClose()
  }

  function handleKeyDown(e: React.KeyboardEvent): void {
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
      e.preventDefault()
      void save(false)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      handleClose()
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={handleClose}>
      <div
        className="modal editor-modal"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-header">
          <h2 title={path}>{t('编辑远端文件 · {name}', { name: path.split('/').pop() ?? path })}</h2>
          <button type="button" className="icon-btn" onClick={handleClose} title={t('关闭')}>
            ×
          </button>
        </div>
        <div className="editor-meta mono">
          <span title={path}>{path}</span>
          <span className="editor-badges">
            <span>{encoding === 'utf8' ? 'UTF-8' : 'GBK'}</span>
            <span>{eol === 'crlf' ? 'CRLF' : 'LF'}</span>
            {bom && <span>BOM</span>}
            <span>{formatSize(size)}</span>
            {dirty && <span className="editor-dirty">{t('已修改')}</span>}
          </span>
        </div>
        {loading && <div className="editor-state">{t('正在读取远端文件…')}</div>}
        {!loading && error && <div className="editor-state editor-error">{error}</div>}
        {detached && (
          <div role="alert" className="editor-state editor-error">
            {t('会话目标已变化，已停止远端读写。请复制需要保留的内容后关闭。')}
          </div>
        )}
        {!detached && conflict && (
          <div className="editor-conflict">
            <span>
              {t('远端文件在打开后已被修改（{meta}），保存已阻断。', {
                meta: conflict.remoteExists
                  ? `${formatSize(conflict.remoteSize)} · ${new Date(conflict.remoteMtime).toLocaleString()}`
                  : t('文件已被删除')
              })}
            </span>
            <div className="editor-conflict-actions">
              {conflict.remoteExists && (
                <button type="button" className="btn-danger btn-xs" onClick={() => void save(true)}>
                  {t('强制覆盖')}
                </button>
              )}
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => {
                  if (!window.confirm(t('放弃当前修改并重新加载远端文件？'))) return
                  void load()
                }}
              >
                {t('重新加载')}
              </button>
            </div>
          </div>
        )}
        {!loading && !error && (
          <textarea
            ref={textareaRef}
            className="editor-textarea mono"
            value={content}
            readOnly={detached}
            spellCheck={false}
            onChange={(e) => {
              setContent(e.target.value)
              if (conflict) setConflict(null)
            }}
            aria-label={t('远端文件内容')}
          />
        )}
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={handleClose}>
            {t('关闭')}
          </button>
          {onAttachSnippet && (
            <button
              type="button"
              className="btn-ghost"
              disabled={loading || !!error}
              title={t('将选中行（没有选区时为整个文件）作为附件材料交给 Agent；采集时才会读取远端')}
              onClick={() => {
                const el = textareaRef.current
                let startLine: number | undefined
                let endLine: number | undefined
                if (el && el.selectionStart !== el.selectionEnd) {
                  const posStart = Math.min(el.selectionStart, el.selectionEnd)
                  const posEnd = Math.max(el.selectionStart, el.selectionEnd)
                  startLine = content.slice(0, posStart).split('\n').length
                  const adjustedEnd =
                    posEnd > posStart && content[posEnd - 1] === '\n' ? posEnd - 1 : posEnd
                  endLine = Math.max(startLine, content.slice(0, adjustedEnd).split('\n').length)
                }
                onAttachSnippet(sessionId, path, startLine, endLine)
              }}
            >
              {t('附加片段到 Agent')}
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={detached || loading || !!error || saving || !dirty}
            onClick={() => void save(false)}
            title={t('保存 (Ctrl+S)')}
          >
            {saving ? t('保存中…') : t('保存')}
          </button>
        </div>
      </div>
    </div>
  )
}

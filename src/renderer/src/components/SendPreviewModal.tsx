import { useEffect, useMemo, useRef, useState } from 'react'
import {
  analyzeSendText,
  canRemoveTrailingNewline,
  stripOneTrailingNewline,
  summarizeSendTargets,
  type SendSnapshot
} from '@shared/sendGuard'
import { t, useLanguage } from '../i18n'

export interface SendPreviewState {
  id: number
  snapshot: SendSnapshot
  text: string
  execute: boolean
  /** Where the send came from: paste / quick-command / history / agent / template / send. */
  origin: string
  sensitiveCollapsed: boolean
}

interface SendPreviewModalProps {
  preview: SendPreviewState
  staleReason: string | null
  onCancel: () => void
  onConfirm: (choice: { scope: 'all' | 'source'; text: string; execute: boolean }) => void
}

function originLabel(origin: string): string {
  switch (origin) {
    case 'paste':
      return t('粘贴')
    case 'quick-command':
      return t('快捷命令')
    case 'history':
      return t('命令历史')
    case 'agent':
      return t('Agent 代码块')
    case 'template':
      return t('命令模板')
    default:
      return t('整段发送')
  }
}

export function SendPreviewModal({
  preview,
  staleReason,
  onCancel,
  onConfirm
}: SendPreviewModalProps): React.JSX.Element {
  useLanguage()
  const [text, setText] = useState(preview.text)
  const [execute, setExecute] = useState(preview.execute)
  const [collapsed, setCollapsed] = useState(preview.sensitiveCollapsed)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setText(preview.text)
    setExecute(preview.execute)
    setCollapsed(preview.sensitiveCollapsed)
  }, [preview.id, preview.text, preview.execute, preview.sensitiveCollapsed])

  useEffect(() => {
    const id = requestAnimationFrame(() => cancelRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [preview.id])

  const analysis = useMemo(() => analyzeSendText(text), [text])
  const summary = useMemo(
    () => summarizeSendTargets(preview.snapshot.targets),
    [preview.snapshot.targets]
  )
  const sourceTarget = preview.snapshot.targets.find(
    (target) => target.paneId === preview.snapshot.sourcePaneId
  )
  const canRemove = canRemoveTrailingNewline(text, execute)
  const stale = Boolean(staleReason)
  const sendDisabled = stale || (!text && !execute)

  const warnings: string[] = []
  if (execute || analysis.trailingNewline) {
    warnings.push(t('内容末尾有换行，粘贴后可能立即执行。'))
  }
  if (analysis.hasNewline && !analysis.trailingNewline) {
    warnings.push(t('内容包含换行，可能分多行执行。'))
  }
  if (analysis.hasAbnormalControls) {
    warnings.push(t('内容包含控制字符，发送后可能触发终端动作。'))
  }
  if (analysis.oversized) {
    warnings.push(t('内容超过 5 KiB（{bytes} 字节），请确认内容。', { bytes: analysis.bytes }))
  }
  if (analysis.sensitive) {
    warnings.push(t('内容可能包含敏感信息；预览仅在本机暂存，不写入历史、审计正文或发送给模型。'))
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancel()
      return
    }
    if (e.key === 'Tab') {
      const root = dialogRef.current
      if (!root) return
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (e.shiftKey) {
        if (active === first || !root.contains(active)) {
          e.preventDefault()
          last.focus()
        }
      } else if (active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    e.stopPropagation()
  }

  function removeTrailingNewline(): void {
    setText((cur) => stripOneTrailingNewline(cur))
    setExecute(false)
  }

  return (
    <div
      className="modal-backdrop send-preview-backdrop"
      onKeyDown={handleKeyDown}
      data-testid="send-preview-backdrop"
    >
      <div
        ref={dialogRef}
        className="modal send-preview-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="send-preview-title"
        data-testid="send-preview-modal"
      >
        <div className="modal-header">
          <h2 id="send-preview-title">{t('发送前确认')}</h2>
        </div>
        <div className="send-preview-body">
          <p className="send-preview-lead" data-testid="send-preview-summary">
            {t('将发送到 {hosts} 台主机的 {targets} 个终端。', {
              hosts: summary.hostCount,
              targets: summary.targetCount
            })}
          </p>
          <div className="send-preview-meta">
            <span data-testid="send-preview-source">
              {t('来源：{source}', {
                source: sourceTarget
                  ? `${sourceTarget.sessionName} · ${t('窗格 {n}', { n: sourceTarget.paneNumber })}`
                  : t('未知来源')
              })}
            </span>
            <span>{t('触发方式：{origin}', { origin: originLabel(preview.origin) })}</span>
          </div>
          <div className="send-preview-stats mono" data-testid="send-preview-stats">
            {t('{lines} 行 · {bytes} 字节 · 末尾换行：{trailing}', {
              lines: analysis.lines,
              bytes: analysis.bytes,
              trailing: analysis.trailingNewline || execute ? t('有') : t('无')
            })}
          </div>

          <div className="send-preview-targets" aria-label={t('目标终端列表')}>
            {preview.snapshot.targets.map((target, index) => (
              <div
                key={target.paneId}
                className={`send-preview-target ${target.paneId === preview.snapshot.sourcePaneId ? 'is-source' : ''}`}
                data-send-target={target.paneId}
              >
                <span className="send-preview-target-index mono">{index + 1}</span>
                <strong className="send-preview-target-name">{target.sessionName}</strong>
                <span className="send-preview-target-pane">
                  {t('窗格 {n}', { n: target.paneNumber })}
                </span>
                <span className="send-preview-target-tab">{target.tabTitle}</span>
                {target.paneId === preview.snapshot.sourcePaneId && (
                  <span className="send-preview-source-tag">{t('来源')}</span>
                )}
              </div>
            ))}
          </div>

          {warnings.length > 0 && (
            <ul className="send-preview-warnings" role="alert">
              {warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}

          {staleReason && (
            <div className="send-preview-stale" role="alert" data-testid="send-preview-stale">
              {t('原确认已失效：{reason}。请重新选择发送目标。', { reason: staleReason })}
            </div>
          )}

          <div className="send-preview-editor-wrap">
            <div className="send-preview-editor-head">
              <span>{t('待发送内容（可先在本地编辑，编辑期间不会向远端发送）')}</span>
              <div className="send-preview-editor-actions">
                {analysis.sensitive && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => setCollapsed((v) => !v)}
                  >
                    {collapsed ? t('显示内容') : t('折叠内容')}
                  </button>
                )}
                {canRemove && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={removeTrailingNewline}
                    data-testid="send-preview-remove-newline"
                  >
                    {t('移除末尾换行')}
                  </button>
                )}
              </div>
            </div>
            {collapsed ? (
              <div className="send-preview-collapsed" data-testid="send-preview-collapsed">
                <span>{t('敏感内容已折叠')}</span>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => setCollapsed(false)}
                >
                  {t('显示内容')}
                </button>
              </div>
            ) : (
              <textarea
                className="send-preview-editor mono"
                value={text}
                rows={Math.min(10, Math.max(4, analysis.lines + 1))}
                aria-label={t('待发送内容')}
                data-testid="send-preview-textarea"
                onChange={(e) => setText(e.target.value)}
              />
            )}
          </div>

          <p className="send-preview-footnote">
            {t('确认后按各终端自己的粘贴模式发送；“已发送”不代表远端已执行成功。')}
          </p>
        </div>
        <div className="modal-actions send-preview-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn-ghost"
            onClick={onCancel}
            data-testid="send-preview-cancel"
          >
            {t('取消')}
          </button>
          {preview.snapshot.targets.length > 1 && (
            <button
              type="button"
              className="btn-ghost"
              disabled={sendDisabled || !sourceTarget}
              onClick={() => onConfirm({ scope: 'source', text, execute })}
              data-testid="send-preview-source-only"
            >
              {t('仅发到来源窗格')}
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={sendDisabled}
            onClick={() => onConfirm({ scope: 'all', text, execute })}
            data-testid="send-preview-confirm"
          >
            {t('发送到 {count} 个终端', { count: preview.snapshot.targets.length })}
          </button>
        </div>
      </div>
    </div>
  )
}

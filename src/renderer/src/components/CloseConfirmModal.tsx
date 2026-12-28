import { useEffect, useRef } from 'react'
import { collectContinuingRisks, type ExitRiskItem } from '@shared/exitRisk'
import type { CloseImpactGuard } from '@shared/types'
import { t, useLanguage } from '../i18n'

export interface CloseConfirmTarget {
  paneId: string
  sessionId: string
  label: string
  tabTitle: string
  status: 'connected' | 'connecting'
}

export interface CloseOutputTarget {
  paneId: string
  label: string
}

interface CloseConfirmModalProps {
  kind: 'pane' | 'tab'
  activeTargets: CloseConfirmTarget[]
  outputTargets: CloseOutputTarget[]
  impact: CloseImpactGuard | null
  onCancel: () => void
  onCopyAndClose: () => void
  onConfirm: () => void
}

function continuingLabel(item: ExitRiskItem): string {
  const count = item.count ?? 0
  switch (item.key) {
    case 'sftp':
      return t('进行中的 SFTP 传输：{count}', { count })
    case 'portForward':
      return t('运行中的端口转发：{count}', { count })
    case 'ai':
      return t('运行中的 AI 任务：{count}', { count })
    case 'exec':
      return t('运行中的 Exec 任务：{count}', { count })
    case 'pendingApproval':
      return t('待审批的 AI 操作：{count}', { count })
    default:
      return ''
  }
}

export function CloseConfirmModal({
  kind,
  activeTargets,
  outputTargets,
  impact,
  onCancel,
  onCopyAndClose,
  onConfirm
}: CloseConfirmModalProps): React.JSX.Element {
  useLanguage()
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const id = requestAnimationFrame(() => cancelRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [])

  const connectedCount = activeTargets.filter((target) => target.status === 'connected').length
  const continuing = impact ? collectContinuingRisks(impact) : []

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
        root.querySelectorAll<HTMLElement>('button:not([disabled])')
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

  return (
    <div className="modal-backdrop close-confirm-backdrop" onKeyDown={handleKeyDown}>
      <div
        ref={dialogRef}
        className="modal close-confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="close-confirm-title"
        data-testid="close-confirm-modal"
      >
        <div className="modal-header">
          <h2 id="close-confirm-title">
            {kind === 'tab' ? t('关闭标签') : t('关闭窗格')}
          </h2>
        </div>
        <div className="close-confirm-body">
          {activeTargets.length > 0 && (
            <section>
              <p className="close-confirm-lead" data-testid="close-confirm-connected">
                {connectedCount > 0
                  ? t('将关闭 {count} 个已连接的终端。', { count: connectedCount })
                  : t('将关闭正在连接的终端。')}
              </p>
              <ul className="close-confirm-list">
                {activeTargets.map((target) => (
                  <li key={target.paneId} data-close-target={target.paneId}>
                    <span>{target.label}</span>
                    <span className="close-confirm-tab">{target.tabTitle}</span>
                    <span className="close-confirm-status">
                      {target.status === 'connected' ? t('已连接') : t('正在连接…')}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {outputTargets.length > 0 && (
            <section>
              <p className="close-confirm-output-lead">
                {t('以下窗格已断开但仍有输出，关闭后无法恢复（恢复布局也无法找回输出）：')}
              </p>
              <ul className="close-confirm-list">
                {outputTargets.map((target) => (
                  <li key={target.paneId} data-close-output={target.paneId}>
                    <span>{target.label}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {continuing.length > 0 && (
            <section>
              <p className="close-confirm-continue-lead">
                {t('以下本应用任务仍在运行，不会随窗格关闭而中断：')}
              </p>
              <ul className="close-confirm-list">
                {continuing.map((item) => (
                  <li key={item.key} data-continuing-task={item.key}>
                    {continuingLabel(item)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <p className="close-confirm-note">
            {t('远端任务状态未知：无法判断各终端前台程序是否仍在运行；关闭后远端进程不一定停止。')}
          </p>
        </div>
        <div className="modal-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn-ghost"
            onClick={onCancel}
            data-testid="close-confirm-cancel"
          >
            {t('取消')}
          </button>
          {outputTargets.length > 0 && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onCopyAndClose}
              data-testid="close-confirm-copy"
            >
              {t('复制内容并关闭')}
            </button>
          )}
          <button
            type="button"
            className="btn-danger"
            onClick={onConfirm}
            data-testid="close-confirm-confirm"
          >
            {outputTargets.length > 0 ? t('仍然关闭') : t('关闭')}
          </button>
        </div>
      </div>
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import type { ExitDialogAction, ExitDialogRequest, ExitDialogRiskItem } from '@shared/types'
import { t, useLanguage } from '../i18n'

interface ExitDialogModalProps {
  request: ExitDialogRequest
  onRespond: (action: ExitDialogAction, remember?: boolean) => void
}

function riskLabel(item: ExitDialogRiskItem): string {
  switch (item.key) {
    case 'ssh':
      return t('活跃 SSH 连接')
    case 'sftp':
      return t('进行中的 SFTP 传输')
    case 'exec':
      return t('运行中的 Exec 任务')
    case 'portForward':
      return t('运行中的端口转发')
    case 'ai':
      return t('运行中的 AI 任务')
    case 'pendingApproval':
      return t('待审批的 AI 操作')
    case 'dirtyEditor':
      return t('未保存的远程文件编辑')
    default:
      return ''
  }
}

function WarningIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 3.4 22 20.2H2L12 3.4Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M12 9.2v5.1" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="17" r="1" fill="currentColor" />
    </svg>
  )
}

function TrayIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="3" y="4" width="18" height="12.5" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M12 8.2v5.2M9.5 11.2 12 13.7l2.5-2.5M8 20h8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ExitIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 3.2v8.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M7.1 6.3a7.8 7.8 0 1 0 9.8 0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function ExitDialogModal({ request, onRespond }: ExitDialogModalProps): React.JSX.Element {
  useLanguage()
  const defaultButtonRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const [remember, setRemember] = useState(false)

  useEffect(() => {
    setRemember(false)
    defaultButtonRef.current?.focus()
    // Fallback for environments where the first focus happened before layout settled.
    const id = requestAnimationFrame(() => {
      if (!dialogRef.current?.contains(document.activeElement)) defaultButtonRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [request.requestId])

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onRespond('cancel')
      return
    }
    if (e.key === 'Tab') {
      const root = dialogRef.current
      if (!root) return
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')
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

  const isRisk = request.kind === 'exit-risk'

  return (
    <div
      className="modal-backdrop exit-dialog-backdrop"
      data-testid="exit-dialog-backdrop"
      onKeyDown={handleKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onRespond('cancel')
      }}
    >
      <div
        ref={dialogRef}
        className={`modal exit-dialog-modal ${isRisk ? 'is-risk' : 'is-close-choice'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="exit-dialog-title"
        aria-describedby="exit-dialog-desc"
        data-testid="exit-dialog"
        data-dialog-kind={request.kind}
      >
        <div className="exit-dialog-head">
          <span
            className={`exit-dialog-icon ${isRisk ? 'is-warning' : 'is-choice'}`}
            aria-hidden="true"
          >
            {isRisk ? <WarningIcon /> : <TrayIcon />}
          </span>
          <div className="exit-dialog-heading">
            <h2 id="exit-dialog-title">
              {isRisk ? t('退出确认') : t('关闭主窗口')}
            </h2>
            <p id="exit-dialog-desc" className="exit-dialog-sub">
              {isRisk ? t('退出将中断以下任务：') : t('关闭窗口时希望如何处理？')}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn exit-dialog-close"
            title={t('取消')}
            aria-label={t('取消')}
            onClick={() => onRespond('cancel')}
          >
            ×
          </button>
        </div>

        {isRisk ? (
          <>
            <div className="exit-dialog-body">
              <ul className="exit-dialog-risks">
                {request.risks.map((item) => (
                  <li key={item.key} className="exit-dialog-risk-row" data-exit-risk={item.key}>
                    <span className="exit-dialog-risk-dot" aria-hidden="true" />
                    <span className="exit-dialog-risk-label">{riskLabel(item)}</span>
                    {typeof item.count === 'number' && item.count > 0 && (
                      <span className="exit-dialog-risk-count" aria-hidden="true">
                        {item.count}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="exit-dialog-note">
                <span className="exit-dialog-note-icon" aria-hidden="true">
                  !
                </span>
                <span>{t('退出后远端进程不一定停止，请确认。')}</span>
              </p>
            </div>
            <div className="exit-dialog-actions">
              <button
                ref={defaultButtonRef}
                type="button"
                className="btn-ghost exit-dialog-btn"
                data-testid="exit-dialog-cancel"
                onClick={() => onRespond('cancel')}
              >
                {t('取消')}
              </button>
              <button
                type="button"
                className="btn-ghost exit-dialog-btn"
                data-testid="exit-dialog-handle"
                onClick={() => onRespond('handle')}
              >
                {t('返回处理')}
              </button>
              <button
                type="button"
                className="btn-danger exit-dialog-btn exit-dialog-btn-danger"
                data-testid="exit-dialog-quit"
                onClick={() => onRespond('quit')}
              >
                {t('仍然退出')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="exit-dialog-body">
              <p className="exit-dialog-choice-lead">
                {t(
                  '选择“最小化到托盘”会在后台保留 SSH 连接与正在运行的任务；选择“退出程序”会结束所有连接。'
                )}
              </p>
              <div className="exit-dialog-choices">
                <button
                  ref={defaultButtonRef}
                  type="button"
                  className="exit-dialog-choice is-primary"
                  data-testid="close-choice-tray"
                  onClick={() => onRespond('tray', remember)}
                >
                  <span className="exit-dialog-choice-icon" aria-hidden="true">
                    <TrayIcon />
                  </span>
                  <span className="exit-dialog-choice-text">
                    <strong>{t('最小化到托盘')}</strong>
                    <span>{t('在后台保留 SSH 连接与正在运行的任务')}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="exit-dialog-choice is-danger"
                  data-testid="close-choice-exit"
                  onClick={() => onRespond('exit', remember)}
                >
                  <span className="exit-dialog-choice-icon" aria-hidden="true">
                    <ExitIcon />
                  </span>
                  <span className="exit-dialog-choice-text">
                    <strong>{t('退出程序')}</strong>
                    <span>{t('结束所有连接与正在运行的任务')}</span>
                  </span>
                </button>
              </div>
              <label className="exit-dialog-remember">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                <span>{t('记住我的选择')}</span>
              </label>
            </div>
            <div className="exit-dialog-actions">
              <button
                type="button"
                className="btn-ghost exit-dialog-btn"
                data-testid="close-choice-cancel"
                onClick={() => onRespond('cancel')}
              >
                {t('取消')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

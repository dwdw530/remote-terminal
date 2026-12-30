import { useEffect, useRef, useState } from 'react'
import type { ConnectionState, ExecResult, SessionRecord } from '@shared/types'
import { t, useLanguage } from '../i18n'
import { useSshTarget } from '../workspace/useSshTarget'

interface ExecDrawerProps {
  sessions: SessionRecord[]
  states: Record<string, ConnectionState>
  preferredSessionId: string | null
  onClose: () => void
  hidden?: boolean
}

export function ExecDrawer({
  sessions,
  states,
  preferredSessionId,
  onClose,
  hidden = false
}: ExecDrawerProps): React.JSX.Element {
  useLanguage()
  const [command, setCommand] = useState('')
  const [timeoutSec, setTimeoutSec] = useState(30)
  const [maxKb, setMaxKb] = useState(256)
  const [runningExecId, setRunningExecId] = useState<string | null>(null)
  const { sshSessions, targetId: selectedId, setTarget: setSelectedId } = useSshTarget(
    sessions, preferredSessionId, Boolean(runningExecId)
  )
  const [result, setResult] = useState<ExecResult | null>(null)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setResult(null)
    setError('')
  }, [selectedId])

  async function onRun(e: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault()
    if (!selectedId || !command.trim() || runningExecId) return
    const execId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setRunningExecId(execId)
    setResult(null)
    setError('')

    const res = await window.remoteApi.ssh.exec({
      sessionId: selectedId,
      command,
      execId,
      timeoutMs: Math.max(1, Math.min(600, timeoutSec)) * 1000,
      maxOutputBytes: Math.max(1, Math.min(16384, maxKb)) * 1024
    })

    if (!mountedRef.current) return
    setRunningExecId(null)
    if (!res.ok) {
      setError(res.error)
      return
    }
    setResult(res.data)
  }

  async function onCancel(): Promise<void> {
    if (!runningExecId) return
    await window.remoteApi.ssh.cancelExec(runningExecId)
  }

  const targetState = selectedId ? states[selectedId] ?? 'disconnected' : 'disconnected'

  return (
    <section className={`exec-drawer${hidden ? ' is-dock-hidden' : ''}`}>
      <div className="drawer-header">
        <div className="drawer-title">
          <strong>{t('独立 Exec 通道')}</strong>
          <span className="drawer-sub">{t('非交互执行 · 不干扰终端会话')}</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title={t('收起命令抽屉')}>
          {t('收起 ×')}
        </button>
      </div>

      <form className="exec-controls" onSubmit={onRun}>
        <select
          className="exec-session-select"
          aria-label={t('目标 SSH 会话')}
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
          disabled={Boolean(runningExecId) || sshSessions.length === 0}
        >
          {!selectedId && sshSessions.length > 0 && (
            <option value="" disabled>{t('请选择一个 SSH 会话')}</option>
          )}
          {sshSessions.length === 0 ? (
            <option value="">{t('无可用 SSH 会话')}</option>
          ) : (
            sshSessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.host}:{s.port})
                {states[s.id] === 'connected' ? t(' · 已连接') : ''}
              </option>
            ))
          )}
        </select>

        <input
          className="exec-cmd-input mono"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={t('输入非交互命令，例如 uname -a && df -h')}
          disabled={Boolean(runningExecId) || !selectedId}
        />

        <label className="exec-num" title={t('超时时间（秒）')}>
          <span>{t('超时(s)')}</span>
          <input
            type="number"
            min={1}
            max={600}
            value={timeoutSec}
            onChange={(e) => setTimeoutSec(Number(e.target.value))}
            disabled={Boolean(runningExecId)}
          />
        </label>

        <label className="exec-num" title={t('单流输出上限（KB）')}>
          <span>{t('上限(KB)')}</span>
          <input
            type="number"
            min={1}
            max={16384}
            value={maxKb}
            onChange={(e) => setMaxKb(Number(e.target.value))}
            disabled={Boolean(runningExecId)}
          />
        </label>

        {runningExecId ? (
          <button type="button" className="btn-danger" onClick={() => void onCancel()}>
            {t('取消执行')}
          </button>
        ) : (
          <button
            type="submit"
            className="btn-primary"
            disabled={!selectedId || !command.trim()}
          >
            {t('执行')}
          </button>
        )}
      </form>

      {error && <div className="exec-error">{error}</div>}

      {!result && !error && (
        <div className="exec-empty">
          {runningExecId
            ? t('正在独立 exec 通道执行命令，可随时点击“取消执行”中止…')
            : selectedId
              ? t('目标会话当前状态：{state}', {
                  state:
                    targetState === 'connected'
                      ? t('已连接（复用连接）')
                      : t('未连接（执行时按需建立连接）')
                })
              : sshSessions.length ? t('请选择一个 SSH 会话') : t('请先新建一个 SSH 会话。')}
        </div>
      )}

      {result && (
        <div className="exec-result">
          <div className="exec-meta mono">
            <span className={result.exitCode === 0 ? 'tag-ok' : 'tag-warn'}>
              EXIT {result.exitCode ?? 'null'}
            </span>
            {result.signal && <span className="tag-warn">SIG {result.signal}</span>}
            {result.timedOut && <span className="tag-danger">{t('超时')}</span>}
            {result.cancelled && <span className="tag-warn">{t('已取消')}</span>}
            {result.truncated && <span className="tag-warn">{t('输出已截断')}</span>}
          </div>
          <div className="exec-streams">
            {result.stdout && <pre className="stream-out mono">{result.stdout}</pre>}
            {result.stderr && <pre className="stream-err mono">{result.stderr}</pre>}
            {!result.stdout && !result.stderr && (
              <div className="exec-empty">{t('（无标准输出或错误输出）')}</div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionRecord, SftpBookmark } from '@shared/types'
import { bookmarkTargetFingerprint } from '@shared/sftpTargets'
import { t, useLanguage } from '../i18n'
import { Icon } from './Icons'

export interface BookmarkOpenOutcome {
  ok: boolean
  error?: string
  cancelled?: boolean
  localFailed?: boolean
}

interface SftpBookmarksPanelProps {
  session: SessionRecord
  /** panel: inside SFTP drawer with jump actions; offline: sidebar management only. */
  mode: 'panel' | 'offline'
  /** Whether a jump can currently be attempted (connected session, panel visible). */
  canOpen: boolean
  unavailableReason?: string
  /** Last successfully listed remote/local directory; never an unsubmitted path box. */
  currentRemotePath?: string | null
  currentLocalPath?: string | null
  onOpen?: (bookmark: SftpBookmark, includeLocal: boolean) => Promise<BookmarkOpenOutcome>
  onCancelOpen?: () => void
  onOpenSuccess?: () => void
  onClose: () => void
  onNotice?: (text: string, tone?: 'info' | 'error') => void
}

type EditState =
  | { kind: 'rename'; bookmark: SftpBookmark; value: string; error: string }
  | null

function defaultBookmarkName(remotePath: string): string {
  const path = remotePath.replace(/\/+$/, '')
  if (!path || path === '/') return t('根目录')
  const parts = path.split('/')
  return parts[parts.length - 1] || t('根目录')
}

function sameLocal(a: string | null, b: string | null): boolean {
  return (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
}

export function SftpBookmarksPanel({
  session,
  mode,
  canOpen,
  unavailableReason,
  currentRemotePath,
  currentLocalPath,
  onOpen,
  onCancelOpen,
  onOpenSuccess,
  onClose,
  onNotice
}: SftpBookmarksPanelProps): React.JSX.Element {
  useLanguage()
  const [bookmarks, setBookmarks] = useState<SftpBookmark[]>([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [filter, setFilter] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveLocal, setSaveLocal] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [edit, setEdit] = useState<EditState>(null)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [openError, setOpenError] = useState<{
    bookmark: SftpBookmark
    message: string
    localFailed: boolean
    includeLocal: boolean
  } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const filterRef = useRef<HTMLInputElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const openSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const res = await window.remoteApi.bookmarks.list(session.id)
    if (!mountedRef.current) return
    setLoading(false)
    if (!res.ok) {
      setListError(res.error)
      return
    }
    setListError('')
    setBookmarks(res.data)
  }, [session.id])

  useEffect(() => {
    setLoading(true)
    setBookmarks([])
    setSaveName('')
    setSaveLocal(false)
    setSaveError('')
    setEdit(null)
    setOpenError(null)
    setFilter('')
    openSeqRef.current += 1
    setOpeningId(null)
    void refresh()
  }, [refresh])

  useEffect(() => {
    filterRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!openingId) return
    if (unavailableReason) {
      // The parent revoked this navigation on disconnect. Don't keep the
      // controls locked until an obsolete server response arrives.
      openSeqRef.current += 1
      setOpeningId(null)
      filterRef.current?.focus()
    } else {
      cancelButtonRef.current?.focus()
    }
  }, [openingId, unavailableReason])

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return bookmarks
    return bookmarks.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.remotePath.toLowerCase().includes(q) ||
        (b.localPath ?? '').toLowerCase().includes(q)
    )
  }, [bookmarks, filter])

  const canSaveCurrent = mode === 'panel' && Boolean(currentRemotePath)
  const localPairAvailable = Boolean(currentLocalPath)
  const displayRemote = currentRemotePath ?? ''
  const displayLocal = currentLocalPath ?? ''

  useEffect(() => {
    if (!canSaveCurrent) return
    setSaveName((prev) => (prev ? prev : defaultBookmarkName(currentRemotePath as string)))
  }, [canSaveCurrent, currentRemotePath])

  async function saveCurrent(): Promise<void> {
    if (!currentRemotePath) {
      setSaveError(t('当前没有已成功列出的远端目录'))
      return
    }
    setSaving(true)
    setSaveError('')
    const res = await window.remoteApi.bookmarks.save({
      sessionId: session.id,
      name: saveName,
      remotePath: currentRemotePath,
      localPath: saveLocal ? (currentLocalPath ?? null) : null
    })
    if (!mountedRef.current) return
    setSaving(false)
    if (!res.ok) {
      setSaveError(res.error)
      return
    }
    setSaveName('')
    setSaveLocal(false)
    onNotice?.(t('已保存书签：{name}', { name: res.data.name }))
    await refresh()
  }

  async function updateBookmark(
    bookmark: SftpBookmark,
    patch: { name?: string; remotePath?: string; localPath?: string | null; rebind?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    setBusyId(bookmark.id)
    const res = await window.remoteApi.bookmarks.save({
      id: bookmark.id,
      sessionId: session.id,
      name: patch.name ?? bookmark.name,
      remotePath: patch.remotePath ?? bookmark.remotePath,
      localPath: patch.localPath !== undefined ? patch.localPath : bookmark.localPath,
      rebind: patch.rebind === true
    })
    if (!mountedRef.current) return { ok: res.ok }
    setBusyId(null)
    if (!res.ok) return { ok: false, error: res.error }
    await refresh()
    return { ok: true }
  }

  async function removeBookmark(bookmark: SftpBookmark): Promise<void> {
    const message = t(
      '移除书签“{name}”？只删除本机书签，远端和本地目录及文件都会保留。',
      { name: bookmark.name }
    )
    if (!window.confirm(message)) return
    setBusyId(bookmark.id)
    const res = await window.remoteApi.bookmarks.delete(bookmark.id)
    if (!mountedRef.current) return
    setBusyId(null)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    await refresh()
  }

  async function clearPairing(bookmark: SftpBookmark): Promise<void> {
    const message = t('取消配对？\n远端书签：{remote}\n本地目录：{local}\n只移除本机配对，远端书签保留。', {
      remote: bookmark.remotePath,
      local: bookmark.localPath ?? ''
    })
    if (!window.confirm(message)) return
    const result = await updateBookmark(bookmark, { localPath: null, rebind: false })
    if (!result.ok) onNotice?.(result.error ?? t('保存失败'), 'error')
  }

  async function replaceLocal(bookmark: SftpBookmark): Promise<void> {
    if (!currentLocalPath) return
    const message = t('将本地目录改为当前目录？\n旧值：{old}\n新值：{next}', {
      old: bookmark.localPath ?? t('（无）'),
      next: currentLocalPath
    })
    if (!window.confirm(message)) return
    const result = await updateBookmark(bookmark, {
      localPath: currentLocalPath,
      rebind: false
    })
    if (!result.ok) onNotice?.(result.error ?? t('保存失败'), 'error')
  }

  async function replaceRemote(bookmark: SftpBookmark): Promise<void> {
    if (!currentRemotePath) return
    const message = t('用当前远端目录替换书签路径？\n旧值：{old}\n新值：{next}', {
      old: bookmark.remotePath,
      next: currentRemotePath
    })
    if (!window.confirm(message)) return
    const result = await updateBookmark(bookmark, {
      remotePath: currentRemotePath,
      localPath: bookmark.localPath,
      rebind: true
    })
    if (!result.ok) onNotice?.(result.error ?? t('保存失败'), 'error')
  }

  function beginEdit(bookmark: SftpBookmark): void {
    setEdit({ kind: 'rename', bookmark, value: bookmark.name, error: '' })
  }

  async function submitRename(): Promise<void> {
    if (!edit) return
    const name = edit.value.trim()
    if (!name) {
      setEdit({ ...edit, error: t('书签名称不能为空') })
      return
    }
    const result = await updateBookmark(edit.bookmark, { name, rebind: false })
    if (!mountedRef.current) return
    if (!result.ok) {
      setEdit({ ...edit, error: result.error ?? t('保存失败') })
      return
    }
    setEdit(null)
  }

  async function openBookmark(bookmark: SftpBookmark, includeLocal: boolean): Promise<void> {
    if (!onOpen) {
      onNotice?.(t('请在已连接会话的文件面板中打开'), 'info')
      return
    }
    if (!canOpen) {
      onNotice?.(unavailableReason ?? t('会话尚未连接，无法打开书签'), 'error')
      return
    }
    const seq = ++openSeqRef.current
    setOpenError(null)
    setOpeningId(bookmark.id)
    const outcome = await onOpen(bookmark, includeLocal)
    if (!mountedRef.current || seq !== openSeqRef.current) return
    setOpeningId(null)
    if (outcome.cancelled) return
    if (outcome.ok) {
      onOpenSuccess?.()
      return
    }
    const message = outcome.error ?? t('打开书签失败')
    setOpenError({
      bookmark,
      message,
      localFailed: outcome.localFailed === true,
      includeLocal
    })
  }

  function cancelOpen(): void {
    openSeqRef.current += 1
    onCancelOpen?.()
    setOpeningId(null)
    filterRef.current?.focus()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    event.stopPropagation()
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        'input:enabled, button:enabled, summary'
      )).filter((control) => control.getClientRects().length > 0)
      const first = controls[0]
      const last = controls.at(-1)
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first)?.focus()
      }
      return
    }
    if (event.key !== 'Escape') return
    event.preventDefault()
    const menu = event.currentTarget.querySelector('details[open]')
    if (menu) {
      menu.removeAttribute('open')
      menu.querySelector('summary')?.focus()
    } else if (openingId) {
      cancelOpen()
    } else if (edit || openError) {
      setEdit(null)
      setOpenError(null)
      filterRef.current?.focus()
    } else {
      onClose()
    }
  }

  const staleNote = t('目标已变更，请重新选择目录')

  return (
    <div
      className="modal bookmark-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'offline' ? t('管理目录书签') : t('目录书签')}
      data-testid="bookmark-overlay"
      onKeyDown={handleKeyDown}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="bookmark-head">
        <div className="bookmark-title">
          <strong>{t('目录书签')}</strong>
          <span className="bookmark-sub mono">
            {session.name} · {session.username ? `${session.username}@` : ''}
            {session.host}:{session.port}
          </span>
        </div>
        <button
          type="button"
          className="icon-btn"
          title={t('关闭书签')}
          aria-label={t('关闭书签')}
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="bookmark-hint">{t('仅保存在本机。打开书签不会传输文件。')}</div>
      {unavailableReason && <div className="bookmark-hint" role="status">{unavailableReason}</div>}

      <div className="bookmark-tools">
        <input
          ref={filterRef}
          className="bookmark-filter"
          value={filter}
          readOnly={openingId !== null}
          placeholder={t('筛选名称或路径')}
          aria-label={t('筛选名称或路径')}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault()
          }}
        />
        {mode === 'panel' && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!canSaveCurrent || saving}
            title={
              canSaveCurrent
                ? currentRemotePath ?? undefined
                : t('进入常用目录并成功列出后再保存')
            }
            data-testid="bookmark-save-toggle"
            onClick={() => {
              setSaveError('')
              setSaveName(currentRemotePath ? defaultBookmarkName(currentRemotePath) : '')
              setSaveLocal(false)
              document.getElementById('bookmark-save-form')?.scrollIntoView({ block: 'nearest' })
              setSaving(false)
              setOpenError(null)
            }}
          >
            {t('保存当前目录')}
          </button>
        )}
      </div>

      {mode === 'panel' && canSaveCurrent && (
        <form
          id="bookmark-save-form"
          className="bookmark-save"
          onSubmit={(e) => {
            e.preventDefault()
            void saveCurrent()
          }}
        >
          <div className="bookmark-save-paths mono">
            <span>{t('会话')}：{session.name}</span>
            <span>{t('远端')}：{displayRemote}</span>
          </div>
          <label>
            {t('书签名称')}
            <input
              value={saveName}
              maxLength={64}
              onChange={(e) => {
                setSaveName(e.target.value)
                setSaveError('')
              }}
              placeholder={t('例如 站点根目录')}
            />
          </label>
          <label className="appearance-check">
            <input
              type="checkbox"
              checked={saveLocal}
              disabled={!localPairAvailable}
              onChange={(e) => setSaveLocal(e.target.checked)}
            />
            {t('同时记住当前本地目录')}
          </label>
          {saveLocal && (
            <div className="bookmark-save-paths mono">
              <span>{t('本地')}：{displayLocal}</span>
            </div>
          )}
          {!localPairAvailable && (
            <div className="appearance-hint">{t('当前尚未成功列出本地目录，无法配对。')}</div>
          )}
          {saveError && <div className="form-error">{saveError}</div>}
          <div className="modal-actions">
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => {
                setSaveName('')
                setSaveError('')
              }}
            >
              {t('清空')}
            </button>
            <button
              type="submit"
              className="btn-primary btn-xs"
              disabled={saving || !saveName.trim()}
              data-testid="bookmark-save-submit"
            >
              {saving ? t('保存中…') : t('保存书签')}
            </button>
          </div>
        </form>
      )}

      {edit && (
        <form
          className="bookmark-rename"
          onSubmit={(e) => {
            e.preventDefault()
            void submitRename()
          }}
        >
          <label>
            {t('重命名书签')}
            <input
              autoFocus
              value={edit.value}
              maxLength={64}
              onChange={(e) => setEdit({ ...edit, value: e.target.value, error: '' })}
            />
          </label>
          {edit.error && <div className="form-error">{edit.error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn-ghost btn-xs" onClick={() => setEdit(null)}>
              {t('取消')}
            </button>
            <button type="submit" className="btn-primary btn-xs" disabled={busyId === edit.bookmark.id}>
              {t('保存名称')}
            </button>
          </div>
        </form>
      )}

      {openError && (
        <div className="bookmark-error" role="alert" data-testid="bookmark-open-error">
          <div className="bookmark-error-text">{openError.message}</div>
          <div className="bookmark-error-actions">
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => setOpenError(null)}
            >
              {t('返回书签')}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={openingId !== null}
              onClick={() => void openBookmark(openError.bookmark, openError.includeLocal)}
            >
              {openError.includeLocal ? t('重试两侧') : t('重试')}
            </button>
            {openError.includeLocal && openError.localFailed && (
              <button
                type="button"
                className="btn-primary btn-xs"
                disabled={openingId !== null}
                data-testid="bookmark-open-remote-only"
                onClick={() => void openBookmark(openError.bookmark, false)}
              >
                {t('仅打开远端')}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="bookmark-list" role="list">
        {loading && <div className="sftp-hint">{t('正在读取本机书签…')}</div>}
        {!loading && listError && <div className="form-error">{listError}</div>}
        {!loading && !listError && bookmarks.length === 0 && (
          <div className="sftp-hint">
            {t('还没有书签。进入常用目录后，选择「保存当前目录」。')}
          </div>
        )}
        {!loading &&
          !listError &&
          bookmarks.length > 0 &&
          filtered.length === 0 && <div className="sftp-hint">{t('没有匹配的书签')}</div>}
        {filtered.map((bookmark) => {
          const fingerprint = bookmarkTargetFingerprint(session)
          const staleHere = bookmark.stale || bookmark.targetFingerprint !== fingerprint
          const busy = busyId === bookmark.id || openingId !== null
          const isOpening = openingId === bookmark.id
          const openDisabled = !onOpen || !canOpen || staleHere || busy || saving
          const hasLocal = Boolean(bookmark.localPath)
          const sameAsCurrentRemote =
            mode === 'panel' &&
            Boolean(currentRemotePath) &&
            currentRemotePath === bookmark.remotePath &&
            sameLocal(bookmark.localPath, saveLocal ? currentLocalPath ?? null : bookmark.localPath)
          return (
            <div
              key={bookmark.id}
              className={`bookmark-item${staleHere ? ' is-stale' : ''}`}
              role="listitem"
              data-testid="bookmark-item"
              data-bookmark-name={bookmark.name}
            >
              <div className="bookmark-item-main">
                <div className="bookmark-item-name">{bookmark.name}</div>
                <div className="bookmark-item-paths mono">
                  <span title={bookmark.remotePath}>{t('远端')} {bookmark.remotePath}</span>
                  {bookmark.localPath && (
                    <span title={bookmark.localPath}>
                      {t('本地')} {bookmark.localPath}
                    </span>
                  )}
                </div>
                {staleHere && <div className="bookmark-stale-note">{t(staleNote)}</div>}
                {isOpening && (
                  <div className="bookmark-opening">
                    <span>{t('正在打开…')}</span>
                    <button ref={cancelButtonRef} type="button" className="btn-ghost btn-xs" onClick={cancelOpen}>
                      {t('取消')}
                    </button>
                  </div>
                )}
                {!staleHere && sameAsCurrentRemote && (
                  <div className="bookmark-stale-note">{t('当前已在此目录')}</div>
                )}
              </div>
              <div className="bookmark-item-actions">
                {hasLocal ? (
                  <>
                    <button
                      type="button"
                      className="btn-primary btn-xs"
                      disabled={openDisabled}
                      title={
                        !onOpen
                          ? t('请在已连接会话的文件面板中打开')
                          : !canOpen
                            ? unavailableReason ?? t('会话尚未连接，无法打开书签')
                            : staleHere
                              ? staleNote
                              : undefined
                      }
                      onClick={() => void openBookmark(bookmark, true)}
                    >
                      {t('打开两侧')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={openDisabled}
                      onClick={() => void openBookmark(bookmark, false)}
                    >
                      {t('仅打开远端')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    disabled={openDisabled}
                    title={
                      !onOpen
                        ? t('请在已连接会话的文件面板中打开')
                        : !canOpen
                          ? unavailableReason ?? t('会话尚未连接，无法打开书签')
                          : staleHere
                            ? staleNote
                            : undefined
                    }
                    onClick={() => void openBookmark(bookmark, false)}
                  >
                    {t('打开远端')}
                  </button>
                )}
                <details className="bookmark-more">
                  <summary className="btn-ghost btn-xs">{t('更多')}</summary>
                  <div className="bookmark-more-menu">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const target = document.activeElement as HTMLElement | null
                        ;(target?.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open')
                        beginEdit(bookmark)
                      }}
                    >
                      {t('改名…')}
                    </button>
                    {mode === 'panel' && currentLocalPath && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const target = document.activeElement as HTMLElement | null
                          ;(target?.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open')
                          void replaceLocal(bookmark)
                        }}
                      >
                        {hasLocal ? t('改用当前本地目录') : t('配对本机目录')}
                      </button>
                    )}
                    {mode === 'panel' && currentRemotePath && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const target = document.activeElement as HTMLElement | null
                          ;(target?.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open')
                          void replaceRemote(bookmark)
                        }}
                      >
                        {staleHere ? t('用当前远端目录替换并重新绑定') : t('用当前远端目录替换')}
                      </button>
                    )}
                    {hasLocal && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const target = document.activeElement as HTMLElement | null
                          ;(target?.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open')
                          void clearPairing(bookmark)
                        }}
                      >
                        {t('取消配对')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => {
                        const target = document.activeElement as HTMLElement | null
                        ;(target?.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open')
                        void removeBookmark(bookmark)
                      }}
                    >
                      {t('移除书签')}
                    </button>
                  </div>
                </details>
              </div>
            </div>
          )
        })}
      </div>
      <div className="bookmark-foot">
        <span className="appearance-hint">
          {t('打开书签不会传输文件，也不会改变终端工作目录。')}
        </span>
        <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
          {t('关闭')}
        </button>
      </div>
    </div>
  )
}

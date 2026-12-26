import { useMemo, useState } from 'react'
import type {
  SessionGroupRecord,
  SessionImportConflictMode,
  SessionImportPreview,
  SessionImportResult,
  SessionRecord
} from '@shared/types'
import { t, useLanguage } from '../i18n'
import { groupPathNames } from '@shared/sessionOrg'

interface SessionTransferModalProps {
  sessions: SessionRecord[]
  groups: SessionGroupRecord[]
  onClose: () => void
  onImported: () => void | Promise<void>
  onNotice?: (text: string, tone?: 'info' | 'error') => void
}

export function SessionTransferModal({
  sessions,
  groups,
  onClose,
  onImported,
  onNotice
}: SessionTransferModalProps): React.JSX.Element {
  useLanguage()
  const [tab, setTab] = useState<'export' | 'import'>('export')

  const [exportIds, setExportIds] = useState<Set<string>>(
    () => new Set(sessions.map((s) => s.id))
  )
  const [includeNotes, setIncludeNotes] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportWarnings, setExportWarnings] = useState<string[]>([])

  const [preview, setPreview] = useState<SessionImportPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [selectedImportKeys, setSelectedImportKeys] = useState<Set<string>>(new Set())
  const [conflictMode, setConflictMode] = useState<SessionImportConflictMode>('skip')
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<SessionImportResult | null>(null)

  // A background refresh must not reselect an excluded host or add a new one to the export.
  const selectedIds = useMemo(
    () => sessions.filter((s) => exportIds.has(s.id)).map((s) => s.id),
    [sessions, exportIds]
  )

  const candidateNameByKey = useMemo(() => {
    const map = new Map<string, string>()
    if (preview) {
      for (const candidate of preview.candidates) map.set(candidate.exportKey, candidate.name)
    }
    return map
  }, [preview])

  function toggleExport(id: string): void {
    setExportIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function handleExport(): Promise<void> {
    if (selectedIds.length === 0) return
    setExporting(true)
    setExportWarnings([])
    const res = await window.remoteApi.session.exportJson({
      ids: selectedIds,
      includeNotes
    })
    setExporting(false)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    setExportWarnings(res.data.warnings)
    if (res.data.saved) {
      onNotice?.(t('已导出 {count} 个会话', { count: res.data.count }))
    }
  }

  async function loadPreview(input: {
    source: 'json' | 'ssh-config'
    useDefaultSshConfig?: boolean
  }): Promise<void> {
    setPreviewLoading(true)
    setPreview(null)
    setConflictMode('skip')
    setImportResult(null)
    try {
      const res = await window.remoteApi.session.importPreview(input)
      if (!res.ok) {
        onNotice?.(res.error, 'error')
        return
      }
      if (!res.data) return
      setPreview(res.data)
      setSelectedImportKeys(new Set(res.data.candidates.map((c) => c.exportKey)))
    } finally {
      setPreviewLoading(false)
    }
  }

  function toggleImportKey(key: string): void {
    setSelectedImportKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function handleCommitImport(): Promise<void> {
    if (!preview || selectedImportKeys.size === 0) return
    setImporting(true)
    const res = await window.remoteApi.session.importCommit({
      candidates: preview.candidates,
      selectedKeys: [...selectedImportKeys],
      conflictMode
    })
    setImporting(false)
    if (!res.ok) {
      onNotice?.(res.error, 'error')
      return
    }
    setImportResult(res.data)
    const message = t(
      '导入完成：新增 {created}，更新 {updated}，跳过 {skipped}，失败 {failed}，分组 {groupsCreated}，端口转发 {portForwardsCreated}',
      {
        created: res.data.created,
        updated: res.data.updated,
        skipped: res.data.skipped,
        failed: res.data.failed,
        groupsCreated: res.data.groupsCreated,
        portForwardsCreated: res.data.portForwardsCreated
      }
    )
    onNotice?.(message, res.data.failed > 0 ? 'error' : 'info')
    await onImported()
  }

  const allExportSelected = sessions.length > 0 && selectedIds.length === sessions.length
  const allImportSelected =
    preview !== null &&
    preview.candidates.length > 0 &&
    selectedImportKeys.size === preview.candidates.length

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal session-transfer-modal"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>{t('会话导入 / 导出')}</h2>
          <button type="button" className="icon-btn" onClick={onClose} title={t('关闭')}>
            ×
          </button>
        </div>

        <div className="transfer-tabs">
          <button
            type="button"
            className={`eff-tab ${tab === 'export' ? 'is-active' : ''}`}
            onClick={() => setTab('export')}
          >
            {t('导出')}
          </button>
          <button
            type="button"
            className={`eff-tab ${tab === 'import' ? 'is-active' : ''}`}
            onClick={() => setTab('import')}
          >
            {t('导入')}
          </button>
        </div>

        <div className="transfer-body">
          {tab === 'export' ? (
            <div className="transfer-pane">
              <p className="transfer-hint">
                {t(
                  '导出文件不包含密码、代理密码、私钥内容、令牌或 MCP 授权；用户名、地址、私钥路径等非密配置也可能敏感。'
                )}
              </p>
              <label className="checkbox-row transfer-notes-toggle">
                <input
                  type="checkbox"
                  checked={includeNotes}
                  onChange={(e) => setIncludeNotes(e.target.checked)}
                />
                <span>{t('包含备注（备注可能含用户手填的敏感内容）')}</span>
              </label>
              <div className="transfer-toolbar">
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() =>
                    setExportIds(allExportSelected ? new Set() : new Set(sessions.map((s) => s.id)))
                  }
                >
                  {allExportSelected ? t('取消全选') : t('全选')}
                </button>
                <span className="transfer-count">
                  {t('已选 {count} / {total}', {
                    count: selectedIds.length,
                    total: sessions.length
                  })}
                </span>
              </div>
              <div className="transfer-list">
                {sessions.length === 0 ? (
                  <div className="pf-empty">{t('暂无可导出的会话')}</div>
                ) : (
                  sessions.map((session) => (
                    <label key={session.id} className="transfer-item">
                      <input
                        type="checkbox"
                        checked={exportIds.has(session.id)}
                        onChange={() => toggleExport(session.id)}
                      />
                      <span className="transfer-item-name" title={session.name}>{session.name}</span>
                      {session.groupId && <span className="net-tag group-tag">{groupPathNames(groups, session.groupId).join(' / ')}</span>}
                      <span className={`proto-pill proto-${session.type}`}>
                        {session.type.toUpperCase()}
                      </span>
                      <span className="transfer-item-sub mono">
                        {session.type === 'ssh' ? `${session.username || '-'}@` : ''}
                        {session.host}:{session.port}
                      </span>
                    </label>
                  ))
                )}
              </div>
              {exportWarnings.length > 0 && (
                <ul className="transfer-warnings">
                  {exportWarnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
              )}
              <div className="modal-actions">
                <button type="button" className="btn-ghost" onClick={onClose}>
                  {t('关闭')}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleExport()}
                  disabled={exporting || selectedIds.length === 0}
                >
                  {exporting
                    ? t('导出中…')
                    : t('导出选中会话（{count}）', { count: selectedIds.length })}
                </button>
              </div>
            </div>
          ) : (
            <div className="transfer-pane">
              <div className="transfer-source-row">
                <button
                  type="button"
                  className="btn-primary btn-xs"
                  onClick={() =>
                    void loadPreview({ source: 'ssh-config', useDefaultSshConfig: true })
                  }
                  disabled={previewLoading}
                >
                  {t('从 ~/.ssh/config 导入')}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() =>
                    void loadPreview({ source: 'ssh-config', useDefaultSshConfig: false })
                  }
                  disabled={previewLoading}
                >
                  {t('选择 SSH Config 文件')}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => void loadPreview({ source: 'json' })}
                  disabled={previewLoading}
                >
                  {t('选择 JSON 文件')}
                </button>
              </div>

              {previewLoading && <div className="pf-empty">{t('解析中…')}</div>}

              {preview && (
                <>
                  <div className="transfer-file mono" title={preview.filePath}>
                    {t('来源：')}
                    {preview.source === 'json' ? 'JSON' : 'SSH Config'} · {preview.filePath}
                  </div>
                  {preview.warnings.length > 0 && (
                    <ul className="transfer-warnings">
                      {preview.warnings.map((warning, idx) => (
                        <li key={idx}>{warning}</li>
                      ))}
                    </ul>
                  )}
                  <div className="transfer-toolbar">
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() =>
                        setSelectedImportKeys(
                          allImportSelected
                            ? new Set()
                            : new Set(preview.candidates.map((c) => c.exportKey))
                        )
                      }
                    >
                      {allImportSelected ? t('取消全选') : t('全选')}
                    </button>
                    <span className="transfer-count">
                      {t('已选 {count} / {total}', {
                        count: selectedImportKeys.size,
                        total: preview.candidates.length
                      })}
                    </span>
                  </div>
                  <div className="transfer-list">
                    {preview.candidates.length === 0 ? (
                      <div className="pf-empty">{t('未解析到可导入的会话')}</div>
                    ) : (
                      preview.candidates.map((candidate) => (
                        <div key={candidate.exportKey} className="transfer-item import-item">
                          <label className="transfer-item-main">
                            <input
                              type="checkbox"
                              checked={selectedImportKeys.has(candidate.exportKey)}
                              onChange={() => toggleImportKey(candidate.exportKey)}
                            />
                            <span className="transfer-item-name">{candidate.name}</span>
                            <span className={`proto-pill proto-${candidate.type}`}>
                              {candidate.type.toUpperCase()}
                            </span>
                            <span className="transfer-item-sub mono">
                              {candidate.type === 'ssh' ? `${candidate.username || '-'}@` : ''}
                              {candidate.host}:{candidate.port}
                            </span>
                          </label>
                          <div className="transfer-item-extra">
                            <span className="net-tag group-tag">
                              {t('分组：{path}', {
                                path: (candidate.groupPath ?? (conflictMode === 'overwrite'
                                  ? candidate.conflictTarget?.groupPath : undefined))?.join(' / ') || t('未分组')
                              })}
                            </span>
                            {candidate.jumpExportKey && (
                              <span className="net-tag jump-tag">
                                {t('跳板：{name}', {
                                  name:
                                    candidateNameByKey.get(candidate.jumpExportKey) ??
                                    candidate.jumpExportKey
                                })}
                              </span>
                            )}
                            {candidate.portForwards.length > 0 && (
                              <span className="net-tag proxy-tag">
                                {t('转发规则 {count}', {
                                  count: candidate.portForwards.length
                                })}
                              </span>
                            )}
                            {candidate.conflictAmbiguous && (
                              <span className="net-tag conflict-tag">
                                {t('存在多个同名候选（{count}）', {
                                  count: candidate.conflictCandidateIds?.length ?? 0
                                })}
                              </span>
                            )}
                            {candidate.conflictTarget && (
                              <span className="net-tag conflict-tag">
                                {t('现有目标：{path} · {protocol} · {address}', {
                                  path: candidate.conflictTarget.groupPath.join(' / ') || t('未分组'),
                                  protocol: candidate.conflictTarget.type.toUpperCase(),
                                  address: `${candidate.conflictTarget.username || '-'}@${candidate.conflictTarget.host}:${candidate.conflictTarget.port}`
                                })}
                              </span>
                            )}
                          </div>
                          {candidate.warnings.length > 0 && (
                            <ul className="transfer-candidate-warnings">
                              {candidate.warnings.map((warning, idx) => (
                                <li key={idx}>{warning}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ))
                    )}
                  </div>

                  <div className="transfer-conflict-row">
                    <span className="transfer-conflict-label">{t('冲突处理策略')}</span>
                    <label className="checkbox-row">
                      <input
                        type="radio"
                        name="conflict-mode"
                        checked={conflictMode === 'skip'}
                        onChange={() => setConflictMode('skip')}
                      />
                      <span>{t('跳过同名会话')}</span>
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="radio"
                        name="conflict-mode"
                        checked={conflictMode === 'duplicate'}
                        onChange={() => setConflictMode('duplicate')}
                      />
                      <span>{t('新建副本')}</span>
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="radio"
                        name="conflict-mode"
                        checked={conflictMode === 'overwrite'}
                        onChange={() => setConflictMode('overwrite')}
                      />
                      <span>{t('覆盖配置（保留密码）')}</span>
                    </label>
                  </div>

                  {importResult && (
                    <div className="transfer-result">
                      <div className="transfer-result-title">{t('导入完成')}</div>
                      <div className="transfer-result-meta mono">
                        {t('新增 {created} · 更新 {updated} · 跳过 {skipped} · 失败 {failed} · 分组 {groupsCreated} · 端口转发 {portForwardsCreated}', {
                          created: importResult.created,
                          updated: importResult.updated,
                          skipped: importResult.skipped,
                          failed: importResult.failed,
                          groupsCreated: importResult.groupsCreated,
                          portForwardsCreated: importResult.portForwardsCreated
                        })}
                      </div>
                      {importResult.warnings.length > 0 && (
                        <ul className="transfer-warnings">
                          {importResult.warnings.map((warning, idx) => (
                            <li key={idx}>{warning}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="modal-actions">
                    <button type="button" className="btn-ghost" onClick={onClose}>
                      {t('关闭')}
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => void handleCommitImport()}
                      disabled={importing || selectedImportKeys.size === 0}
                    >
                      {importing
                        ? t('导入中…')
                        : t('执行导入（已选 {count}）', {
                            count: selectedImportKeys.size
                          })}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

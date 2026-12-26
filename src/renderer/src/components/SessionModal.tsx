import { useMemo, useState } from 'react'
import type {
  RdpOptions,
  SessionColor,
  SessionGroupRecord,
  SessionInput,
  SessionRecord,
  SessionType,
  SshProxyType
} from '@shared/types'
import { t, useLanguage } from '../i18n'
import {
  SESSION_COLORS,
  buildCopySessionInput,
  buildSessionTree,
  flattenTreeGroups,
  groupPathNames,
  suggestCopyName
} from '@shared/sessionOrg'
import {
  RDP_MAX_HEIGHT,
  RDP_MAX_WIDTH,
  RDP_MIN_HEIGHT,
  RDP_MIN_WIDTH,
  cloneDefaultRdpOptions
} from '@shared/rdp'

interface SessionModalProps {
  editing: SessionRecord | null
  copyFrom?: SessionRecord | null
  initialType?: SessionType
  initialGroupId?: string | null
  groups: SessionGroupRecord[]
  sessions: SessionRecord[]
  onClose: () => void
  onSaved: (record: SessionRecord) => void
}

const RDP_PRESETS: Array<{ label: string; width: number; height: number }> = [
  { label: '1280×720', width: 1280, height: 720 },
  { label: '1366×768', width: 1366, height: 768 },
  { label: '1600×900', width: 1600, height: 900 },
  { label: '1920×1080', width: 1920, height: 1080 }
]

const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')

const COLOR_LABELS: Record<SessionColor, string> = {
  slate: '石板灰',
  red: '红色',
  orange: '橙色',
  amber: '琥珀色',
  green: '绿色',
  teal: '青色',
  blue: '蓝色',
  indigo: '靛蓝色',
  purple: '紫色',
  pink: '粉色'
}

function createInitialForm(
  editing: SessionRecord | null,
  copyFrom: SessionRecord | null | undefined,
  initialType: SessionType | undefined,
  initialGroupId: string | null | undefined,
  sessions: SessionRecord[]
): SessionInput {
  if (editing) {
    return {
      id: editing.id,
      name: editing.name,
      type: editing.type,
      host: editing.host,
      port: editing.port,
      username: editing.username,
      authType: editing.authType,
      keyPath: editing.keyPath,
      password: '',
      jumpSessionId: editing.jumpSessionId,
      proxyType: editing.proxyType,
      proxyHost: editing.proxyHost,
      proxyPort: editing.proxyPort,
      proxyUsername: editing.proxyUsername,
      proxyPassword: '',
      clearProxySecret: false,
      groupId: editing.groupId ?? null,
      isFavorite: editing.isFavorite === true,
      note: editing.note ?? '',
      tags: Array.isArray(editing.tags) ? [...editing.tags] : [],
      color: editing.color ?? null,
      rdpOptions:
        editing.type === 'rdp'
          ? editing.rdpOptions
            ? { ...editing.rdpOptions, drives: [...editing.rdpOptions.drives] }
            : cloneDefaultRdpOptions()
          : null
    }
  }
  if (copyFrom) {
    return buildCopySessionInput(
      copyFrom,
      suggestCopyName(
        copyFrom.name,
        sessions.map((session) => session.name),
        t('副本')
      )
    )
  }
  const type: SessionType = initialType === 'rdp' ? 'rdp' : 'ssh'
  return {
    name: '',
    type,
    host: '',
    port: type === 'rdp' ? 3389 : 22,
    username: '',
    authType: 'password',
    keyPath: null,
    password: '',
    jumpSessionId: null,
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    proxyPassword: '',
    clearProxySecret: false,
    groupId: initialGroupId ?? null,
    isFavorite: false,
    note: '',
    tags: [],
    color: null,
    rdpOptions: type === 'rdp' ? cloneDefaultRdpOptions() : null
  }
}

function tagsToText(tags: string[] | undefined): string {
  return Array.isArray(tags) ? tags.join(', ') : ''
}

function parseTagsText(text: string): string[] {
  return text
    .split(/[,，]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function SessionModal({
  editing,
  copyFrom,
  initialType,
  initialGroupId,
  groups,
  sessions,
  onClose,
  onSaved
}: SessionModalProps): React.JSX.Element {
  useLanguage()
  const [form, setForm] = useState<SessionInput>(() =>
    createInitialForm(editing, copyFrom, initialType, initialGroupId, sessions)
  )
  const [tagsText, setTagsText] = useState(() => tagsToText(form.tags))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const jumpCandidates = useMemo(() => {
    const selfId = editing?.id
    const byId = new Map(sessions.map((s) => [s.id, s]))
    const wouldCycle = (candidateId: string): boolean => {
      if (!selfId) return false
      const seen = new Set<string>()
      let current: string | null = candidateId
      while (current) {
        if (current === selfId) return true
        if (seen.has(current)) return false
        seen.add(current)
        current = byId.get(current)?.jumpSessionId ?? null
      }
      return false
    }
    return sessions.filter(
      (s) => s.type === 'ssh' && s.id !== selfId && !wouldCycle(s.id)
    )
  }, [sessions, editing])

  const groupOptions = useMemo(() => {
    const tree = buildSessionTree(groups, [])
    return flattenTreeGroups(tree).map((group) => ({
      id: group.id,
      label: groupPathNames(groups, group.id).join(' / ')
    }))
  }, [groups])

  const proxyDisabled = form.type !== 'ssh' || Boolean(form.jumpSessionId)
  const rdpOptions: RdpOptions = form.rdpOptions ?? cloneDefaultRdpOptions()
  // Keep the editing mode even while a dimension is empty or happens to match a preset.
  const [resolutionMode, setResolutionMode] = useState(() =>
    rdpOptions.width === null ? 'auto' : RDP_PRESETS.find(
      (preset) => preset.width === rdpOptions.width && preset.height === rdpOptions.height
    )?.label ?? 'custom'
  )
  const changedRdpTarget = editing?.type === 'rdp' &&
    (form.host.trim() !== editing.host || form.port !== editing.port)
  const showFixedResolution =
    rdpOptions.displayMode === 'window' && !rdpOptions.multiMonitor

  function updateRdpOption(patch: Partial<RdpOptions>): void {
    setForm((prev) => ({
      ...prev,
      rdpOptions: { ...(prev.rdpOptions ?? cloneDefaultRdpOptions()), ...patch }
    }))
  }

  function onTargetChanged(nextHost: string, nextPort: number): void {
    setForm((prev) => {
      const next = { ...prev, host: nextHost, port: nextPort }
      if ((nextHost !== prev.host || nextPort !== prev.port) && prev.rdpOptions) {
        // Sharing selections belong to the previous target and must be re-enabled.
        next.rdpOptions = { ...prev.rdpOptions, drives: [], clipboard: false }
      }
      return next
    })
  }

  async function onSubmit(e: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault()
    setSaving(true)
    setError('')
    const proxyEnabled =
      form.type === 'ssh' && form.proxyType !== undefined && form.proxyType !== 'none'
    const payload: SessionInput = {
      ...form,
      // RDP and key auth never store passwords; blank password on edit preserves existing secret.
      password:
        form.type === 'ssh' && form.authType === 'password' && form.password
          ? form.password
          : null,
      keyPath: form.type === 'ssh' && form.authType === 'key' ? form.keyPath : null,
      jumpSessionId:
        form.type === 'ssh' && form.jumpSessionId ? form.jumpSessionId : null,
      proxyType: form.type === 'ssh' ? form.proxyType ?? 'none' : 'none',
      proxyHost: proxyEnabled ? form.proxyHost ?? '' : '',
      proxyPort: proxyEnabled ? Number(form.proxyPort) || 0 : 0,
      proxyUsername: proxyEnabled ? form.proxyUsername ?? '' : '',
      proxyPassword: proxyEnabled && form.proxyPassword ? form.proxyPassword : null,
      clearProxySecret: proxyEnabled && form.clearProxySecret === true,
      groupId: form.groupId ?? null,
      isFavorite: form.isFavorite === true,
      note: form.note ?? '',
      tags: parseTagsText(tagsText),
      color: form.color ?? null,
      rdpOptions:
        form.type === 'rdp'
          ? rdpOptions
          : null
    }
    const res = await window.remoteApi.session.save(payload)
    setSaving(false)
    if (!res.ok) {
      setError(res.error)
      return
    }
    onSaved(res.data)
  }

  const displayTitle = editing
    ? t('编辑会话 · {name}', { name: editing.name })
    : copyFrom
      ? t('复制会话配置')
      : t('新建会话')

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal session-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{displayTitle}</h2>
          <button type="button" className="icon-btn" onClick={onClose} title={t('关闭')}>
            ×
          </button>
        </div>

        <form onSubmit={onSubmit} className="modal-form">
          {copyFrom && (
            <p className="form-hint copy-hint">
              {t('已复制非密配置到新会话：密码、授权、最近使用与本地共享不会继承。')}
              {copyFrom.authType === 'key' && copyFrom.keyPath
                ? ` ${t('保留了私钥路径（不会读取私钥文件内容）：{path}', { path: copyFrom.keyPath })}`
                : ''}
            </p>
          )}
          {editing?.type === 'rdp' && editing.rdpOptionsCorrupted && (
            <p className="form-warning">
              {t('已保存的 RDP 共享或显示配置损坏，已使用安全默认值，请重新编辑后保存。')}
            </p>
          )}

          <div className="form-grid">
            <label className="span-2">
              {t('会话名称')}
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('例如：生产跳板机 / 测试库')}
                required
                autoFocus
              />
            </label>

            <label>
              {t('协议类型')}
              <select
                value={form.type}
                onChange={(e) => {
                  const type = e.target.value as SessionInput['type']
                  setResolutionMode('auto')
                  const nextPort =
                    type === 'rdp' && form.port === 22
                      ? 3389
                      : type === 'ssh' && form.port === 3389
                        ? 22
                        : form.port
                  setForm({
                    ...form,
                    type,
                    port: nextPort,
                    // Never carry the SSH username into RDP or vice versa.
                    username: '',
                    authType: 'password',
                    keyPath: null,
                    password: '',
                    jumpSessionId: null,
                    proxyType: 'none',
                    proxyHost: '',
                    proxyPort: 0,
                    proxyUsername: '',
                    proxyPassword: '',
                    clearProxySecret: false,
                    rdpOptions:
                      type === 'rdp'
                        ? form.rdpOptions ?? cloneDefaultRdpOptions()
                        : null
                  })
                }}
              >
                <option value="ssh">{t('SSH 终端')}</option>
                <option value="rdp">{t('RDP 远程桌面（mstsc）')}</option>
              </select>
            </label>

            <label>
              {t('端口')}
              <input
                type="number"
                min={1}
                max={65535}
                value={form.port || ''}
                onChange={(e) => {
                  const port = Number(e.target.value)
                  if (form.type === 'rdp') onTargetChanged(form.host, port)
                  else setForm({ ...form, port })
                }}
                required
              />
            </label>

            <label className="span-2">
              {t('主机地址')}
              <input
                className="mono"
                value={form.host}
                onChange={(e) => {
                  if (form.type === 'rdp') onTargetChanged(e.target.value, form.port)
                  else setForm({ ...form, host: e.target.value })
                }}
                placeholder={t('IP 或域名，例如 10.0.0.12')}
                required
              />
            </label>

            {form.type === 'ssh' && (
              <>
                <label>
                  {t('用户名')}
                  <input
                    className="mono"
                    value={form.username}
                    onChange={(e) => setForm({ ...form, username: e.target.value })}
                    placeholder="root / ubuntu"
                  />
                </label>

                <label>
                  {t('认证方式')}
                  <select
                    value={form.authType}
                    onChange={(e) =>
                      setForm({ ...form, authType: e.target.value as SessionInput['authType'] })
                    }
                  >
                    <option value="password">{t('密码认证')}</option>
                    <option value="key">{t('私钥文件')}</option>
                  </select>
                </label>

                {form.authType === 'key' ? (
                  <label className="span-2">
                    {t('私钥文件路径')}
                    <input
                      className="mono"
                      value={form.keyPath ?? ''}
                      onChange={(e) => setForm({ ...form, keyPath: e.target.value })}
                      placeholder="例如 C:\Users\name\.ssh\id_ed25519"
                    />
                  </label>
                ) : (
                  <label className="span-2">
                    {t('密码（safeStorage 加密存储）')}
                    <input
                      type="password"
                      value={form.password ?? ''}
                      onChange={(e) => setForm({ ...form, password: e.target.value })}
                      placeholder={
                        editing?.hasSecret
                          ? t('已保存密码，留空则保留原密码')
                          : t('输入 SSH 登录密码')
                      }
                      autoComplete="new-password"
                    />
                  </label>
                )}
              </>
            )}

            {form.type === 'rdp' && (
              <div className="span-2 rdp-form-section">
                <div className="rdp-form-title">{t('远程桌面登录与显示')}</div>
                <div className="form-grid">
                  <label className="span-2">
                    {t('用户名（可选）')}
                    <input
                      className="mono"
                      value={form.username}
                      onChange={(e) => setForm({ ...form, username: e.target.value })}
                      placeholder={t('普通用户名、域\\用户 或 用户@域')}
                      maxLength={255}
                    />
                  </label>
                  <p className="form-hint span-2">
                    {t('仅用于预填 Windows 登录框；本应用不保存 RDP 密码，也不会自动登录。')}
                  </p>

                  <label>
                    {t('显示模式')}
                    <select
                      value={rdpOptions.displayMode}
                      onChange={(e) => {
                        const displayMode = e.target.value as RdpOptions['displayMode']
                        updateRdpOption({
                          displayMode,
                          multiMonitor: displayMode === 'window' ? false : rdpOptions.multiMonitor
                        })
                      }}
                    >
                      <option value="window">{t('窗口')}</option>
                      <option value="fullscreen">{t('全屏')}</option>
                    </select>
                  </label>

                  <label>
                    {t('分辨率')}
                    <select
                      value={resolutionMode}
                      disabled={!showFixedResolution}
                      onChange={(e) => {
                        const value = e.target.value
                        setResolutionMode(value)
                        if (value === 'auto') {
                          updateRdpOption({ width: null, height: null })
                          return
                        }
                        if (value === 'custom') {
                          updateRdpOption({
                            width: rdpOptions.width ?? 1280,
                            height: rdpOptions.height ?? 720
                          })
                          return
                        }
                        const preset = RDP_PRESETS.find((item) => item.label === value)
                        if (preset) updateRdpOption({ width: preset.width, height: preset.height })
                      }}
                    >
                      <option value="auto">{t('系统自适应')}</option>
                      {RDP_PRESETS.map((preset) => (
                        <option key={preset.label} value={preset.label}>
                          {preset.label}
                        </option>
                      ))}
                      <option value="custom">{t('自定义')}</option>
                    </select>
                  </label>

                  {showFixedResolution && resolutionMode === 'custom' && (
                    <>
                      <label>
                        {t('宽度（{min}-{max}）', {
                          min: RDP_MIN_WIDTH,
                          max: RDP_MAX_WIDTH
                        })}
                        <input
                          type="number"
                          required
                          min={RDP_MIN_WIDTH}
                          max={RDP_MAX_WIDTH}
                          value={rdpOptions.width ?? ''}
                          onChange={(e) =>
                            updateRdpOption({
                              width: e.target.value === '' ? null : Number(e.target.value)
                            })
                          }
                        />
                      </label>
                      <label>
                        {t('高度（{min}-{max}）', {
                          min: RDP_MIN_HEIGHT,
                          max: RDP_MAX_HEIGHT
                        })}
                        <input
                          type="number"
                          required
                          min={RDP_MIN_HEIGHT}
                          max={RDP_MAX_HEIGHT}
                          value={rdpOptions.height ?? ''}
                          onChange={(e) =>
                            updateRdpOption({
                              height: e.target.value === '' ? null : Number(e.target.value)
                            })
                          }
                        />
                      </label>
                    </>
                  )}

                  {rdpOptions.displayMode === 'fullscreen' && (
                    <label className="span-2 checkbox-row rdp-multimon-row">
                      <input
                        type="checkbox"
                        checked={rdpOptions.multiMonitor}
                        onChange={(e) =>
                          updateRdpOption({ multiMonitor: e.target.checked })
                        }
                      />
                      <span>{t('使用全部显示器（仅全屏生效）')}</span>
                    </label>
                  )}
                  {rdpOptions.displayMode === 'window' && (
                    <p className="form-hint span-2">
                      {t('窗口模式不读取多屏设置；系统自适应和全屏不写入固定分辨率。')}
                    </p>
                  )}
                </div>

                <details className="rdp-advanced">
                  <summary>{t('本地资源与性能')}</summary>
                  <div className="rdp-advanced-body">
                    {changedRdpTarget && (
                      <p className="form-hint">{t('目标已更改。请先保存新目标，再编辑会话开启共享。')}</p>
                    )}
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        disabled={changedRdpTarget}
                        checked={rdpOptions.clipboard}
                        onChange={(e) =>
                          updateRdpOption({ clipboard: e.target.checked })
                        }
                      />
                      <span>{t('允许剪贴板共享')}</span>
                    </label>
                    <p className="form-hint">
                      {t('开启后本地与远程主机可交换剪贴板内容，可能包含敏感数据。')}
                    </p>

                    <div className="rdp-drive-head">
                      <span>{t('本地驱动器共享')}</span>
                      <span className="rdp-drive-summary">
                        {t('目标主机：{host}；共享范围：{scope}', {
                          host: form.host || '-',
                          scope:
                            rdpOptions.drives.length > 0
                              ? rdpOptions.drives.join('、')
                              : t('不共享本地驱动器')
                        })}
                      </span>
                    </div>
                    <div className="rdp-drive-grid">
                      {DRIVE_LETTERS.map((letter) => {
                        const checked = rdpOptions.drives.includes(letter)
                        return (
                          <label
                            key={letter}
                            className={`rdp-drive-chip ${checked ? 'is-on' : ''}`}
                          >
                            <input
                              type="checkbox"
                              disabled={changedRdpTarget}
                              checked={checked}
                              onChange={(e) => {
                                const next = new Set(rdpOptions.drives)
                                if (e.target.checked) next.add(letter)
                                else next.delete(letter)
                                updateRdpOption({ drives: [...next].sort() })
                              }}
                            />
                            <span>{letter}:</span>
                          </label>
                        )
                      })}
                    </div>
                    <p className="form-hint">
                      {t('只映射勾选的盘符，不会退化为共享全部驱动器；启动前会再次确认目标主机与盘符。')}
                    </p>

                    <label>
                      {t('声音')}
                      <select
                        value={rdpOptions.audio}
                        onChange={(e) =>
                          updateRdpOption({ audio: e.target.value as RdpOptions['audio'] })
                        }
                      >
                        <option value="local">{t('在本地播放')}</option>
                        <option value="remote">{t('在远程主机播放')}</option>
                        <option value="off">{t('不播放')}</option>
                      </select>
                    </label>

                    <label>
                      {t('性能预设')}
                      <select
                        value={rdpOptions.performance}
                        onChange={(e) =>
                          updateRdpOption({
                            performance: e.target.value as RdpOptions['performance']
                          })
                        }
                      >
                        <option value="auto">{t('自动（连接质量检测）')}</option>
                        <option value="lowBandwidth">{t('低带宽（关闭动画与拖动重绘）')}</option>
                      </select>
                    </label>
                    <p className="form-hint">
                      {t('低带宽预设只调整连接与显示体验，不改变声音和共享选择。')}
                    </p>
                  </div>
                </details>
              </div>
            )}

            <div className="span-2 org-section">
              <div className="advanced-net-title">{t('整理与标记')}</div>
              <div className="form-grid">
                <label>
                  {t('所属分组')}
                  <select
                    value={form.groupId ?? ''}
                    onChange={(e) => setForm({ ...form, groupId: e.target.value || null })}
                  >
                    <option value="">{t('未分组')}</option>
                    {groupOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="checkbox-row org-favorite-row">
                  <input
                    type="checkbox"
                    checked={form.isFavorite === true}
                    onChange={(e) => setForm({ ...form, isFavorite: e.target.checked })}
                  />
                  <span>{t('收藏此会话')}</span>
                </label>

                <label className="span-2">
                  {t('标签')}
                  <input
                    value={tagsText}
                    onChange={(e) => setTagsText(e.target.value)}
                    placeholder={t('用逗号分隔，例如：生产, 数据库')}
                  />
                  <span className="field-hint">
                    {t('最多 12 个标签，每个不超过 32 个字符，自动去除空白与重复。')}
                  </span>
                </label>

                <div className="span-2 color-picker">
                  <span className="color-picker-label">{t('颜色标记')}</span>
                  <div className="color-swatches">
                    <button
                      type="button"
                      className={`color-clear-btn ${!form.color ? 'is-active' : ''}`}
                      onClick={() => setForm({ ...form, color: null })}
                    >
                      {t('无颜色')}
                    </button>
                    {SESSION_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        className={`color-swatch color-${color} ${
                          form.color === color ? 'is-active' : ''
                        }`}
                        title={t(COLOR_LABELS[color])}
                        aria-label={t(COLOR_LABELS[color])}
                        onClick={() => setForm({ ...form, color })}
                      />
                    ))}
                  </div>
                </div>

                <label className="span-2">
                  {t('备注')}
                  <textarea
                    rows={3}
                    maxLength={2000}
                    value={form.note ?? ''}
                    onChange={(e) => setForm({ ...form, note: e.target.value })}
                    placeholder={t('记录用途、归属等；不要保存密码、令牌等敏感信息')}
                  />
                  <span className="field-hint">
                    {t('备注仅保存在本地数据库，不会自动发送给 AI 或 MCP；请勿保存口令等敏感信息。')}
                  </span>
                </label>
              </div>
            </div>

            {form.type === 'ssh' && (
              <div className="span-2 advanced-net-section">
                <div className="advanced-net-title">{t('高级网络（跳板机 / 代理）')}</div>
                <div className="form-grid">
                  <label className="span-2">
                    {t('跳板机')}
                    <select
                      value={form.jumpSessionId ?? ''}
                      onChange={(e) => {
                        const nextJump = e.target.value || null
                        const clearIncompleteProxy =
                          Boolean(nextJump) &&
                          form.proxyType !== 'none' &&
                          !(form.proxyHost ?? '').trim()
                        setForm({
                          ...form,
                          jumpSessionId: nextJump,
                          ...(clearIncompleteProxy
                            ? {
                                proxyType: 'none' as SshProxyType,
                                proxyHost: '',
                                proxyPort: 0,
                                proxyUsername: '',
                                proxyPassword: '',
                                clearProxySecret: false
                              }
                            : {})
                        })
                      }}
                    >
                      <option value="">{t('无（直连）')}</option>
                      {jumpCandidates.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.host}:{s.port})
                        </option>
                      ))}
                    </select>
                  </label>
                  {form.jumpSessionId && (
                    <p className="form-hint span-2">
                      {t('使用跳板机时将沿用跳板链的网络/代理配置，本会话直连代理不生效。')}
                    </p>
                  )}

                  <label>
                    {t('代理类型')}
                    <select
                      value={form.proxyType ?? 'none'}
                      disabled={proxyDisabled}
                      onChange={(e) => {
                        const next = e.target.value as SshProxyType
                        const nextPort =
                          next === 'http' && !form.proxyPort
                            ? 8080
                            : next === 'socks5' && !form.proxyPort
                              ? 1080
                              : form.proxyPort ?? 0
                        setForm({
                          ...form,
                          proxyType: next,
                          proxyPort: nextPort,
                          proxyPassword: '',
                          clearProxySecret: false
                        })
                      }}
                    >
                      <option value="none">{t('无')}</option>
                      <option value="http">HTTP CONNECT</option>
                      <option value="socks5">SOCKS5</option>
                    </select>
                  </label>
                  {form.jumpSessionId && (
                    <p className="form-hint">
                      {t('已启用跳板机，将通过跳板链连接')}
                    </p>
                  )}

                  {form.proxyType && form.proxyType !== 'none' && (
                    <>
                      <label>
                        {t('代理主机')}
                        <input
                          className="mono"
                          value={form.proxyHost ?? ''}
                          disabled={proxyDisabled}
                          onChange={(e) => setForm({ ...form, proxyHost: e.target.value })}
                          placeholder="127.0.0.1"
                        />
                      </label>
                      <label>
                        {t('代理端口')}
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={form.proxyPort || ''}
                          disabled={proxyDisabled}
                          onChange={(e) =>
                            setForm({ ...form, proxyPort: Number(e.target.value) })
                          }
                        />
                      </label>
                      <label>
                        {t('代理用户名')}
                        <input
                          className="mono"
                          value={form.proxyUsername ?? ''}
                          disabled={proxyDisabled}
                          onChange={(e) => setForm({ ...form, proxyUsername: e.target.value })}
                          placeholder={t('可选')}
                        />
                      </label>
                      <label>
                        {t('代理密码')}
                        <input
                          type="password"
                          value={form.proxyPassword ?? ''}
                          disabled={proxyDisabled}
                          onChange={(e) => setForm({ ...form, proxyPassword: e.target.value })}
                          placeholder={
                            editing?.hasProxySecret
                              ? t('已保存代理密码，留空则保留原密码')
                              : t('输入代理密码')
                          }
                          autoComplete="new-password"
                        />
                      </label>
                      {editing?.hasProxySecret && (
                        <label className="span-2 checkbox-row">
                          <input
                            type="checkbox"
                            checked={form.clearProxySecret === true}
                            disabled={proxyDisabled}
                            onChange={(e) =>
                              setForm({ ...form, clearProxySecret: e.target.checked })
                            }
                          />
                          <span>{t('清除已存代理密码')}</span>
                        </label>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {error && <div className="form-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn-ghost" onClick={onClose} disabled={saving}>
              {t('取消')}
            </button>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? t('保存中…') : editing ? t('保存修改') : t('创建会话')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

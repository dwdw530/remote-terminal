import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConnectionState,
  SessionGroupInput,
  SessionGroupMoveInput,
  SessionGroupRecord,
  SessionRecord
} from '@shared/types'
import type { SessionGroupNode as SharedGroupNode } from '@shared/sessionOrg'
import {
  buildSessionTree,
  countGroupChildren,
  filterSessionTree,
  flattenTreeGroups,
  getFavoriteSessions,
  getRecentSessions,
  groupPathNames,
  type ProtocolFilter,
  type SessionFilterState
} from '@shared/sessionOrg'
import type { SplitDirection } from '../workspace/layout'
import { t, useLanguage } from '../i18n'
import { SessionContextMenu, type ContextMenuItem } from './ContextMenu'

interface SessionSidebarProps {
  sessions: SessionRecord[]
  groups: SessionGroupRecord[]
  groupsLoaded: boolean
  states: Record<string, ConnectionState>
  activeSessionId: string | null
  onOpenSession: (session: SessionRecord) => void
  onEditSession: (session: SessionRecord) => void
  onCopySessionConfig: (session: SessionRecord) => void
  onCopyHostAddress: (session: SessionRecord) => void
  onDeleteSession: (session: SessionRecord) => void
  onToggleFavorite: (session: SessionRecord) => void
  onDisconnectSession: (session: SessionRecord) => void
  onOpenSplit: (session: SessionRecord, direction: SplitDirection) => void
  onCrossHostAction: (
    session: SessionRecord,
    action: 'sftp' | 'monitor' | 'port-forward'
  ) => void
  onMoveSession: (
    id: string,
    targetGroupId: string | null,
    beforeId: string | null
  ) => Promise<boolean>
  onSaveGroup: (input: SessionGroupInput) => Promise<SessionGroupRecord | null>
  onDeleteGroup: (id: string) => Promise<boolean>
  onMoveGroup: (input: SessionGroupMoveInput) => Promise<boolean>
  onNewSession: (groupId: string | null) => void
  onOpenTransfer: () => void
  onManageBookmarks?: (session: SessionRecord) => void
  onNotice: (text: string, tone?: 'info' | 'error') => void
}

const TREE_UI_STORAGE_KEY = "rt_tree_ui_v1"

interface PersistedTreeUi {
  collapsedGroups: string[]
  favoritesOpen: boolean
  recentOpen: boolean
}

function loadTreeUi(): PersistedTreeUi {
  try {
    const raw = localStorage.getItem(TREE_UI_STORAGE_KEY)
    if (!raw) {
      return { collapsedGroups: [], favoritesOpen: true, recentOpen: true }
    }
    const parsed = JSON.parse(raw) as Partial<PersistedTreeUi>
    return {
      collapsedGroups: Array.isArray(parsed.collapsedGroups)
        ? parsed.collapsedGroups.filter((id): id is string => typeof id === 'string')
        : [],
      favoritesOpen: parsed.favoritesOpen !== false,
      recentOpen: parsed.recentOpen !== false
    }
  } catch {
    return { collapsedGroups: [], favoritesOpen: true, recentOpen: true }
  }
}

type MenuState =
  | { kind: 'session'; x: number; y: number; session: SessionRecord }
  | { kind: 'group'; x: number; y: number; group: SessionGroupRecord }
  | null

interface DropTarget {
  type: 'session-before' | 'session-after' | 'group'
  sessionId?: string
  groupId: string | null
}

interface GroupPromptState {
  mode: 'create' | 'createSub' | 'rename'
  parentId: string | null
  groupId?: string
  name: string
  error?: string
}

export function SessionSidebar({
  sessions,
  groups,
  groupsLoaded,
  states,
  activeSessionId,
  onOpenSession,
  onEditSession,
  onCopySessionConfig,
  onCopyHostAddress,
  onDeleteSession,
  onToggleFavorite,
  onDisconnectSession,
  onOpenSplit,
  onCrossHostAction,
  onMoveSession,
  onSaveGroup,
  onDeleteGroup,
  onMoveGroup,
  onNewSession,
  onOpenTransfer,
  onManageBookmarks,
  onNotice
}: SessionSidebarProps): React.JSX.Element {
  useLanguage()
  const persistedRef = useRef<PersistedTreeUi | null>(null)
  if (persistedRef.current === null) persistedRef.current = loadTreeUi()

  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState<ProtocolFilter>('all')
  const [connectedOnly, setConnectedOnly] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(persistedRef.current?.collapsedGroups ?? [])
  )
  const [favoritesOpen, setFavoritesOpen] = useState(
    () => persistedRef.current?.favoritesOpen ?? true
  )
  const [recentOpen, setRecentOpen] = useState(() => persistedRef.current?.recentOpen ?? true)
  const [menu, setMenu] = useState<MenuState>(null)
  const [dragSessionId, setDragSessionId] = useState<string | null>(null)
  const dragRef = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const [groupPrompt, setGroupPrompt] = useState<GroupPromptState | null>(null)
  const [deleteGroupState, setDeleteGroupState] = useState<SessionGroupRecord | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)

  const groupIds = useMemo(() => new Set(groups.map((group) => group.id)), [groups])

  // Persist local-only collapse state; prune ids of deleted groups after groups load.
  useEffect(() => {
    if (!groupsLoaded) return
    setCollapsedGroups((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (groupIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [groupIds, groupsLoaded])

  useEffect(() => {
    try {
      localStorage.setItem(
        TREE_UI_STORAGE_KEY,
        JSON.stringify({
          collapsedGroups: [...collapsedGroups],
          favoritesOpen,
          recentOpen
        } satisfies PersistedTreeUi)
      )
    } catch {
      // Persisting expanded state is best-effort; never block session operations.
    }
  }, [collapsedGroups, favoritesOpen, recentOpen])

  const tree = useMemo(() => buildSessionTree(groups, sessions), [groups, sessions])
  const filterState: SessionFilterState = useMemo(
    () => ({
      query,
      protocol,
      connectedOnly,
      connectionStates: states
    }),
    [query, protocol, connectedOnly, states]
  )
  const filterActive =
    query.trim().length > 0 || protocol !== 'all' || connectedOnly
  const filtered = useMemo(
    () => filterSessionTree(tree, groups, filterState),
    [tree, groups, filterState]
  )
  const visibleTree = filterActive ? filtered.tree : tree
  const matchedSessions = filterActive
    ? filtered.matched
    : sessions
  const favoriteSessions = useMemo(
    () => getFavoriteSessions(matchedSessions),
    [matchedSessions]
  )
  const recentSessions = useMemo(
    () => getRecentSessions(matchedSessions, 10),
    [matchedSessions]
  )

  const siblingsByGroup = useMemo(() => {
    const map = new Map<string | null, SessionRecord[]>()
    const collect = (node: SharedGroupNode): void => {
      map.set(node.group.id, node.sessions)
      for (const child of node.children) collect(child)
    }
    for (const root of tree.roots) collect(root)
    map.set(null, tree.ungrouped)
    return map
  }, [tree])

  const groupSiblingsByParent = useMemo(() => {
    const map = new Map<string | null, SessionGroupRecord[]>()
    for (const group of groups) {
      const key = group.parentId ?? null
      const list = map.get(key) ?? []
      list.push(group)
      map.set(key, list)
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }
    return map
  }, [groups])

  const groupMoveOptions = useMemo(() => {
    const ordered = flattenTreeGroups(buildSessionTree(groups, []))
    return ordered.map((group) => ({
      id: group.id,
      parentId: group.parentId ?? null,
      label: groupPathNames(groups, group.id).join(' / ')
    }))
  }, [groups])

  const clearFilters = (): void => {
    setQuery('')
    setProtocol('all')
    setConnectedOnly(false)
  }

  function isGroupExpanded(groupId: string): boolean {
    if (filterActive) return true
    return !collapsedGroups.has(groupId)
  }

  function toggleGroup(groupId: string): void {
    if (filterActive) return
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  function openSessionMenuAt(
    event: React.MouseEvent,
    session: SessionRecord,
    focusTarget?: HTMLElement | null
  ): void {
    event.preventDefault()
    event.stopPropagation()
    if (focusTarget) {
      try {
        focusTarget.focus()
      } catch {
        // Focus is best-effort for focus restoration.
      }
    }
    setMenu({ kind: 'session', x: event.clientX, y: event.clientY, session })
  }

  function openGroupMenuAt(event: React.MouseEvent, group: SessionGroupRecord): void {
    event.preventDefault()
    event.stopPropagation()
    setMenu({ kind: 'group', x: event.clientX, y: event.clientY, group })
  }

  function sessionExists(id: string): boolean {
    return sessions.some((session) => session.id === id)
  }

  async function moveSessionTo(
    session: SessionRecord,
    targetGroupId: string | null,
    beforeId: string | null
  ): Promise<void> {
    if (!sessionExists(session.id)) {
      onNotice(t('会话不存在或已被删除'), 'error')
      return
    }
    await onMoveSession(session.id, targetGroupId, beforeId)
  }

  function buildSessionMenuItems(session: SessionRecord): ContextMenuItem[] {
    const items: ContextMenuItem[] = []
    const isRdp = session.type === 'rdp'
    if (!isRdp) {
      const state = states[session.id] ?? 'disconnected'
      items.push({
        key: 'open',
        label: state === 'connected' ? t('打开新标签') : t('连接'),
        onSelect: () => onOpenSession(session)
      })
      items.push({
        key: 'split-h',
        label: t('在右侧分屏打开'),
        onSelect: () => onOpenSplit(session, 'horizontal')
      })
      items.push({
        key: 'split-v',
        label: t('在下方分屏打开'),
        onSelect: () => onOpenSplit(session, 'vertical')
      })
      items.push({
        key: 'sftp',
        label: t('打开 SFTP'),
        onSelect: () => onCrossHostAction(session, 'sftp')
      })
      items.push({
        key: 'monitor',
        label: t('查看监控'),
        onSelect: () => onCrossHostAction(session, 'monitor')
      })
      if (onManageBookmarks) {
        items.push({
          key: 'bookmarks',
          label: t('管理目录书签'),
          onSelect: () => onManageBookmarks(session)
        })
      }
      items.push({
        key: 'port-forward',
        label: t('管理端口转发'),
        onSelect: () => onCrossHostAction(session, 'port-forward')
      })
      if (state !== 'disconnected') {
        items.push({
          key: 'disconnect',
          label: t('断开'),
          onSelect: () => onDisconnectSession(session)
        })
      }
    } else {
      items.push({
        key: 'launch-rdp',
        label: t('启动系统远程桌面'),
        onSelect: () => onOpenSession(session)
      })
      items.push({
        key: 'edit-rdp',
        label: t('编辑显示配置'),
        onSelect: () => onEditSession(session)
      })
    }

    items.push({
      key: 'favorite',
      label: session.isFavorite ? t('取消收藏') : t('收藏'),
      separatorBefore: true,
      onSelect: () => onToggleFavorite(session)
    })
    items.push({
      key: 'copy-address',
      label: t('复制主机地址'),
      onSelect: () => onCopyHostAddress(session)
    })
    items.push({
      key: 'copy-config',
      label: t('复制会话配置'),
      onSelect: () => onCopySessionConfig(session)
    })

    const siblings = siblingsByGroup.get(session.groupId ?? null) ?? []
    const index = siblings.findIndex((item) => item.id === session.id)
    const targetGroupOptions: ContextMenuItem[] = [
      {
        key: 'move-none',
        label: t('未分组'),
        disabled: (session.groupId ?? null) === null,
        onSelect: () => void moveSessionTo(session, null, null)
      },
      ...groupMoveOptions.map((group) => ({
        key: `move-${group.id}`,
        label: group.label,
        disabled: group.id === (session.groupId ?? null),
        onSelect: () => void moveSessionTo(session, group.id, null)
      }))
    ]
    items.push({
      key: 'move-group',
      label: t('移至分组'),
      children: targetGroupOptions
    })
    items.push({
      key: 'move-up',
      label: t('上移'),
      disabled: filterActive || index <= 0,
      onSelect: () => {
        const prev = siblings[index - 1]
        if (prev) void moveSessionTo(session, session.groupId ?? null, prev.id)
      }
    })
    items.push({
      key: 'move-down',
      label: t('下移'),
      disabled: filterActive || index === -1 || index >= siblings.length - 1,
      onSelect: () => {
        const after = siblings[index + 2]
        void moveSessionTo(session, session.groupId ?? null, after ? after.id : null)
      }
    })
    items.push({
      key: 'edit',
      label: t('编辑'),
      separatorBefore: true,
      onSelect: () => onEditSession(session)
    })
    items.push({
      key: 'delete',
      label: t('删除'),
      danger: true,
      separatorBefore: true,
      onSelect: () => onDeleteSession(session)
    })
    return items
  }

  function isDescendantGroup(candidateId: string, ancestorId: string): boolean {
    let current: SessionGroupRecord | undefined = groups.find((g) => g.id === candidateId)
    const seen = new Set<string>()
    while (current && !seen.has(current.id)) {
      if (current.parentId === ancestorId) return true
      if (current.id === ancestorId) return true
      seen.add(current.id)
      current = current.parentId ? groups.find((g) => g.id === current?.parentId) : undefined
    }
    return false
  }


  function buildGroupMenuItems(group: SessionGroupRecord): ContextMenuItem[] {
    const siblings = groupSiblingsByParent.get(group.parentId ?? null) ?? []
    const index = siblings.findIndex((item) => item.id === group.id)
    const moveTargets: ContextMenuItem[] = [
      {
        key: 'group-root',
        label: t('顶层分组'),
        disabled: (group.parentId ?? null) === null,
        onSelect: () => void onMoveGroup({ id: group.id, targetParentId: null, beforeId: null })
      },
      ...groupMoveOptions
        .filter(
          (candidate) =>
            candidate.id !== group.id && !isDescendantGroup(candidate.id, group.id)
        )
        .map((candidate) => ({
          key: `group-move-${candidate.id}`,
          label: candidate.label,
          disabled: candidate.id === (group.parentId ?? null),
          onSelect: () =>
            void onMoveGroup({
              id: group.id,
              targetParentId: candidate.id,
              beforeId: null
            })
        }))
    ]
    return [
      {
        key: 'group-new-session',
        label: t('在组内新建会话'),
        onSelect: () => onNewSession(group.id)
      },
      {
        key: 'group-new-sub',
        label: t('新建子分组'),
        onSelect: () =>
          setGroupPrompt({ mode: 'createSub', parentId: group.id, name: '' })
      },
      {
        key: 'group-rename',
        label: t('重命名分组'),
        onSelect: () =>
          setGroupPrompt({
            mode: 'rename',
            parentId: group.parentId ?? null,
            groupId: group.id,
            name: group.name
          })
      },
      { key: 'group-move', label: t('移至分组'), children: moveTargets },
      {
        key: 'group-up',
        label: t('上移'),
        disabled: filterActive || index <= 0,
        onSelect: () => {
          const prev = siblings[index - 1]
          if (prev) {
            void onMoveGroup({
              id: group.id,
              targetParentId: group.parentId ?? null,
              beforeId: prev.id
            })
          }
        }
      },
      {
        key: 'group-down',
        label: t('下移'),
        disabled: filterActive || index === -1 || index >= siblings.length - 1,
        onSelect: () => {
          const after = siblings[index + 2]
          void onMoveGroup({
            id: group.id,
            targetParentId: group.parentId ?? null,
            beforeId: after ? after.id : null
          })
        }
      },
      {
        key: 'group-delete',
        label: t('删除分组'),
        danger: true,
        separatorBefore: true,
        onSelect: () => setDeleteGroupState(group)
      }
    ]
  }

  function onSessionDragStart(event: React.DragEvent, session: SessionRecord): void {
    if (filterActive) {
      event.preventDefault()
      return
    }
    dragRef.current = session.id
    setDragSessionId(session.id)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-rt-session', session.id)
    event.dataTransfer.setData('text/plain', session.id)
  }

  function onSessionDragEnd(): void {
    dragRef.current = null
    setDragSessionId(null)
    setDropTarget(null)
  }

  function onSessionDragOver(
    event: React.DragEvent,
    session: SessionRecord,
    groupId: string | null
  ): void {
    if (!dragRef.current || filterActive) return
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const before = event.clientY < rect.top + rect.height / 2
    event.dataTransfer.dropEffect = 'move'
    setDropTarget({
      type: before ? 'session-before' : 'session-after',
      sessionId: session.id,
      groupId
    })
  }

  function onSessionDrop(event: React.DragEvent, target: SessionRecord): void {
    if (!dragRef.current || filterActive) return
    event.preventDefault()
    event.stopPropagation()
    const draggedId = dragRef.current
    const groupId = target.groupId ?? null
    if (draggedId === target.id) {
      onSessionDragEnd()
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const before = event.clientY < rect.top + rect.height / 2
    const siblings = siblingsByGroup.get(groupId) ?? []
    const targetIndex = siblings.findIndex((item) => item.id === target.id)
    const beforeId = before ? target.id : siblings[targetIndex + 1]?.id ?? null
    onSessionDragEnd()
    if (targetIndex < 0 || beforeId === draggedId) return
    void onMoveSession(draggedId, groupId, beforeId)
  }

  function onGroupDragOver(
    event: React.DragEvent,
    groupId: string | null
  ): void {
    if (!dragRef.current || filterActive) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget({ type: 'group', groupId })
  }

  function onGroupDrop(event: React.DragEvent, groupId: string | null): void {
    if (!dragRef.current || filterActive) return
    event.preventDefault()
    event.stopPropagation()
    const draggedId = dragRef.current
    onSessionDragEnd()
    void onMoveSession(draggedId, groupId, null)
  }

  async function submitGroupPrompt(): Promise<void> {
    if (!groupPrompt || dialogBusy) return
    const name = groupPrompt.name.trim()
    if (!name) {
      setGroupPrompt({ ...groupPrompt, error: t('分组名称不能为空') })
      return
    }
    setDialogBusy(true)
    let saved: SessionGroupRecord | null = null
    if (groupPrompt.mode === 'rename' && groupPrompt.groupId) {
      saved = await onSaveGroup({ id: groupPrompt.groupId, name })
    } else {
      saved = await onSaveGroup({ parentId: groupPrompt.parentId, name })
    }
    setDialogBusy(false)
    if (saved) setGroupPrompt(null)
  }

  async function confirmDeleteGroup(): Promise<void> {
    if (!deleteGroupState || dialogBusy) return
    setDialogBusy(true)
    const ok = await onDeleteGroup(deleteGroupState.id)
    setDialogBusy(false)
    if (ok) setDeleteGroupState(null)
  }

  function renderSessionRow(session: SessionRecord, allowDrag = true): React.JSX.Element {
    const state = states[session.id] ?? 'disconnected'
    const isRdp = session.type === 'rdp'
    const isSelected = activeSessionId === session.id
    const dropClass =
      allowDrag &&
      dropTarget &&
      dropTarget.type.startsWith('session') &&
      dropTarget.sessionId === session.id
        ? dropTarget.type === 'session-before'
          ? 'drop-before'
          : 'drop-after'
        : ''
    const draggable = allowDrag && !filterActive
    return (
      <div
        key={session.id}
        className={`session-row ${isSelected ? 'is-selected' : ''} ${
          session.color ? `color-${session.color}` : ''
        } ${dropClass} ${dragSessionId === session.id ? 'is-dragging' : ''}`}
        tabIndex={0}
        draggable={draggable}
        onDoubleClick={() => onOpenSession(session)}
        onContextMenu={(e) => openSessionMenuAt(e, session, e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault()
            const rect = e.currentTarget.getBoundingClientRect()
            setMenu({
              kind: 'session',
              x: rect.left + 16,
              y: rect.bottom,
              session
            })
          }
        }}
        onDragStart={allowDrag ? (e) => onSessionDragStart(e, session) : undefined}
        onDragEnd={allowDrag ? onSessionDragEnd : undefined}
        onDragOver={
          allowDrag
            ? (e) => onSessionDragOver(e, session, session.groupId ?? null)
            : undefined
        }
        onDrop={allowDrag ? (e) => onSessionDrop(e, session) : undefined}
      >
        <div className="session-row-main">
          <span className="tree-caret-spacer" aria-hidden="true" />
          {isRdp ? (
            <span className="rdp-external-tag">{t('外部打开')}</span>
          ) : (
            <span
              className={`status-dot status-${state}`}
              title={t(stateLabel(state))}
            />
          )}
          {session.isFavorite && (
            <span className="favorite-mark" title={t('已收藏')}>
              ★
            </span>
          )}
          <span className="session-name" title={session.name}>
            {session.name}
          </span>
          <span className={`proto-pill proto-${session.type}`}>
            {session.type.toUpperCase()}
          </span>
          <button
            type="button"
            className="row-more-btn"
            title={t('更多操作')}
            aria-label={t('更多操作：{name}', { name: session.name })}
            onClick={(e) => {
              e.stopPropagation()
              const rect = e.currentTarget.getBoundingClientRect()
              setMenu({
                kind: 'session',
                x: rect.left,
                y: rect.bottom + 2,
                session
              })
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            onDragStart={(e) => e.preventDefault()}
          >
            ⋯
          </button>
        </div>
        <div className="session-row-sub">
          <span className="session-endpoint mono">
            {session.type === 'ssh' ? `${session.username || '-'}@` : ''}
            {session.host}:{session.port}
          </span>
          {session.type === 'ssh' && session.jumpSessionId && (
            <span className="net-tag jump-tag" title={t('跳板机')}>
              {t('跳板')}
            </span>
          )}
          {session.type === 'ssh' && session.proxyType !== 'none' && (
            <span className="net-tag proxy-tag">
              {session.proxyType === 'socks5' ? 'SOCKS5' : 'HTTP'}
            </span>
          )}
          {session.tags.slice(0, 3).map((tag) => (
            <span key={tag} className="session-tag" title={tag}>
              {tag}
            </span>
          ))}
          {session.tags.length > 3 && (
            <span className="session-tag">+{session.tags.length - 3}</span>
          )}
        </div>
      </div>
    )
  }

  function renderGroupNode(node: SharedGroupNode): React.JSX.Element {
    const expanded = isGroupExpanded(node.group.id)
    const groupDropClass =
      dropTarget?.type === 'group' && dropTarget.groupId === node.group.id ? 'drop-into' : ''
    return (
      <div key={node.group.id} className="tree-group">
        <div
          className={`tree-group-row ${groupDropClass}`}
          style={{ paddingLeft: 8 + (node.depth - 1) * 14 }}
          onContextMenu={(e) => openGroupMenuAt(e, node.group)}
          onDragOver={(e) => onGroupDragOver(e, node.group.id)}
          onDrop={(e) => onGroupDrop(e, node.group.id)}
        >
          <button
            type="button"
            className="tree-caret"
            aria-expanded={expanded}
            aria-label={expanded ? t('折叠分组') : t('展开分组')}
            onClick={() => toggleGroup(node.group.id)}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <span className="tree-group-name" title={node.group.name}>
            {node.group.name}
          </span>
          <span className="tree-group-count mono">
            {node.sessions.length + node.children.length}
          </span>
          <button
            type="button"
            className="row-more-btn"
            title={t('分组操作')}
            aria-label={t('分组操作：{name}', { name: node.group.name })}
            onClick={(e) => {
              e.stopPropagation()
              const rect = e.currentTarget.getBoundingClientRect()
              setMenu({
                kind: 'group',
                x: rect.left,
                y: rect.bottom + 2,
                group: node.group
              })
            }}
          >
            ⋯
          </button>
        </div>
        {expanded && (
          <div className="tree-group-children">
            {node.children.map((child) => renderGroupNode(child))}
            {node.sessions.map((session) => renderSessionRow(session))}
            {node.children.length === 0 && node.sessions.length === 0 && (
              <div
                className={`tree-empty-group ${groupDropClass}`}
                style={{ paddingLeft: 30 + (node.depth - 1) * 14 }}
                onDragOver={(e) => onGroupDragOver(e, node.group.id)}
                onDrop={(e) => onGroupDrop(e, node.group.id)}
              >
                {t('空分组')}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const emptyFiltered = sessions.length > 0 && matchedSessions.length === 0
  const ungroupedDropClass =
    dropTarget?.type === 'group' && dropTarget.groupId === null ? 'drop-into' : ''

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="brand-mark">RT</div>
        <div className="brand-text">
          <div className="brand-title">Remote Terminal</div>
          <div className="brand-sub">SSH · SFTP · RDP · Agent</div>
        </div>
        <button
          type="button"
          className="btn-primary btn-xs"
          onClick={() => onNewSession(null)}
        >
          {t('+ 新建')}
        </button>
      </div>

      <div className="sidebar-tools">
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={() => setGroupPrompt({ mode: 'create', parentId: null, name: '' })}
        >
          + {t('新建分组')}
        </button>
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={onOpenTransfer}
          title={t('会话导入 / 导出')}
        >
          {t('导入 / 导出')}
        </button>
      </div>

      <div className="sidebar-search">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('搜索名称、地址、分组、备注或标签…')}
          aria-label={t('搜索会话')}
        />
        {query && (
          <button
            type="button"
            className="search-clear-btn"
            title={t('清空搜索')}
            onClick={() => setQuery('')}
          >
            ×
          </button>
        )}
      </div>

      <div className="sidebar-filters">
        <div className="filter-chips" role="group" aria-label={t('协议筛选')}>
          {(['all', 'ssh', 'rdp'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={`toggle-chip ${protocol === value ? 'on' : ''}`}
              aria-pressed={protocol === value}
              onClick={() => setProtocol(value)}
            >
              {value === 'all' ? t('全部') : value.toUpperCase()}
            </button>
          ))}
        </div>
        <label className="filter-connected-checkbox">
          <input
            type="checkbox"
            checked={connectedOnly}
            onChange={(e) => setConnectedOnly(e.target.checked)}
          />
          <span>{t('仅已连接')}</span>
        </label>
      </div>

      <div className="session-list session-tree-scroll">
        {sessions.length === 0 && (
          <div className="sidebar-empty">
            {t('尚未配置任何主机。点击右上角“+ 新建”添加 SSH 或 RDP 会话。')}
          </div>
        )}
        {emptyFiltered ? (
          <div className="sidebar-empty">
            <div>{t('没有匹配的会话。')}</div>
            <button type="button" className="btn-ghost btn-xs" onClick={clearFilters}>
              {t('清除筛选')}
            </button>
          </div>
        ) : (
          <>
            {favoriteSessions.length > 0 && (
              <section className="tree-section">
                <button
                  type="button"
                  className="tree-section-head"
                  aria-expanded={favoritesOpen}
                  onClick={() => setFavoritesOpen((v) => !v)}
                >
                  <span>{favoritesOpen ? '▾' : '▸'}</span>
                  <span>{t('我的收藏')}</span>
                  <span className="tree-group-count mono">{favoriteSessions.length}</span>
                </button>
                {favoritesOpen && (
                  <div className="tree-section-body">
                    {favoriteSessions.map((session) => renderSessionRow(session, false))}
                  </div>
                )}
              </section>
            )}

            {recentSessions.length > 0 && (
              <section className="tree-section">
                <button
                  type="button"
                  className="tree-section-head"
                  aria-expanded={recentOpen}
                  onClick={() => setRecentOpen((v) => !v)}
                >
                  <span>{recentOpen ? '▾' : '▸'}</span>
                  <span>{t('最近使用')}</span>
                  <span className="tree-group-count mono">{recentSessions.length}</span>
                </button>
                {recentOpen && (
                  <div className="tree-section-body">
                    {recentSessions.map((session) => renderSessionRow(session, false))}
                  </div>
                )}
              </section>
            )}

            {visibleTree.roots.length > 0 && (
              <section className="tree-section">
                <div className="tree-section-head static">
                  <span>{t('用户分组')}</span>
                </div>
                <div className="tree-section-body">
                  {visibleTree.roots.map((root) => renderGroupNode(root))}
                </div>
              </section>
            )}

            {(visibleTree.ungrouped.length > 0 || (!filterActive && groups.length > 0 && sessions.length > 0)) && (
              <section className="tree-section">
                <div
                  className={`tree-section-head static ungrouped-head ${ungroupedDropClass}`}
                  onDragOver={(e) => onGroupDragOver(e, null)}
                  onDrop={(e) => onGroupDrop(e, null)}
                >
                  <span>{t('未分组')}</span>
                  <span className="tree-group-count mono">
                    {visibleTree.ungrouped.length}
                  </span>
                </div>
                <div className="tree-section-body">
                  {visibleTree.ungrouped.length === 0 ? (
                    <div
                      className={`tree-empty-group ${ungroupedDropClass}`}
                      onDragOver={(e) => onGroupDragOver(e, null)}
                      onDrop={(e) => onGroupDrop(e, null)}
                    >
                      {t('可拖拽会话到此')}
                    </div>
                  ) : (
                    visibleTree.ungrouped.map((session) => renderSessionRow(session))
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {menu && (
        <SessionContextMenu
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === 'session'
              ? buildSessionMenuItems(menu.session)
              : buildGroupMenuItems(menu.group)
          }
          onClose={() => setMenu(null)}
        />
      )}

      {groupPrompt && (
        <div className="modal-backdrop" onMouseDown={() => setGroupPrompt(null)}>
          <div
            className="modal group-dialog"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>
                {groupPrompt.mode === 'create'
                  ? t('新建分组')
                  : groupPrompt.mode === 'createSub'
                    ? t('新建子分组')
                    : t('重命名分组')}
              </h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setGroupPrompt(null)}
              >
                ×
              </button>
            </div>
            <form
              className="modal-form"
              onSubmit={(e) => {
                e.preventDefault()
                void submitGroupPrompt()
              }}
            >
              <div className="form-grid">
                <label className="span-2">
                  {t('分组名称')}
                  <input
                    value={groupPrompt.name}
                    onChange={(e) =>
                      setGroupPrompt({ ...groupPrompt, name: e.target.value, error: undefined })
                    }
                    maxLength={64}
                    autoFocus
                  />
                  <span className="field-hint">
                    {t('同级分组不能重名，最多 8 层，名称长度 1-64 个字符。')}
                  </span>
                </label>
              </div>
              {groupPrompt.error && <div className="form-error">{groupPrompt.error}</div>}
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setGroupPrompt(null)}
                  disabled={dialogBusy}
                >
                  {t('取消')}
                </button>
                <button type="submit" className="btn-primary" disabled={dialogBusy}>
                  {dialogBusy ? t('保存中…') : t('保存')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deleteGroupState && (
        <div className="modal-backdrop" onMouseDown={() => setDeleteGroupState(null)}>
          <div
            className="modal group-dialog"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>{t('删除分组“{name}”？', { name: deleteGroupState.name })}</h2>
            </div>
            {(() => {
              const usage = countGroupChildren(groups, sessions, deleteGroupState.id)
              return (
                <div className="modal-form">
                  <p className="form-hint">
                    {t(
                      '该分组包含 {sessions} 个直接会话和 {groups} 个直接子分组。删除后，这些会话将按原顺序移至未分组，直接子分组上移一级；不会删除或断开任何会话。',
                      { sessions: usage.directSessions, groups: usage.directGroups }
                    )}
                  </p>
                  <div className="modal-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setDeleteGroupState(null)}
                      disabled={dialogBusy}
                    >
                      {t('取消')}
                    </button>
                    <button
                      type="button"
                      className="btn-primary btn-danger"
                      onClick={() => void confirmDeleteGroup()}
                      disabled={dialogBusy}
                    >
                      {dialogBusy ? t('删除中…') : t('删除分组')}
                    </button>
                  </div>
                </div>
              )
            })()}
          </div>
        </div>
      )}
    </aside>
  )
}

function stateLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'awaiting-hostkey':
      return '待确认指纹'
    default:
      return '未连接'
  }
}

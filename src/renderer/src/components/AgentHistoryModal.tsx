import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  AiConversationSearchResult,
  AiConversationSummary,
  AiHistoryMessage
} from '@shared/types'
import { MarkdownView } from './MarkdownView'
import { t, useLanguage } from '../i18n'
import {
  conversationDisplayTitle,
  formatClockTime,
  formatFullDateTime,
  formatListTime,
  groupConversationsByDay,
  matchMessageIds,
  roleLabel,
  splitHighlightSegments
} from '../workspace/agentHistory'

const PAGE_SIZE = 30
const SEARCH_DEBOUNCE_MS = 250

interface AgentHistoryModalProps {
  sessionId: string
  hostName: string
  activeConversationId: string
  activeConversation?: AiConversationSummary | null
  saveHistoryEnabled: boolean
  locked: boolean
  lockReason?: 'busy' | 'approval' | 'question' | null
  attention?: { kind: 'approval' | 'question'; text: string } | null
  onClose: (focusInput?: boolean) => void
  onContinue: (conversation: AiConversationSummary) => void
  onReturnToTask: () => void
}

function emptyEntry(summary: AiConversationSummary): AiConversationSearchResult {
  return {
    ...summary,
    snippet: summary.snippet ?? '',
    fallbackTitle: summary.fallbackTitle ?? '',
    titleMatched: false,
    matchMessageIds: [],
    matchCount: 0
  }
}

function sortEntries(list: AiConversationSearchResult[]): AiConversationSearchResult[] {
  return list.slice().sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  })
}

function mergeEntries(
  base: AiConversationSearchResult[],
  incoming: AiConversationSearchResult[],
  active?: AiConversationSummary | null
): AiConversationSearchResult[] {
  const map = new Map<string, AiConversationSearchResult>()
  for (const item of base) map.set(item.id, item)
  for (const item of incoming) map.set(item.id, item)
  if (active && !map.has(active.id)) map.set(active.id, emptyEntry(active))
  return sortEntries([...map.values()])
}

function Highlighted({ text, query }: { text: string; query: string }): React.JSX.Element {
  const segments = splitHighlightSegments(text, query)
  return (
    <>
      {segments.map((segment, idx) =>
        segment.hit ? (
          <mark key={`hl-${idx}`} className="history-hit">
            {segment.text}
          </mark>
        ) : (
          <span key={`tx-${idx}`}>{segment.text}</span>
        )
      )}
    </>
  )
}

export function AgentHistoryModal({
  sessionId,
  hostName,
  activeConversationId,
  activeConversation,
  saveHistoryEnabled,
  locked,
  lockReason,
  attention,
  onClose,
  onContinue,
  onReturnToTask
}: AgentHistoryModalProps): React.JSX.Element {
  useLanguage()
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [appliedQuery, setAppliedQuery] = useState('')
  const [entries, setEntries] = useState<AiConversationSearchResult[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [listLoadingMore, setListLoadingMore] = useState(false)
  const [listError, setListError] = useState('')
  const [listMoreError, setListMoreError] = useState('')
  const [selectedId, setSelectedId] = useState('')

  const [previewMessages, setPreviewMessages] = useState<AiHistoryMessage[]>([])
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewLoadingMore, setPreviewLoadingMore] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [hasMoreBefore, setHasMoreBefore] = useState(false)
  const [hasMoreAfter, setHasMoreAfter] = useState(false)
  const [matchIds, setMatchIds] = useState<number[]>([])
  const [hitIndex, setHitIndex] = useState(0)
  const [copiedId, setCopiedId] = useState<number | null>(null)

  const [narrow, setNarrow] = useState(false)
  const [readingDetail, setReadingDetail] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  const modalRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const titleRef = useRef<HTMLHeadingElement | null>(null)
  const backRef = useRef<HTMLButtonElement | null>(null)

  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const queryRef = useRef(query)
  queryRef.current = query
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const activeConversationRef = useRef(activeConversation)
  activeConversationRef.current = activeConversation
  const activeConversationIdRef = useRef(activeConversationId)
  activeConversationIdRef.current = activeConversationId
  const listSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const pendingPrependRef = useRef<{ height: number; top: number } | null>(null)
  const pendingScrollMsgIdRef = useRef<number | null>(null)
  const pendingScrollBottomRef = useRef(false)
  const copiedTimerRef = useRef<number | null>(null)

  const fetchFirstPage = useCallback(
    async (sid: string, q: string, seq: number): Promise<void> => {
      setAppliedQuery(q)
      setListLoading(true)
      setListLoadingMore(false)
      setListError('')
      setListMoreError('')
      let incoming: AiConversationSearchResult[] = []
      let next: string | null = null
      let count = 0
      if (q) {
        const res = await window.remoteApi.ai.searchConversations({
          sessionId: sid,
          query: q,
          cursor: null,
          limit: PAGE_SIZE
        })
        if (seq !== listSeqRef.current || sessionRef.current !== sid) return
        if (!res.ok) {
          setListLoading(false)
          setEntries([])
          setNextCursor(null)
          setTotal(0)
          setListError(res.error)
          return
        }
        incoming = res.data.results
        next = res.data.nextCursor
        count = res.data.total
      } else {
        const res = await window.remoteApi.ai.listConversationsPage({
          sessionId: sid,
          cursor: null,
          limit: PAGE_SIZE
        })
        if (seq !== listSeqRef.current || sessionRef.current !== sid) return
        if (!res.ok) {
          setListLoading(false)
          setEntries([])
          setNextCursor(null)
          setTotal(0)
          setListError(res.error)
          return
        }
        incoming = res.data.conversations.map(emptyEntry)
        next = res.data.nextCursor
        count = res.data.total
      }
      const active = activeConversationRef.current
      const activeId = activeConversationIdRef.current
      const merged = q ? sortEntries(incoming) : mergeEntries([], incoming, active)
      setEntries(merged)
      entriesRef.current = merged
      setNextCursor(next)
      setTotal(count)
      setListLoading(false)
      setReadingDetail(false)
      let nextSelected = ''
      if (q) {
        nextSelected = merged[0]?.id ?? ''
      } else if (activeId && merged.some((e) => e.id === activeId)) {
        nextSelected = activeId
      } else {
        nextSelected = merged[0]?.id ?? ''
      }
      setSelectedId(nextSelected)
      selectedIdRef.current = nextSelected
    },
    []
  )

  // Search / list loading, debounced and gated on IME composition.
  useEffect(() => {
    if (composing) return
    const sid = sessionId
    const q = query.trim()
    const seq = ++listSeqRef.current
    previewSeqRef.current += 1
    setEntries([])
    entriesRef.current = []
    setNextCursor(null)
    setTotal(0)
    setSelectedId('')
    selectedIdRef.current = ''
    setPreviewMessages([])
    setPreviewError('')
    setPreviewLoading(false)
    setPreviewLoadingMore(false)
    setMatchIds([])
    setHitIndex(0)
    setReadingDetail(false)
    setListError('')
    setListMoreError('')
    setListLoading(true)
    const timer = window.setTimeout(() => {
      void fetchFirstPage(sid, q, seq)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [sessionId, query, composing, fetchFirstPage, reloadTick])

  // Focus search on open and observe modal width for narrow layout switching.
  useEffect(() => {
    const id = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [])

  useEffect(() => {
    const el = modalRef.current
    if (!el) return
    const measure = (): void => {
      const fontRaw = getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size')
      const fontPx = parseFloat(fontRaw) || 13
      const threshold = 820 + Math.max(0, fontPx - 13) * 30
      setNarrow(el.getBoundingClientRect().width < threshold)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    // Font size / density changes do not resize the modal element itself.
    const mutation = new MutationObserver(measure)
    mutation.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-density', 'data-theme']
    })
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])

  // Esc backs out one layer at a time inside the modal only; Tab stays inside
  // the dialog so terminal/global shortcuts and background controls are not reached.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Tab') {
        const root = modalRef.current
        if (!root) return
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), a[href]'
          )
        ).filter((el) => el.getClientRects().length > 0 && !el.hasAttribute('disabled'))
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (!active || !root.contains(active)) {
          e.preventDefault()
          first.focus()
          return
        }
        if (e.shiftKey && active === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
        return
      }
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (narrow && readingDetail) {
        setReadingDetail(false)
        requestAnimationFrame(() => backRef.current?.focus({ preventScroll: true }))
        return
      }
      if (queryRef.current) {
        setQuery('')
        requestAnimationFrame(() => searchRef.current?.focus())
        return
      }
      onClose(false)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [narrow, readingDetail, onClose])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const loadPreview = useCallback(
    async (convId: string, aroundId: number | null, keepMessages = false): Promise<void> => {
      const sid = sessionRef.current
      const seq = ++previewSeqRef.current
      if (!keepMessages) setPreviewMessages([])
      setPreviewError('')
      setPreviewLoading(true)
      setPreviewLoadingMore(false)
      pendingPrependRef.current = null
      const res = await window.remoteApi.ai.getMessagePage({
        sessionId: sid,
        conversationId: convId,
        limit: PAGE_SIZE,
        ...(aroundId ? { aroundId } : {})
      })
      if (seq !== previewSeqRef.current || sessionRef.current !== sid || selectedIdRef.current !== convId) {
        return
      }
      setPreviewLoading(false)
      if (!res.ok) {
        setPreviewMessages([])
        setPreviewError(res.error)
        setHasMoreBefore(false)
        setHasMoreAfter(false)
        return
      }
      if (!res.data.exists) {
        setPreviewMessages([])
        setPreviewError(t('该对话已不存在或不属于当前主机'))
        setHasMoreBefore(false)
        setHasMoreAfter(false)
        return
      }
      // Arm the scroll target only when the page arrives so the empty reset
      // render does not consume it.
      pendingScrollMsgIdRef.current = aroundId
      pendingScrollBottomRef.current = aroundId === null
      setPreviewMessages(res.data.messages)
      setHasMoreBefore(res.data.hasMoreBefore)
      setHasMoreAfter(res.data.hasMoreAfter)
    },
    []
  )

  // Load preview when the selected conversation or applied query changes.
  useEffect(() => {
    if (!selectedId) {
      previewSeqRef.current += 1
      setPreviewMessages([])
      setPreviewError('')
      setPreviewLoading(false)
      setHasMoreBefore(false)
      setHasMoreAfter(false)
      setMatchIds([])
      setHitIndex(0)
      return
    }
    const entry = entriesRef.current.find((e) => e.id === selectedId)
    const ids = appliedQuery ? matchMessageIds(entry) : []
    setMatchIds(ids)
    setHitIndex(0)
    void loadPreview(selectedId, ids[0] ?? null)
  }, [selectedId, appliedQuery, loadPreview])

  // Scroll preview to the current match (or top of latest page) after messages render.
  useLayoutEffect(() => {
    const box = previewRef.current
    if (!box) return
    const anchor = pendingPrependRef.current
    if (anchor) {
      pendingPrependRef.current = null
      box.scrollTop = box.scrollHeight - anchor.height + anchor.top
      return
    }
    if (previewMessages.length === 0) return
    const targetId = pendingScrollMsgIdRef.current
    const shouldBottom = pendingScrollBottomRef.current
    pendingScrollBottomRef.current = false
    if (targetId === null) {
      if (shouldBottom) box.scrollTop = box.scrollHeight
      return
    }
    pendingScrollMsgIdRef.current = null
    const target = box.querySelector(`[data-msg-id="${targetId}"]`) as HTMLElement | null
    if (target) {
      const boxRect = box.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      box.scrollTop += targetRect.top - boxRect.top - Math.max(0, (box.clientHeight - targetRect.height) / 2)
    } else {
      box.scrollTop = box.scrollHeight
    }
  }, [previewMessages])

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? null,
    [entries, selectedId]
  )

  const selectedSummary = useMemo<AiConversationSummary | null>(() => {
    if (!selectedEntry) return null
    return {
      id: selectedEntry.id,
      sessionId: selectedEntry.sessionId,
      title: selectedEntry.title,
      messageCount: selectedEntry.messageCount,
      createdAt: selectedEntry.createdAt,
      updatedAt: selectedEntry.updatedAt,
      snippet: selectedEntry.snippet,
      fallbackTitle: selectedEntry.fallbackTitle
    }
  }, [selectedEntry])

  const groups = useMemo(() => groupConversationsByDay(entries), [entries])

  async function loadMoreConversations(): Promise<void> {
    if (!nextCursor || listLoadingMore) return
    const sid = sessionId
    const q = appliedQuery
    const seq = listSeqRef.current
    setListLoadingMore(true)
    setListMoreError('')
    let incoming: AiConversationSearchResult[] = []
    let next: string | null = null
    let count = 0
    if (q) {
      const res = await window.remoteApi.ai.searchConversations({
        sessionId: sid,
        query: q,
        cursor: nextCursor,
        limit: PAGE_SIZE
      })
      if (seq !== listSeqRef.current || sessionRef.current !== sid) return
      setListLoadingMore(false)
      if (!res.ok) {
        setListMoreError(res.error)
        return
      }
      incoming = res.data.results
      next = res.data.nextCursor
      count = res.data.total
    } else {
      const res = await window.remoteApi.ai.listConversationsPage({
        sessionId: sid,
        cursor: nextCursor,
        limit: PAGE_SIZE
      })
      if (seq !== listSeqRef.current || sessionRef.current !== sid) return
      setListLoadingMore(false)
      if (!res.ok) {
        setListMoreError(res.error)
        return
      }
      incoming = res.data.conversations.map(emptyEntry)
      next = res.data.nextCursor
      count = res.data.total
    }
    const merged = mergeEntries(entriesRef.current, incoming, q ? null : activeConversationRef.current)
    entriesRef.current = merged
    setEntries(merged)
    setNextCursor(next)
    setTotal(count)
    setListMoreError('')
  }

  function retryList(): void {
    setReloadTick((v) => v + 1)
  }

  function chooseEntry(entry: AiConversationSearchResult, enterDetail: boolean): void {
    setSelectedId(entry.id)
    selectedIdRef.current = entry.id
    if (enterDetail && narrow) {
      setReadingDetail(true)
      requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true }))
    }
  }

  function backToList(): void {
    setReadingDetail(false)
    requestAnimationFrame(() => {
      const current = listRef.current?.querySelector('[aria-current="true"]') as HTMLElement | null
      current?.scrollIntoView({ block: 'nearest' })
      current?.focus({ preventScroll: true })
    })
  }

  function moveSelection(delta: -1 | 1): void {
    if (entries.length === 0) return
    const idx = entries.findIndex((e) => e.id === selectedId)
    const next = entries[Math.max(0, Math.min(entries.length - 1, (idx < 0 ? 0 : idx) + delta))]
    if (!next) return
    setSelectedId(next.id)
    selectedIdRef.current = next.id
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector(`[data-conv-id="${CSS.escape(next.id)}"]`) as HTMLElement | null
      el?.scrollIntoView({ block: 'nearest' })
    })
  }

  function clearQuery(): void {
    setQuery('')
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  async function loadPreviewMore(direction: 'before' | 'after'): Promise<void> {
    if (!selectedId || previewLoadingMore) return
    const box = previewRef.current
    const sid = sessionRef.current
    const convId = selectedId
    const seq = ++previewSeqRef.current
    if (direction === 'before' && box) {
      pendingPrependRef.current = { height: box.scrollHeight, top: box.scrollTop }
    } else {
      pendingPrependRef.current = null
    }
    setPreviewLoadingMore(true)
    const res = await window.remoteApi.ai.getMessagePage({
      sessionId: sid,
      conversationId: convId,
      limit: PAGE_SIZE,
      ...(direction === 'before'
        ? { beforeId: previewMessages[0]?.id }
        : { afterId: previewMessages[previewMessages.length - 1]?.id })
    })
    if (seq !== previewSeqRef.current || sessionRef.current !== sid || selectedIdRef.current !== convId) {
      return
    }
    setPreviewLoadingMore(false)
    if (!res.ok) {
      pendingPrependRef.current = null
      setPreviewError(res.error)
      return
    }
    if (!res.data.exists) {
      pendingPrependRef.current = null
      setPreviewError(t('该对话已不存在或不属于当前主机'))
      return
    }
    setPreviewError('')
    setPreviewMessages((prev) => {
      const map = new Map<number, AiHistoryMessage>()
      for (const m of prev) map.set(m.id, m)
      for (const m of res.data.messages) map.set(m.id, m)
      return [...map.values()].sort((a, b) => a.id - b.id)
    })
    if (direction === 'before') setHasMoreBefore(res.data.hasMoreBefore)
    else setHasMoreAfter(res.data.hasMoreAfter)
  }

  function scrollToMessage(id: number): void {
    const box = previewRef.current
    if (!box) return
    const target = box.querySelector(`[data-msg-id="${id}"]`) as HTMLElement | null
    if (!target) return
    const boxRect = box.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    box.scrollTop += targetRect.top - boxRect.top - Math.max(0, (box.clientHeight - targetRect.height) / 2)
  }

  function goToHit(delta: -1 | 1): void {
    if (matchIds.length === 0) return
    const nextIndex = Math.max(0, Math.min(matchIds.length - 1, hitIndex + delta))
    if (nextIndex === hitIndex) return
    setHitIndex(nextIndex)
    const targetId = matchIds[nextIndex]
    if (previewMessages.some((m) => m.id === targetId)) {
      requestAnimationFrame(() => scrollToMessage(targetId))
    } else {
      void loadPreview(selectedId, targetId)
    }
  }

  function handleSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.nativeEvent.isComposing || composing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveSelection(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveSelection(-1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const entry = entries.find((item) => item.id === selectedId) ?? entries[0]
      if (!entry) return
      chooseEntry(entry, true)
      if (!narrow) {
        requestAnimationFrame(() => previewRef.current?.focus({ preventScroll: true }))
      }
    }
  }

  async function copyMessage(message: AiHistoryMessage): Promise<void> {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopiedId(message.id)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500)
    } catch {
      // Clipboard access denied; nothing to do.
    }
  }

  const canContinue =
    Boolean(selectedId) &&
    selectedId !== activeConversationId &&
    !locked &&
    saveHistoryEnabled
  const continueDisabled = locked
    ? false
    : !selectedId || (selectedId !== activeConversationId && !canContinue)
  const continueLabel = locked
    ? t('返回当前任务')
    : selectedId === activeConversationId
      ? t('返回当前对话')
      : t('继续对话')
  const continueTitle = continueDisabled
    ? locked
      ? t('任务运行中，结束后可切换对话')
      : !saveHistoryEnabled
        ? t('已关闭历史保存，旧记录仅供查看')
        : t('请选择一个对话')
    : undefined
  const handlePrimaryAction = (): void => {
    if (locked) {
      onReturnToTask()
      return
    }
    if (selectedId === activeConversationId) {
      onClose(true)
      return
    }
    if (selectedSummary) onContinue(selectedSummary)
  }

  let note = t('只读预览，原对话的草稿会保留。')
  if (locked) {
    note =
      lockReason === 'approval'
        ? t('有待处理的审批，请先返回当前任务。')
        : lockReason === 'question'
          ? t('有待回答的追问，请先返回当前任务。')
          : t('任务运行中，结束后可切换对话。')
  } else if (!saveHistoryEnabled) {
    note =
      selectedId === activeConversationId
        ? t('正在预览当前对话 · 已关闭历史保存，新消息不会写入记录。')
        : t('已关闭历史保存，旧记录仅供查看，不能继续旧上下文。')
  } else if (selectedId === activeConversationId) {
    note = t('正在预览当前对话')
  }

  const selectedTitle = selectedEntry ? conversationDisplayTitle(selectedEntry) : ''
  const hitsAvailable = matchIds.length > 0

  function handleSelect(entry: AiConversationSearchResult): void {
    chooseEntry(entry, true)
  }

  return createPortal(
    <div className="history-backdrop" onMouseDown={() => onClose(false)}>
      <div
        ref={modalRef}
        className={`history-modal ${narrow ? 'is-narrow' : ''} ${readingDetail ? 'is-reading' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="history-top">
          <h1 id="history-title">{t('历史对话')}</h1>
          <span className="history-host" title={hostName}>
            <span className="history-host-name">{hostName}</span>
            <span className="history-host-extra">{t('· 仅查本机记录')}</span>
          </span>
          <button
            type="button"
            className="icon-btn history-close"
            onClick={() => onClose(false)}
            aria-label={t('关闭历史，返回原对话')}
            title={t('关闭历史，返回原对话 (Esc)')}
          >
            ×
          </button>
        </header>

        {attention && (
          <div className="history-attention" role="alert">
            <span>{attention.text}</span>
            <button type="button" className="btn-primary btn-xs" onClick={onReturnToTask}>
              {t('返回当前任务')}
            </button>
          </div>
        )}

        <div className="history-columns">
          <aside className="history-rail" aria-label={t('对话列表')}>
            <div className="history-search">
              <span className="history-search-icon" aria-hidden="true">⌕</span>
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={(e) => {
                  setComposing(false)
                  setQuery(e.currentTarget.value)
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={t('搜索标题或消息正文')}
                aria-label={t('搜索对话标题或消息正文')}
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
              />
              {query && (
                <button
                  type="button"
                  className="icon-btn history-search-clear"
                  onClick={clearQuery}
                  aria-label={t('清除搜索')}
                  title={t('清除搜索')}
                >
                  ×
                </button>
              )}
            </div>
            <div className="history-total" role="status">
              {listLoading
                ? t('读取中…')
                : `${appliedQuery ? t('找到 {count} 个对话', { count: total }) : t('共 {count} 个对话', { count: total })}${locked ? t(' · 仅可查看') : ''}`}
            </div>
            <div className="history-list" ref={listRef}>
              {listLoading && (
                <div className="history-empty">
                  {appliedQuery ? t('正在搜索本机历史…') : t('正在读取本机历史…')}
                </div>
              )}
              {!listLoading && listError && (
                <div className="history-empty">
                  <div className="history-error" role="alert">{listError}</div>
                  <button type="button" className="btn-ghost btn-xs" onClick={retryList}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!listLoading && !listError && entries.length === 0 && (
                <div className="history-empty">
                  <div>
                    {appliedQuery
                      ? t('没有匹配的对话，试试更短的关键词。')
                      : t('该主机还没有保存的对话。')}
                  </div>
                  {appliedQuery && (
                    <button type="button" className="btn-ghost btn-xs" onClick={clearQuery}>
                      {t('清除搜索')}
                    </button>
                  )}
                </div>
              )}
              {!listLoading && !listError && groups.map((group) => (
                <div key={group.key} className="history-group">
                  <h3>{t(group.label)}</h3>
                  {group.items.map((entry) => {
                    const isCurrent = entry.id === activeConversationId
                    const isSelected = entry.id === selectedId
                    const title = conversationDisplayTitle(entry)
                    const snippet = entry.snippet || t('尚无消息')
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className="history-entry"
                        data-conv-id={entry.id}
                        aria-current={isSelected}
                        onClick={() => handleSelect(entry)}
                        title={title}
                      >
                        <span className="history-entry-head">
                          <strong className="history-entry-title">
                            <Highlighted text={title} query={appliedQuery} />
                          </strong>
                          <time dateTime={entry.updatedAt}>{formatListTime(entry.updatedAt)}</time>
                        </span>
                        <p className="history-entry-snippet">
                          <Highlighted text={snippet} query={appliedQuery} />
                        </p>
                        <span className="history-entry-meta">
                          <span>{t('{count} 条消息', { count: entry.messageCount })}</span>
                          {appliedQuery && (
                            <span>
                              {entry.matchCount > 0
                                ? t('{count} 条匹配', { count: entry.matchCount })
                                : entry.titleMatched
                                  ? t('标题匹配')
                                  : ''}
                            </span>
                          )}
                          {isCurrent && <span className="history-current-tag">{t('当前对话')}</span>}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
              {!listLoading && !listError && nextCursor && (
                <div className="history-more-row">
                  {listMoreError && (
                    <div className="history-error" role="alert">{listMoreError}</div>
                  )}
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={listLoadingMore}
                    onClick={() => void loadMoreConversations()}
                  >
                    {listLoadingMore
                      ? t('加载中…')
                      : listMoreError
                        ? t('重试加载更多')
                        : t('加载更多对话')}
                  </button>
                </div>
              )}
            </div>
          </aside>

          <section className="history-detail" aria-label={t('对话预览')}>
            {!selectedEntry ? (
              <div className="history-detail-empty">
                {listLoading
                  ? t('正在读取对话…')
                  : appliedQuery && entries.length === 0
                    ? t('保存的消息会显示在这里。')
                    : t('选择左侧对话查看只读预览。')}
              </div>
            ) : (
              <>
                <div className="history-detail-head">
                  {narrow && (
                    <button
                      ref={backRef}
                      type="button"
                      className="icon-btn history-back"
                      onClick={backToList}
                      aria-label={t('返回列表')}
                      title={t('返回列表')}
                    >
                      ←
                    </button>
                  )}
                  <div className="history-detail-title-wrap">
                    <h2 ref={titleRef} className="history-detail-title" tabIndex={-1}>
                      <Highlighted text={selectedTitle} query={appliedQuery} />
                    </h2>
                    <div className="history-detail-meta">
                      {formatListTime(selectedEntry.updatedAt)}
                      {' '}
                      {formatClockTime(selectedEntry.updatedAt)}
                      {' '}
                      {t('更新 · {count} 条消息', { count: selectedEntry.messageCount })}
                    </div>
                  </div>
                  {hitsAvailable && (
                    <div className="history-hits">
                      <span role="status" className="history-hit-pos">
                        {hitIndex + 1} / {matchIds.length}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={hitIndex <= 0}
                        onClick={() => goToHit(-1)}
                        aria-label={t('上一条匹配消息')}
                        title={t('上一条匹配消息')}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={hitIndex >= matchIds.length - 1}
                        onClick={() => goToHit(1)}
                        aria-label={t('下一条匹配消息')}
                        title={t('下一条匹配消息')}
                      >
                        ↓
                      </button>
                    </div>
                  )}
                </div>

                <div
                  className="history-preview"
                  ref={previewRef}
                  tabIndex={0}
                  aria-label={t('只读消息正文')}
                >
                  {previewLoading && (
                    <div className="history-empty">{t('正在读取消息…')}</div>
                  )}
                  {!previewLoading && previewError && (
                    <div className="history-empty">
                      <div className="history-error" role="alert">{previewError}</div>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() =>
                          void loadPreview(
                            selectedId,
                            appliedQuery ? matchIds[hitIndex] ?? null : null
                          )
                        }
                      >
                        {t('重试')}
                      </button>
                    </div>
                  )}
                  {!previewLoading && !previewError && previewMessages.length === 0 && (
                    <div className="history-empty">{t('这是一段新对话，尚无消息。')}</div>
                  )}
                  {!previewLoading && hasMoreBefore && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={previewLoadingMore}
                        onClick={() => void loadPreviewMore('before')}
                      >
                        {previewLoadingMore ? t('加载中…') : t('加载更早的消息')}
                      </button>
                    </div>
                  )}
                  {previewMessages.map((message) => {
                    const isMatch = hitsAvailable && matchIds[hitIndex] === message.id
                    return (
                      <article
                        key={message.id}
                        data-msg-id={message.id}
                        className={`history-msg role-${message.role} ${isMatch ? 'is-match' : ''}`}
                      >
                        <header className="history-msg-head">
                          <span className="history-msg-role">
                            {t(roleLabel(message.role))}
                          </span>
                          <time dateTime={message.createdAt}>
                            {formatFullDateTime(message.createdAt)}
                          </time>
                          <button
                            type="button"
                            className="btn-ghost btn-xs history-copy"
                            onClick={() => void copyMessage(message)}
                            title={t('复制消息内容')}
                          >
                            {copiedId === message.id ? t('已复制') : t('复制')}
                          </button>
                        </header>
                        {message.role === 'tool' ? (
                          <pre className="history-tool-text mono">{message.content}</pre>
                        ) : (
                          <div className="history-msg-body">
                            <MarkdownView
                              text={message.content}
                              highlight={appliedQuery || undefined}
                            />
                          </div>
                        )}
                      </article>
                    )
                  })}
                  {!previewLoading && hasMoreAfter && (
                    <div className="history-more-row">
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={previewLoadingMore}
                        onClick={() => void loadPreviewMore('after')}
                      >
                        {previewLoadingMore ? t('加载中…') : t('加载后续消息')}
                      </button>
                    </div>
                  )}
                </div>

                <footer className="history-foot">
                  <span className="history-note" role="status">{note}</span>
                  <button
                    type="button"
                    className="btn-primary btn-xs history-continue"
                    disabled={continueDisabled}
                    title={continueTitle}
                    onClick={handlePrimaryAction}
                  >
                    {continueLabel}
                  </button>
                </footer>
              </>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body
  )
}

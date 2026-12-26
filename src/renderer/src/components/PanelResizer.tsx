import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import type { PanelSide } from '../workspace/panelWidths'

interface PanelResizerProps {
  side: PanelSide
  width: number
  min: number
  max: number
  onPreview: (width: number) => void
  onCommit: (width: number) => void
  onCancel: (restoreWidth: number) => void
  onStep: (key: 'ArrowLeft' | 'ArrowRight') => void
  onReset: () => void
}

interface DragState {
  pointerId: number
  startX: number
  startWidth: number
  currentWidth: number
  pendingX: number | null
  rafId: number
}

/** Vertical divider shared by the session sidebar and the Agent panel. */
export function PanelResizer({
  side,
  width,
  min,
  max,
  onPreview,
  onCommit,
  onCancel,
  onStep,
  onReset
}: PanelResizerProps): React.JSX.Element {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const [dragging, setDragging] = useState(false)
  const latest = useRef({ side, min, max, onPreview, onCommit, onCancel, onStep, onReset })
  latest.current = { side, min, max, onPreview, onCommit, onCancel, onStep, onReset }

  const computeWidth = (clientX: number, drag: DragState): number => {
    const current = latest.current
    const delta = current.side === 'sidebar' ? clientX - drag.startX : drag.startX - clientX
    const next = Math.round(Math.min(current.max, Math.max(current.min, drag.startWidth + delta)))
    drag.currentWidth = next
    return next
  }

  const finishDrag = (mode: 'commit' | 'cancel', explicitWidth?: number): void => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    if (drag.rafId) cancelAnimationFrame(drag.rafId)
    document.body.classList.remove('is-panel-resizing')
    const element = elementRef.current
    if (element && element.hasPointerCapture?.(drag.pointerId)) {
      try {
        element.releasePointerCapture(drag.pointerId)
      } catch {
        // The pointer may already be released.
      }
    }
    setDragging(false)
    if (mode === 'cancel') {
      latest.current.onCancel(drag.startWidth)
      return
    }
    latest.current.onCommit(explicitWidth ?? drag.currentWidth)
  }

  useEffect(() => {
    if (!dragging) return
    document.body.classList.add('is-panel-resizing')
    const handleBlur = (): void => finishDrag('cancel')
    const handleWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      finishDrag('cancel')
    }
    window.addEventListener('blur', handleBlur)
    window.addEventListener('keydown', handleWindowKeyDown, true)
    return () => {
      window.removeEventListener('blur', handleBlur)
      window.removeEventListener('keydown', handleWindowKeyDown, true)
      document.body.classList.remove('is-panel-resizing')
    }
    // finishDrag reads refs only, so the listeners always act on the live drag.
  }, [dragging])

  useEffect(
    () => () => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      if (drag.rafId) cancelAnimationFrame(drag.rafId)
      document.body.classList.remove('is-panel-resizing')
      const element = elementRef.current
      if (element && element.hasPointerCapture?.(drag.pointerId)) {
        try {
          element.releasePointerCapture(drag.pointerId)
        } catch {
          // Ignore capture released during unmount.
        }
      }
    },
    []
  )

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || dragRef.current) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('is-panel-resizing')
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      currentWidth: width,
      pendingX: null,
      rafId: 0
    }
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    drag.pendingX = event.clientX
    if (drag.rafId) return
    drag.rafId = requestAnimationFrame(() => {
      const active = dragRef.current
      if (!active) return
      active.rafId = 0
      if (active.pendingX === null) return
      const next = computeWidth(active.pendingX, active)
      active.pendingX = null
      latest.current.onPreview(next)
    })
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    const finalWidth =
      drag.pendingX === null ? drag.currentWidth : computeWidth(drag.pendingX, drag)
    finishDrag('commit', finalWidth)
  }

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    finishDrag('cancel')
  }

  const handleLostPointerCapture = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    finishDrag('cancel')
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (dragRef.current) return
    event.preventDefault()
    event.stopPropagation()
    latest.current.onStep(event.key)
  }

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    latest.current.onReset()
  }

  const roundedWidth = Math.round(width)
  const roundedMin = Math.round(min)
  const roundedMax = Math.round(max)

  return (
    <div
      ref={elementRef}
      className={`panel-resizer panel-resizer-${side}${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={side === 'sidebar' ? t('调整会话栏宽度') : t('调整 Agent 面板宽度')}
      aria-valuemin={roundedMin}
      aria-valuemax={roundedMax}
      aria-valuenow={roundedWidth}
      aria-valuetext={t('当前 {width}px，最小 {min}px，最大 {max}px', {
        width: roundedWidth,
        min: roundedMin,
        max: roundedMax
      })}
      title={t('拖动调整宽度，双击恢复默认')}
      tabIndex={0}
      data-side={side}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
      onDragStart={(event) => event.preventDefault()}
    />
  )
}

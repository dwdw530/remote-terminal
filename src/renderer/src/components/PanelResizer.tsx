import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'

export type PanelResizerSide = 'sidebar' | 'agent' | 'sftp' | 'sftp-split'
export type PanelResizerStepKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

interface PanelResizerProps {
  side: PanelResizerSide
  /** Width for the vertical sides, height for the horizontal SFTP divider. */
  value: number
  min: number
  max: number
  onPreview: (value: number) => void
  onCommit: (value: number) => void
  onCancel: (restoreValue: number) => void
  onStep: (key: PanelResizerStepKey) => void
  onReset: () => void
  /** Renders a non-interactive separator, e.g. when the split has no draggable travel. */
  disabled?: boolean
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  startValue: number
  currentValue: number
  pendingX: number | null
  pendingY: number | null
  rafId: number
}

const LABELS: Record<PanelResizerSide, { aria: string; title: string }> = {
  sidebar: { aria: '调整会话栏宽度', title: '拖动调整宽度，双击恢复默认' },
  agent: { aria: '调整 Agent 面板宽度', title: '拖动调整宽度，双击恢复默认' },
  sftp: { aria: '调整 SFTP 面板高度', title: '拖动调整高度，双击恢复默认' },
  'sftp-split': { aria: '调整本地与远端文件栏宽度', title: '拖动调整宽度，双击恢复等宽' }
}

/**
 * Divider shared by the session sidebar, the Agent panel, the SFTP drawer and
 * the local/remote file split. Vertical sides change width; the SFTP drawer
 * divider changes height.
 */
export function PanelResizer({
  side,
  value,
  min,
  max,
  onPreview,
  onCommit,
  onCancel,
  onStep,
  onReset,
  disabled = false
}: PanelResizerProps): React.JSX.Element {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const [dragging, setDragging] = useState(false)
  const latest = useRef({
    side,
    min,
    max,
    onPreview,
    onCommit,
    onCancel,
    onStep,
    onReset,
    disabled
  })
  latest.current = { side, min, max, onPreview, onCommit, onCancel, onStep, onReset, disabled }

  const horizontal = side === 'sftp'

  const computeValue = (drag: DragState): number => {
    const current = latest.current
    let delta: number
    if (current.side === 'sftp') {
      delta = drag.startY - (drag.pendingY ?? drag.startY)
    } else if (current.side === 'agent') {
      delta = drag.startX - (drag.pendingX ?? drag.startX)
    } else {
      // Sidebar and the local/remote SFTP split both widen the left pane when dragging right.
      delta = (drag.pendingX ?? drag.startX) - drag.startX
    }
    const next = Math.round(Math.min(current.max, Math.max(current.min, drag.startValue + delta)))
    drag.currentValue = next
    return next
  }

  const finishDrag = (mode: 'commit' | 'cancel', explicitValue?: number): void => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    if (drag.rafId) cancelAnimationFrame(drag.rafId)
    document.body.classList.remove('is-panel-resizing', `is-panel-resizing-${side}`)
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
      latest.current.onCancel(drag.startValue)
      return
    }
    latest.current.onCommit(explicitValue ?? drag.currentValue)
  }

  useEffect(() => {
    if (!dragging) return
    document.body.classList.add('is-panel-resizing', `is-panel-resizing-${side}`)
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
      document.body.classList.remove('is-panel-resizing', `is-panel-resizing-${side}`)
    }
    // finishDrag reads refs only, so the listeners always act on the live drag.
  }, [dragging])

  useEffect(
    () => () => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      if (drag.rafId) cancelAnimationFrame(drag.rafId)
      document.body.classList.remove('is-panel-resizing', `is-panel-resizing-${side}`)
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
    if (latest.current.disabled) return
    if (event.button !== 0 || dragRef.current) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('is-panel-resizing', `is-panel-resizing-${side}`)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startValue: value,
      currentValue: value,
      pendingX: null,
      pendingY: null,
      rafId: 0
    }
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    drag.pendingX = event.clientX
    drag.pendingY = event.clientY
    if (drag.rafId) return
    drag.rafId = requestAnimationFrame(() => {
      const active = dragRef.current
      if (!active) return
      active.rafId = 0
      if (active.pendingX === null && active.pendingY === null) return
      const next = computeValue(active)
      latest.current.onPreview(next)
    })
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    drag.pendingX = event.clientX
    drag.pendingY = event.clientY
    const finalValue = computeValue(drag)
    finishDrag('commit', finalValue)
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
    if (latest.current.disabled) return
    const key = event.key
    if (horizontal) {
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return
    } else if (key !== 'ArrowLeft' && key !== 'ArrowRight') {
      return
    }
    if (dragRef.current) return
    event.preventDefault()
    event.stopPropagation()
    latest.current.onStep(key)
  }

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (latest.current.disabled) return
    event.preventDefault()
    event.stopPropagation()
    latest.current.onReset()
  }

  const rounded = Math.round(value)
  const roundedMin = Math.round(min)
  const roundedMax = Math.round(max)
  const label = LABELS[side]
  const valueTextKey =
    side === 'sftp-split'
      ? '本地宽度 {width}px，最小 {min}px，最大 {max}px'
      : '当前 {width}px，最小 {min}px，最大 {max}px'

  return (
    <div
      ref={elementRef}
      className={`panel-resizer panel-resizer-${side}${dragging ? ' is-dragging' : ''}${
        disabled ? ' is-disabled' : ''
      }`}
      role="separator"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-label={t(label.aria)}
      aria-valuemin={roundedMin}
      aria-valuemax={roundedMax}
      aria-valuenow={rounded}
      aria-valuetext={t(valueTextKey, {
        width: rounded,
        min: roundedMin,
        max: roundedMax
      })}
      aria-disabled={disabled || undefined}
      title={t(label.title)}
      tabIndex={disabled ? -1 : 0}
      data-side={side}
      onPointerDown={disabled ? undefined : handlePointerDown}
      onPointerMove={disabled ? undefined : handlePointerMove}
      onPointerUp={disabled ? undefined : handlePointerUp}
      onPointerCancel={disabled ? undefined : handlePointerCancel}
      onLostPointerCapture={disabled ? undefined : handleLostPointerCapture}
      onKeyDown={disabled ? undefined : handleKeyDown}
      onDoubleClick={disabled ? undefined : handleDoubleClick}
      onDragStart={(event) => event.preventDefault()}
    />
  )
}

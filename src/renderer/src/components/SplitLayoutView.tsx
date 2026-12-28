import { useRef } from 'react'
import type { LayoutNode } from '../workspace/layout'
import { t, useLanguage } from '../i18n'

interface SplitLayoutViewProps {
  node: LayoutNode
  onResizeSplit: (splitId: string, ratio: number) => void
  onResizeSplitEnd?: () => void
  renderLeaf: (paneId: string) => React.ReactNode
}

export function SplitLayoutView({
  node,
  onResizeSplit,
  onResizeSplitEnd,
  renderLeaf
}: SplitLayoutViewProps): React.JSX.Element {
  useLanguage()
  const containerRef = useRef<HTMLDivElement | null>(null)

  if (node.kind === 'leaf') {
    return <div className="layout-leaf">{renderLeaf(node.paneId)}</div>
  }

  const isHorizontal = node.direction === 'horizontal'

  function startDrag(e: React.PointerEvent<HTMLDivElement>): void {
    e.preventDefault()
    const el = containerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const splitId = node.kind === 'split' ? node.id : ''
    if (!splitId) return

    const onMove = (moveEvent: PointerEvent): void => {
      const ratio = isHorizontal
        ? (moveEvent.clientX - rect.left) / rect.width
        : (moveEvent.clientY - rect.top) / rect.height
      onResizeSplit(splitId, ratio)
    }

    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.classList.remove('is-resizing')
      onResizeSplitEnd?.()
    }

    document.body.classList.add('is-resizing')
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const firstPct = `${(node.ratio * 100).toFixed(2)}%`
  const secondPct = `${((1 - node.ratio) * 100).toFixed(2)}%`

  return (
    <div
      ref={containerRef}
      className={`layout-split ${isHorizontal ? 'split-horizontal' : 'split-vertical'}`}
    >
      <div className="split-child" style={{ flexBasis: firstPct }}>
        <SplitLayoutView
          node={node.first}
          onResizeSplit={onResizeSplit}
          onResizeSplitEnd={onResizeSplitEnd}
          renderLeaf={renderLeaf}
        />
      </div>
      <div
        className={`split-gutter ${isHorizontal ? 'gutter-horizontal' : 'gutter-vertical'}`}
        onPointerDown={startDrag}
        title={t('拖动调整分屏比例')}
      />
      <div className="split-child" style={{ flexBasis: secondPct }}>
        <SplitLayoutView
          node={node.second}
          onResizeSplit={onResizeSplit}
          onResizeSplitEnd={onResizeSplitEnd}
          renderLeaf={renderLeaf}
        />
      </div>
    </div>
  )
}

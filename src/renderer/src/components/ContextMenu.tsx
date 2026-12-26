import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../i18n'

export interface ContextMenuItem {
  key: string
  label: string
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  children?: ContextMenuItem[]
  onSelect?: () => void
}

interface SessionContextMenuProps {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}

export function SessionContextMenu({
  x,
  y,
  items,
  onClose
}: SessionContextMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  )
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null)
  const [position, setPosition] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 8
    const left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin))
    const top = Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin))
    setPosition({ left, top })
  }, [x, y, openSubmenu])

  useEffect(() => {
    menuRef.current?.focus()
  }, [])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const menu = menuRef.current
        if (!menu) return
        const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        if (buttons.length === 0) return
        event.preventDefault()
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const step = event.key === 'ArrowDown' ? 1 : -1
        const start = index < 0 && step < 0 ? 0 : index
        const next = buttons[(start + step + buttons.length) % buttons.length]
        next?.focus()
      }
    }
    const onResize = (): void => onClose()
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [onClose])

  useEffect(() => {
    return () => {
      const previous = previousFocusRef.current
      if (previous && document.contains(previous)) {
        try {
          previous.focus()
        } catch {
          // Focus restoration is best-effort after deletion/re-render.
        }
      }
    }
  }, [])

  const renderItems = (list: ContextMenuItem[], nested: boolean): React.JSX.Element => (
    <>
      {list.map((item) => {
        const hasChildren = Boolean(item.children && item.children.length > 0)
        const submenuOpen = openSubmenu === item.key
        return (
          <div key={item.key} className="context-menu-entry">
            {item.separatorBefore && <div className="context-menu-sep" role="separator" />}
            <button
              type="button"
              role="menuitem"
              className={`context-menu-item ${item.danger ? 'is-danger' : ''} ${
                submenuOpen ? 'is-open' : ''
              }`}
              disabled={item.disabled}
              aria-haspopup={hasChildren ? 'menu' : undefined}
              aria-expanded={hasChildren ? submenuOpen : undefined}
              onClick={() => {
                if (item.disabled) return
                if (hasChildren) {
                  setOpenSubmenu(submenuOpen ? null : item.key)
                  return
                }
                item.onSelect?.()
                onClose()
              }}
            >
              <span title={item.label}>{item.label}</span>
              {hasChildren && <span className="context-menu-caret">›</span>}
            </button>
            {hasChildren && submenuOpen && (
              <div className={`context-submenu ${nested ? 'is-nested' : ''}`} role="menu">
                {renderItems(item.children ?? [], true)}
              </div>
            )}
          </div>
        )
      })}
    </>
  )

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      tabIndex={-1}
      style={{ left: position.left, top: position.top }}
      onContextMenu={(e) => e.preventDefault()}
      aria-label={t('会话操作菜单')}
    >
      {renderItems(items, false)}
    </div>
  )
}

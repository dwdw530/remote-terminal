import { useEffect, useRef } from 'react'
import type React from 'react'
import { Icon, type IconName } from './Icons'
import { t } from '../i18n'

interface PopMenuProps {
  /** Visible text when the container is wide enough. */
  label: string
  /** Tooltip and accessible name; defaults to label. */
  title?: string
  icon: IconName
  /** Show only the icon (the label is still exposed as the accessible name). */
  iconOnly?: boolean
  className?: string
  testId?: string
  children: React.ReactNode
  onOpenChange?: (open: boolean) => void
}

/**
 * Lightweight disclosure menu built on <details>/<summary>. Native summary
 * focus/Enter/Space toggling works in Chromium; outside clicks and Escape close
 * it and Escape returns focus to the trigger.
 */
export function PopMenu({
  label,
  title,
  icon,
  iconOnly = false,
  className,
  testId,
  children,
  onOpenChange
}: PopMenuProps): React.JSX.Element {
  const detailsRef = useRef<HTMLDetailsElement | null>(null)
  const summaryRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const details = detailsRef.current
    if (!details) return
    const close = (): void => {
      if (details.open) details.open = false
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (!details.open) return
      if (!details.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !details.open) return
      event.preventDefault()
      event.stopPropagation()
      close()
      summaryRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [])

  const accessibleName = title ?? label

  return (
    <details
      ref={detailsRef}
      className={`pop-menu${className ? ` ${className}` : ''}`}
      data-testid={testId}
      onToggle={(event) => onOpenChange?.(event.currentTarget.open)}
      onClick={(event) => {
        const target = event.target as HTMLElement | null
        if (target?.closest('button')) {
          // Let the item's own click handler run before closing the menu.
          const details = detailsRef.current
          window.setTimeout(() => {
            if (details) details.open = false
          }, 0)
        }
      }}
    >
      <summary
        ref={summaryRef}
        className={`icon-btn pane-tool-btn${iconOnly ? ' icon-only' : ''}`}
        title={accessibleName}
        aria-label={accessibleName}
      >
        <Icon name={icon} />
        {!iconOnly && <span className="pane-label">{label}</span>}
      </summary>
      <div className="pop-menu-list" role="menu" aria-label={accessibleName}>
        {children}
      </div>
    </details>
  )
}

/** One action inside a PopMenu. */
export function PopMenuItem({
  icon,
  label,
  title,
  danger = false,
  disabled = false,
  testId,
  onClick
}: {
  icon?: IconName
  label: string
  title?: string
  danger?: boolean
  disabled?: boolean
  testId?: string
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      className={`pop-menu-item${danger ? ' danger' : ''}`}
      title={title ?? t(label)}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
    >
      {icon && <Icon name={icon} />}
      <span>{t(label)}</span>
    </button>
  )
}

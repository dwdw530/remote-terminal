import type React from 'react'

export type IconName =
  | 'terminal'
  | 'folder'
  | 'file'
  | 'settings'
  | 'close'
  | 'search'
  | 'split'
  | 'chevron'
  | 'back'
  | 'up'
  | 'refresh'
  | 'upload'
  | 'download'
  | 'monitor'
  | 'agent'
  | 'plus'
  | 'check'
  | 'clock'
  | 'more'
  | 'expand'
  | 'collapse'
  | 'server'
  | 'lock'
  | 'attach'

interface IconProps {
  name: IconName
  className?: string
}

/** Small inline SVG icon set shared by the terminal toolbar, SFTP panes and the bottom tool area. */
export function Icon({ name, className }: IconProps): React.JSX.Element {
  return (
    <svg
      className={`ui-icon${className ? ` ${className}` : ''}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICON_PATHS[name]}
    </svg>
  )
}

const ICON_PATHS: Record<IconName, React.JSX.Element> = {
  terminal: <path d="m5 7 5 5-5 5m9 0h5" />,
  folder: <path d="M3 7V5h6l2 2h10v13H3Zm0 0h8" />,
  file: <path d="M5 3h9l5 5v13H5Zm9 0v6h5M8 13h8m-8 4h6" />,
  settings: (
    <>
      <path d="m10 3-.5 3-2 .9L5 5.7 2.8 9.3 5 11v2l-2.2 1.7L5 18.3l2.5-1.2 2 .9.5 3h4l.5-3 2-.9 2.5 1.2 2.2-3.6L19 13v-2l2.2-1.7L19 5.7l-2.5 1.2-2-.9-.5-3Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  close: <path d="m6 6 12 12M6 18 18 6" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 5 5" />
    </>
  ),
  split: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
    </>
  ),
  chevron: <path d="m9 5 7 7-7 7" />,
  back: <path d="m14 5-7 7 7 7" />,
  up: <path d="m5 12 7-7 7 7M12 5v15" />,
  refresh: <path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6" />,
  upload: <path d="M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6" />,
  download: <path d="M12 3v13m-5-5 5 5 5-5M4 16v5h16v-5" />,
  monitor: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  agent: <path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3Z" />,
  plus: <path d="M12 4v16M4 12h16" />,
  check: <path d="m5 12 4 4L19 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
  expand: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />,
  collapse: <path d="M3 8h5V3m13 5h-5V3M3 16h5v5m13-5h-5v5" />,
  server: (
    <>
      <rect x="4" y="3" width="16" height="8" rx="2" />
      <rect x="4" y="13" width="16" height="8" rx="2" />
      <path d="M8 7h1m-1 10h1" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </>
  ),
  attach: <path d="m9 13 6-6a3 3 0 0 1 4 4L10 20a5 5 0 0 1-7-7L13 3" />
}

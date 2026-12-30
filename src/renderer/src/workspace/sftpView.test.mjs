import test from 'node:test'
import assert from 'node:assert/strict'
import { changedSftpTargets } from '../../../shared/sftpTargets.ts'
import {
  bookmarkJumpResultIsCurrent,
  createSftpNavState,
  createSftpSessionView,
  filterExistingSelection,
  normalizeRemotePath,
  rememberScroll,
  remoteBreadcrumbs,
  remoteJoinPath,
  remoteParentPath,
  restoreSftpSessionView,
  saveSftpSessionView,
  scrollForPath,
  sftpGoBack,
  sftpGoUp,
  sftpNavigate,
  sftpRefreshResultIsCurrent,
  sftpRemoteLoadBlockReason,
  sftpSessionReadPath
} from './sftpView.ts'

test('Remote path helpers normalize, join and walk parents', () => {
  assert.equal(normalizeRemotePath(''), '/')
  assert.equal(normalizeRemotePath('/etc//nginx/./conf.d/..'), '/etc/nginx')
  assert.equal(normalizeRemotePath('a/b'), '/a/b')
  assert.equal(remoteParentPath('/'), null)
  assert.equal(remoteParentPath('/etc'), '/')
  assert.equal(remoteParentPath('/etc/nginx'), '/etc')
  assert.equal(remoteJoinPath('/', 'hosts'), '/hosts')
  assert.equal(remoteJoinPath('/etc/nginx', 'nginx.conf'), '/etc/nginx/nginx.conf')
  assert.equal(remoteJoinPath('/etc', '/ssh'), '/etc/ssh')
})

test('Breadcrumbs list root to the current directory', () => {
  assert.deepEqual(remoteBreadcrumbs('/'), [{ label: '/', path: '/' }])
  assert.deepEqual(remoteBreadcrumbs('/etc/nginx/conf.d'), [
    { label: '/', path: '/' },
    { label: 'etc', path: '/etc' },
    { label: 'nginx', path: '/etc/nginx' },
    { label: 'conf.d', path: '/etc/nginx/conf.d' }
  ])
})

test('Navigation keeps a Back history; Back and Up do not duplicate entries', () => {
  let state = createSftpNavState('/')
  state = sftpNavigate(state, '/etc')
  state = sftpNavigate(state, '/etc/nginx')
  assert.equal(state.path, '/etc/nginx')
  assert.deepEqual(state.history, ['/', '/etc'])
  // Navigating to the same path is a no-op.
  assert.equal(sftpNavigate(state, '/etc/nginx'), state)
  const back = sftpGoBack(state)
  assert.equal(back.path, '/etc')
  assert.deepEqual(back.state.history, ['/'])
  const up = sftpGoUp(state)
  assert.equal(up.path, '/etc')
  assert.deepEqual(up.state.history, ['/', '/etc', '/etc/nginx'])
  // At root, Back and Up are unavailable.
  const root = createSftpNavState('/')
  assert.equal(sftpGoBack(root).path, null)
  assert.equal(sftpGoUp(root).path, null)
})

test('Per-session SFTP views keep path, history, selection and scroll independently', () => {
  let store = {}
  store = saveSftpSessionView(store, 'host-a', {
    path: '/etc/nginx',
    history: ['/', '/etc'],
    selected: ['/etc/nginx/nginx.conf'],
    scrollTop: 120
  })
  store = saveSftpSessionView(store, 'host-b', {
    path: '/var/log',
    history: ['/'],
    selected: [],
    scrollTop: 0
  })
  const a = restoreSftpSessionView(store, 'host-a')
  assert.equal(a.path, '/etc/nginx')
  assert.deepEqual(a.history, ['/', '/etc'])
  assert.deepEqual(a.selected, ['/etc/nginx/nginx.conf'])
  assert.equal(a.scrollTop, 120)
  const b = restoreSftpSessionView(store, 'host-b')
  assert.equal(b.path, '/var/log')
  // Restoring a copy does not mutate the stored view.
  a.selected.push('/etc/nginx/conf.d')
  assert.deepEqual(store['host-a'].selected, ['/etc/nginx/nginx.conf'])
  // Unknown session falls back to the given path.
  const fresh = restoreSftpSessionView(store, 'host-c', '/home')
  assert.deepEqual(fresh, createSftpSessionView('/home'))
})

test('manually connecting a pending pane starts at its own home or saved path, never the previous host', () => {
  const a = { id: 'a', listing: { path: '/private-a' } }
  const views = { a: createSftpSessionView('/previous-a') }
  assert.equal(sftpSessionReadPath('a', a, views), '/private-a')
  assert.equal(sftpSessionReadPath('b', a, views), undefined)
  assert.equal(sftpSessionReadPath('b', null, views), undefined)
  const visited = saveSftpSessionView(views, 'b', createSftpSessionView('/own-b'))
  assert.equal(sftpSessionReadPath('b', a, visited), '/own-b')
  assert.equal(sftpSessionReadPath('a', null, visited), '/previous-a')
  assert.equal(sftpSessionReadPath('', a, visited), undefined)
})

test('Selection restore only keeps entries that still exist', () => {
  assert.deepEqual(
    filterExistingSelection(
      ['/etc/a', '/etc/gone', '/etc/b', '/etc/a'],
      ['/etc/a', '/etc/b', '/etc/c']
    ),
    ['/etc/a', '/etc/b']
  )
  assert.deepEqual(filterExistingSelection(['/x'], []), [])
})

test('Scroll memory stores positive positions per directory and ignores invalid values', () => {
  let memory = {}
  memory = rememberScroll(memory, 'remote:a:/etc', 240)
  memory = rememberScroll(memory, 'remote:a:/var', -10)
  memory = rememberScroll(memory, 'remote:a:/tmp', Number.NaN)
  assert.equal(scrollForPath(memory, 'remote:a:/etc'), 240)
  assert.equal(scrollForPath(memory, 'remote:a:/var'), 0)
  assert.equal(scrollForPath(memory, 'remote:a:/tmp'), 0)
  assert.equal(scrollForPath(memory, 'missing'), 0)
  const same = rememberScroll(memory, 'remote:a:/etc', 240.2)
  assert.equal(same, memory)
})

test('Hidden, pending and auto-disconnected SFTP panels never load remote directories', () => {
  // Hidden always wins, even when connected and explicitly allowed.
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: true, pendingOnly: false, connected: true, allowConnect: true }),
    'hidden'
  )
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: true, pendingOnly: true, connected: false, allowConnect: false }),
    'hidden'
  )
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: false, pendingOnly: true, connected: true, allowConnect: true }),
    'pending'
  )
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: false, pendingOnly: false, connected: false, allowConnect: false }),
    'disconnected'
  )
  // Explicit user browsing may connect a disconnected session; an existing connection always loads.
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: false, pendingOnly: false, connected: false, allowConnect: true }),
    null
  )
  assert.equal(
    sftpRemoteLoadBlockReason({ hidden: false, pendingOnly: false, connected: true, allowConnect: false }),
    null
  )
})

test('A late bookmark jump is rejected after cancellation, hiding or a session change', () => {
  const base = { requestSeq: 3, activeSeq: 3, hidden: false, currentSessionId: 's1', requestSessionId: 's1' }
  assert.equal(bookmarkJumpResultIsCurrent(base), true)
  assert.equal(bookmarkJumpResultIsCurrent({ ...base, activeSeq: 4 }), false)
  assert.equal(bookmarkJumpResultIsCurrent({ ...base, hidden: true }), false)
  assert.equal(bookmarkJumpResultIsCurrent({ ...base, currentSessionId: 's2' }), false)
  assert.equal(bookmarkJumpResultIsCurrent({ ...base, requestSessionId: '' }), false)
})

test('a transfer refresh is only for an already listed folder on the same host', () => {
  const start = { sessionId: 'a', path: '/logs', refreshSeq: 2, jumpSeq: 4, readSeq: 7 }
  assert.equal(sftpRefreshResultIsCurrent(start, { ...start }), true)
  assert.equal(sftpRefreshResultIsCurrent(start, { ...start, sessionId: 'b' }), false)
  assert.equal(sftpRefreshResultIsCurrent(start, { ...start, path: '/other' }), false)
  const empty = { ...start, path: undefined }
  assert.equal(sftpRefreshResultIsCurrent(empty, empty), false)
})

test('newer transfers, bookmark jumps and manual reads invalidate even a same-path refresh', () => {
  const start = { sessionId: 'a', path: 'C:/work', refreshSeq: 2, jumpSeq: 4, readSeq: 7 }
  for (const key of ['refreshSeq', 'jumpSeq', 'readSeq']) {
    assert.equal(sftpRefreshResultIsCurrent(start, { ...start, [key]: start[key] + 1 }), false, key)
  }
})

test('cached paths survive a label edit but never follow a changed SSH identity', () => {
  const host = {
    id: 'host', name: 'Demo', type: 'ssh', username: 'demo', host: 'one', port: 22, jumpSessionId: null
  }
  assert.deepEqual([...changedSftpTargets([host], [{ ...host, name: 'Renamed' }])], [])
  for (const patch of [
    { host: 'two' }, { port: 23 }, { username: 'other' }, { jumpSessionId: 'jump' }, { type: 'rdp' }
  ]) {
    assert.deepEqual([...changedSftpTargets([host], [{ ...host, ...patch }])], ['host'])
  }
  assert.deepEqual([...changedSftpTargets([host], [])], ['host'])
})

test('editing or removing a jump host invalidates cached paths through all dependent hops', () => {
  const session = (id, jumpSessionId = null) => ({
    id, jumpSessionId, type: 'ssh', host: id, username: 'demo', port: 22
  })
  const jump = session('jump')
  const rest = [session('host', 'relay'), session('relay', 'jump'), session('other')]
  const expected = new Set(['host', 'jump', 'relay'])
  assert.deepEqual(changedSftpTargets([jump, ...rest], [...rest, { ...jump, host: 'new' }]), expected)
  assert.deepEqual(changedSftpTargets([jump, ...rest], rest), expected)
  assert.deepEqual(changedSftpTargets([jump, ...rest], [...rest, jump]), new Set())
})

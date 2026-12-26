import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UpdateController,
  buildReleasePageUrl,
  isAllowedReleaseUrl,
  sanitizeReleaseNotes
} from './index.ts'

class FakeUpdater {
  constructor(events) {
    this.autoDownload = true
    this.autoInstallOnAppQuit = true
    this.listeners = new Map()
    this.events = events
    this.checkCalls = 0
    this.downloadCalls = 0
    this.quitCalls = []
    this.checkImpl = null
    this.downloadImpl = null
    this.quitImpl = null
  }

  on(event, listener) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  emit(event, ...args) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  async checkForUpdates() {
    this.checkCalls += 1
    if (this.checkImpl) return this.checkImpl()
    return null
  }

  async downloadUpdate() {
    this.downloadCalls += 1
    if (this.downloadImpl) return this.downloadImpl()
    return []
  }

  quitAndInstall(isSilent, isForceRunAfter) {
    this.quitCalls.push([isSilent, isForceRunAfter])
    this.events.push(`quitAndInstall:${isSilent}:${isForceRunAfter}`)
    if (this.quitImpl) return this.quitImpl(isSilent, isForceRunAfter)
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness(options = {}) {
  const events = []
  const updater = options.updater === undefined ? new FakeUpdater(events) : options.updater
  const settings = {
    language: 'zh',
    closeAction: 'ask',
    autoCheckUpdates: true,
    autoDownloadUpdates: true,
    ignoredUpdateVersion: null,
    ...(options.settings ?? {})
  }
  let fetchCalls = 0
  const deps = {
    isPackaged: options.isPackaged ?? true,
    portable: options.portable ?? false,
    currentVersion: options.currentVersion ?? '0.1.0',
    owner: options.owner ?? 'acme',
    repo: options.repo ?? 'remote',
    updater: options.updater === null ? null : updater,
    getSettings: () => ({ ...settings }),
    updateSettings: (patch) => {
      Object.assign(settings, patch)
      return { ...settings }
    },
    setQuitting: (value) => events.push(`setQuitting:${value}`),
    destroyTray: () => events.push('destroyTray'),
    ensureTray: () => events.push('ensureTray'),
    getCloseAction: () => options.closeAction ?? 'ask',
    fetchLatestRelease: async (owner, repo) => {
      fetchCalls += 1
      if (options.fetchLatestRelease) return options.fetchLatestRelease(owner, repo, fetchCalls)
      return { version: '0.1.0', releaseNotes: null, releaseUrl: null }
    }
  }
  const controller = new UpdateController(deps)
  return {
    controller,
    updater,
    settings,
    events,
    getFetchCalls: () => fetchCalls
  }
}

test('dev mode and placeholder repo return unsupported without network requests', async () => {
  const dev = createHarness({ isPackaged: false })
  assert.equal(dev.controller.getState().mode, 'dev')
  assert.equal(dev.controller.getState().phase, 'unsupported')
  const devState = await dev.controller.checkForUpdates(false)
  assert.equal(devState.phase, 'unsupported')
  assert.equal(dev.updater.checkCalls, 0)
  await assert.rejects(() => dev.controller.downloadUpdate())
  assert.throws(() => dev.controller.installUpdate())
  dev.controller.dispose()

  const unconfigured = { owner: '__GITHUB_OWNER__', repo: '__GITHUB_REPO__' }
  const placeholder = createHarness({ isPackaged: true, ...unconfigured })
  assert.equal(placeholder.controller.getState().phase, 'unsupported')
  const placeholderState = await placeholder.controller.checkForUpdates(false)
  assert.equal(placeholderState.phase, 'unsupported')
  assert.equal(placeholder.updater.checkCalls, 0)
  assert.equal(placeholder.getFetchCalls(), 0)
  placeholder.controller.dispose()

  const portablePlaceholder = createHarness({
    isPackaged: true,
    portable: true,
    ...unconfigured
  })
  const portableState = await portablePlaceholder.controller.checkForUpdates(false)
  assert.equal(portableState.phase, 'unsupported')
  assert.equal(portablePlaceholder.getFetchCalls(), 0)
  portablePlaceholder.controller.dispose()
})

test('portable edition only performs read-only version checks and rejects download/install', async () => {
  const harness = createHarness({
    portable: true,
    fetchLatestRelease: async () => ({
      version: '0.2.0',
      tagName: 'v0.2.0',
      releaseNotes: '<h2>New</h2><p>Fix &amp; more</p>',
      releaseUrl: 'https://evil.example.com/acme/remote/releases/tag/v0.2.0'
    })
  })
  const state = await harness.controller.checkForUpdates(false)
  assert.equal(state.mode, 'portable')
  assert.equal(state.phase, 'available')
  assert.equal(state.availableVersion, '0.2.0')
  assert.ok(state.releaseNotes && !state.releaseNotes.includes('<'))
  assert.ok(state.releaseNotes.includes('Fix & more'))
  // Non-whitelisted URL returned by the API must fall back to the configured repo page.
  assert.equal(state.releaseUrl, buildReleasePageUrl('acme', 'remote', 'v0.2.0'))

  await assert.rejects(() => harness.controller.downloadUpdate())
  assert.throws(() => harness.controller.installUpdate())
  assert.equal(harness.updater.downloadCalls, 0)
  assert.equal(harness.updater.quitCalls.length, 0)
  assert.ok(!harness.events.includes('setQuitting:true'))
  assert.ok(!harness.events.includes('destroyTray'))
  harness.controller.dispose()
})

test('checkForUpdates fallback uses isUpdateAvailable and version comparison', async () => {
  const noUpdate = createHarness({ currentVersion: '0.1.0' })
  noUpdate.updater.checkImpl = async () => ({
    isUpdateAvailable: false,
    updateInfo: { version: '0.1.0', releaseNotes: 'same version' }
  })
  const noUpdateState = await noUpdate.controller.checkForUpdates(false)
  assert.equal(noUpdateState.phase, 'not-available')
  assert.equal(noUpdateState.availableVersion, null)
  assert.equal(noUpdateState.error, null)
  noUpdate.controller.dispose()

  const newer = createHarness({ currentVersion: '0.1.0', settings: { autoDownloadUpdates: false } })
  newer.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.2.0', releaseNotes: '<p>new</p>' }
  })
  const newerState = await newer.controller.checkForUpdates(false)
  assert.equal(newerState.phase, 'available')
  assert.equal(newerState.availableVersion, '0.2.0')
  assert.equal(newerState.releaseNotes, 'new')
  newer.controller.dispose()
})

test('checking / downloading / downloaded phases guard against re-entry', async () => {
  const checkDeferred = deferred()
  const checking = createHarness({
    settings: { autoDownloadUpdates: false }
  })
  checking.updater.checkImpl = () => checkDeferred.promise
  const firstCheck = checking.controller.checkForUpdates(false)
  assert.equal(checking.controller.getState().phase, 'checking')
  const secondState = await checking.controller.checkForUpdates(false)
  assert.equal(secondState.phase, 'checking')
  assert.equal(checking.updater.checkCalls, 1)
  checking.updater.emit('update-not-available')
  checkDeferred.resolve(null)
  await firstCheck
  assert.equal(checking.controller.getState().phase, 'not-available')
  assert.equal(checking.updater.checkCalls, 1)
  checking.controller.dispose()

  const downloadDeferred = deferred()
  const downloading = createHarness({ settings: { autoDownloadUpdates: false } })
  assert.equal(downloading.updater.autoDownload, false)
  assert.equal(downloading.updater.autoInstallOnAppQuit, false)
  downloading.updater.downloadImpl = () => downloadDeferred.promise
  downloading.updater.emit('update-available', { version: '0.2.0', releaseNotes: 'notes' })
  assert.equal(downloading.controller.getState().phase, 'available')

  const started = await downloading.controller.downloadUpdate()
  assert.equal(started.phase, 'downloading')
  assert.equal(downloading.updater.downloadCalls, 1)
  downloading.updater.emit('download-progress', {
    percent: 42,
    transferred: 420,
    total: 1000,
    bytesPerSecond: 100
  })

  const reentrantCheck = await downloading.controller.checkForUpdates(false)
  assert.equal(reentrantCheck.phase, 'downloading')
  assert.equal(reentrantCheck.progress?.percent, 42)
  assert.equal(downloading.updater.checkCalls, 0)

  const reentrantDownload = await downloading.controller.downloadUpdate()
  assert.equal(reentrantDownload.phase, 'downloading')
  assert.equal(reentrantDownload.progress?.percent, 42)
  assert.equal(downloading.updater.downloadCalls, 1)

  downloading.updater.emit('update-downloaded', { version: '0.2.0' })
  assert.equal(downloading.controller.getState().phase, 'downloaded')
  assert.equal(downloading.controller.getState().availableVersion, '0.2.0')
  assert.equal(downloading.controller.getState().progress?.percent, 100)

  const downloadedCheck = await downloading.controller.checkForUpdates(false)
  assert.equal(downloadedCheck.phase, 'downloaded')
  assert.equal(downloadedCheck.availableVersion, '0.2.0')
  assert.equal(downloading.updater.checkCalls, 0)

  const downloadedDownload = await downloading.controller.downloadUpdate()
  assert.equal(downloadedDownload.phase, 'downloaded')
  assert.equal(downloading.updater.downloadCalls, 1)

  downloadDeferred.resolve([])
  downloading.controller.dispose()
})

test('ignored version is not auto-downloaded in background but manual check still shows it', async () => {
  const harness = createHarness({
    settings: { autoDownloadUpdates: true, ignoredUpdateVersion: '0.2.0' }
  })
  harness.updater.checkImpl = () => {
    harness.updater.emit('update-available', {
      version: '0.2.0',
      releaseNotes: '<p>bug fixes</p>'
    })
    return null
  }

  const silentState = await harness.controller.checkForUpdates(true)
  assert.equal(silentState.phase, 'available')
  assert.equal(silentState.availableVersion, '0.2.0')
  assert.equal(silentState.releaseNotes, 'bug fixes')
  assert.equal(silentState.silent, true)
  assert.equal(harness.updater.downloadCalls, 0)

  const manualState = await harness.controller.checkForUpdates(false)
  assert.equal(manualState.phase, 'available')
  assert.equal(manualState.availableVersion, '0.2.0')
  assert.equal(manualState.silent, false)
  assert.equal(harness.updater.downloadCalls, 0)

  // A non-ignored version still auto-downloads when the setting is enabled.
  harness.settings.ignoredUpdateVersion = null
  harness.updater.emit('update-available', { version: '0.3.0' })
  assert.equal(harness.controller.getState().phase, 'downloading')
  assert.equal(harness.updater.downloadCalls, 1)
  harness.controller.dispose()
})

test('silent check failures stay quiet; manual check failures switch to error', async () => {
  const harness = createHarness()
  harness.updater.checkImpl = async () => {
    throw new Error('network down')
  }
  const silentState = await harness.controller.checkForUpdates(true)
  assert.equal(silentState.phase, 'idle')
  assert.equal(silentState.error, null)
  assert.equal(silentState.silent, true)

  const manualState = await harness.controller.checkForUpdates(false)
  assert.equal(manualState.phase, 'error')
  assert.equal(manualState.error, 'network down')
  assert.equal(manualState.silent, false)
  harness.controller.dispose()

  const eventHarness = createHarness()
  eventHarness.updater.checkImpl = () => new Promise(() => {})
  void eventHarness.controller.checkForUpdates(true)
  eventHarness.updater.emit('error', new Error('offline silent'))
  assert.equal(eventHarness.controller.getState().phase, 'idle')
  assert.equal(eventHarness.controller.getState().error, null)

  void eventHarness.controller.checkForUpdates(false)
  eventHarness.updater.emit('error', new Error('offline manual'))
  assert.equal(eventHarness.controller.getState().phase, 'error')
  assert.equal(eventHarness.controller.getState().error, 'offline manual')
  eventHarness.controller.dispose()
})

test('installUpdate runs setQuitting(true) -> destroyTray() -> quitAndInstall(false, true) and rolls back on error', () => {
  const success = createHarness({ settings: { autoDownloadUpdates: false } })
  success.updater.emit('update-available', { version: '0.2.0' })
  success.updater.emit('update-downloaded', { version: '0.2.0' })
  assert.equal(success.controller.getState().phase, 'downloaded')
  success.events.length = 0

  success.controller.installUpdate()
  assert.deepEqual(success.events, [
    'setQuitting:true',
    'destroyTray',
    'quitAndInstall:false:true'
  ])
  assert.deepEqual(success.updater.quitCalls, [[false, true]])
  assert.equal(success.controller.getState().phase, 'installing')
  success.controller.dispose()

  const failing = createHarness({
    settings: { autoDownloadUpdates: false },
    closeAction: 'tray'
  })
  failing.updater.emit('update-available', { version: '0.2.0' })
  failing.updater.emit('update-downloaded', { version: '0.2.0' })
  failing.updater.quitImpl = () => {
    throw new Error('installer failed')
  }
  failing.events.length = 0

  assert.throws(() => failing.controller.installUpdate(), /installer failed/)
  assert.deepEqual(failing.events, [
    'setQuitting:true',
    'destroyTray',
    'quitAndInstall:false:true',
    'setQuitting:false',
    'ensureTray'
  ])
  assert.equal(failing.controller.getState().phase, 'error')
  assert.match(failing.controller.getState().error ?? '', /installer failed/)
  failing.controller.dispose()
})

test('release page URL whitelist rejects other domains, repos, queries and paths', () => {
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases', 'acme', 'remote'),
    true
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/v0.2.0', 'acme', 'remote'),
    true
  )
  assert.equal(
    isAllowedReleaseUrl('https://evil.com/acme/remote/releases', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/other/releases', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases?x=1', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/../../evil', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases-fake', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('http://github.com/acme/remote/releases', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/v1/../../evil', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/v1?x=1', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/v1#frag', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/.', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/..', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl('https://github.com/acme/remote/releases/tag/%2e%2e', 'acme', 'remote'),
    false
  )
  assert.equal(
    isAllowedReleaseUrl(
      'https://github.com/acme/remote/releases/tag/v1%2f..%2fevil',
      'acme',
      'remote'
    ),
    false
  )
  assert.equal(
    isAllowedReleaseUrl(
      'https://github.com/acme/remote/releases/tag/v1%2F..',
      'acme',
      'remote'
    ),
    false
  )
  assert.equal(
    isAllowedReleaseUrl(
      'https://github.com/acme/remote/releases/tag/v1%5c..',
      'acme',
      'remote'
    ),
    false
  )
  assert.equal(
    isAllowedReleaseUrl(
      'https://github.com/__GITHUB_OWNER__/__GITHUB_REPO__/releases',
      '__GITHUB_OWNER__',
      '__GITHUB_REPO__'
    ),
    false
  )
})

test('release notes are converted to truncated plain text', () => {
  const notes = sanitizeReleaseNotes([
    { version: '0.2.0', note: '<h2>Title</h2><script>bad()</script><p>Line &amp; one</p>' }
  ])
  assert.equal(notes, 'Title\nLine & one')
  assert.equal(notes?.includes('<'), false)
  const long = sanitizeReleaseNotes('a'.repeat(5000))
  assert.equal(long?.length, 4000)
})

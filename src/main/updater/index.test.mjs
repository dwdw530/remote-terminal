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

  off(event, listener) {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(
      event,
      list.filter((item) => item !== listener)
    )
    return this
  }

  removeListener(event, listener) {
    return this.off(event, listener)
  }

  listenerCount(event) {
    return (this.listeners.get(event) ?? []).length
  }

  emit(event, ...args) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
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

test('installUpdate runs setQuitting(true) -> destroyTray() -> quitAndInstall(false, true) and rolls back on error', async () => {
  const success = createHarness({ settings: { autoDownloadUpdates: false } })
  success.updater.emit('update-available', { version: '0.2.0' })
  await success.controller.downloadUpdate()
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
  await failing.controller.downloadUpdate()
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

test('same-version revision or older version never enters downloading; unsolicited completion is ignored', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  harness.updater.emit('update-available', { version: '0.5.0+20261230' })
  assert.equal(harness.controller.getState().phase, 'available')
  assert.equal(harness.controller.getState().availableVersion, '0.5.0+20261230')
  assert.equal(harness.updater.downloadCalls, 0)

  // Older candidate must not replace the revision on offer.
  harness.updater.emit('update-available', { version: '0.4.0' })
  assert.equal(harness.controller.getState().phase, 'available')
  assert.equal(harness.controller.getState().availableVersion, '0.5.0+20261230')
  assert.equal(harness.updater.downloadCalls, 0)

  // Unsolicited old completion while available must not create install eligibility.
  harness.updater.emit('update-downloaded', { version: '0.4.0' })
  assert.equal(harness.controller.getState().phase, 'available')
  assert.equal(harness.controller.getState().downloadedVersion, null)
  assert.equal(harness.controller.getInstallCandidateVersion(), null)
  assert.throws(() => harness.controller.installUpdate())
  assert.equal(harness.updater.quitCalls.length, 0)

  for (const bad of ['', '   ', 'abc', null, '0.5.0', 'v0.5.0+20261230']) {
    harness.updater.emit('update-available', { version: bad })
    assert.equal(harness.controller.getState().phase, 'available')
    assert.equal(harness.controller.getState().availableVersion, '0.5.0+20261230')
  }
  assert.equal(harness.updater.downloadCalls, 0)
  harness.controller.dispose()
})

test('0.5.1 auto-downloads once; v prefix accepted; revision stays manual-download only', async () => {
  const newer = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  newer.updater.emit('update-available', { version: 'v0.5.1', releaseNotes: 'fix' })
  assert.equal(newer.controller.getState().phase, 'downloading')
  assert.equal(newer.controller.getState().availableVersion, 'v0.5.1')
  assert.equal(newer.updater.downloadCalls, 1)
  newer.updater.emit('update-downloaded', { version: '0.5.1' })
  assert.equal(newer.controller.getState().phase, 'downloaded')
  assert.equal(newer.controller.getInstallCandidateVersion(), 'v0.5.1')

  // Duplicate completion must not change state or re-download.
  newer.updater.emit('update-downloaded', { version: '0.5.1' })
  assert.equal(newer.updater.downloadCalls, 1)
  assert.equal(newer.controller.getState().phase, 'downloaded')
  newer.controller.dispose()

  const revision = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  revision.updater.emit('update-available', { version: '0.5.0+20261231' })
  assert.equal(revision.controller.getState().phase, 'available')
  assert.equal(revision.controller.getState().availableVersion, '0.5.0+20261231')
  assert.equal(revision.updater.downloadCalls, 0)

  // Manual download is allowed for the revision and can complete.
  await revision.controller.downloadUpdate()
  assert.equal(revision.updater.downloadCalls, 1)
  revision.updater.emit('update-downloaded', { version: '0.5.0+20261231' })
  assert.equal(revision.controller.getState().phase, 'downloaded')
  assert.equal(revision.controller.getInstallCandidateVersion(), '0.5.0+20261231')
  revision.controller.dispose()
})

test('late lower version, mismatched completion and lower replacement candidate are ignored', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  harness.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(harness.controller.getState().phase, 'downloading')

  // Download completion for a different version is ignored.
  harness.updater.emit('update-downloaded', { version: '0.5.0+20261230' })
  assert.equal(harness.controller.getState().phase, 'downloading')
  assert.equal(harness.controller.getState().downloadedVersion, null)

  // Lower candidate cannot replace the valid candidate.
  harness.updater.emit('update-available', { version: '0.4.9' })
  assert.equal(harness.controller.getState().availableVersion, '0.5.1')
  assert.equal(harness.updater.downloadCalls, 1)

  harness.updater.emit('update-downloaded', { version: '0.5.1' })
  assert.equal(harness.controller.getState().phase, 'downloaded')
  assert.equal(harness.controller.getInstallCandidateVersion(), '0.5.1')

  // Late lower completion after download is ignored.
  harness.updater.emit('update-downloaded', { version: '0.4.0' })
  assert.equal(harness.controller.getState().phase, 'downloaded')
  assert.equal(harness.controller.getState().downloadedVersion, '0.5.1')
  harness.controller.dispose()
})

test('check return value and update-available event together start exactly one download', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  harness.updater.checkImpl = () => {
    harness.updater.emit('update-available', { version: '0.5.1' })
    return { isUpdateAvailable: true, updateInfo: { version: '0.5.1' } }
  }
  const state = await harness.controller.checkForUpdates(false)
  assert.equal(state.phase, 'downloading')
  assert.equal(harness.updater.downloadCalls, 1)
  assert.equal(harness.controller.getState().availableVersion, '0.5.1')

  // Duplicate event while downloading is ignored.
  harness.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(harness.updater.downloadCalls, 1)
  harness.controller.dispose()
})

test('ignored version shows manually but never auto-downloads; failure can retry', async () => {
  const ignored = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true, ignoredUpdateVersion: '0.5.1' }
  })
  ignored.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(ignored.controller.getState().phase, 'available')
  assert.equal(ignored.updater.downloadCalls, 0)
  // Duplicate event while available must not re-download or re-emit state churn.
  let states = 0
  ignored.controller.subscribe(() => {
    states += 1
  })
  ignored.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(states, 0)
  assert.equal(ignored.updater.downloadCalls, 0)
  ignored.controller.dispose()

  const retry = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  let fail = true
  let rejectFirst
  const firstDownload = new Promise((_, reject) => {
    rejectFirst = reject
  })
  retry.updater.downloadImpl = async () => {
    if (fail) return firstDownload
    return []
  }
  retry.updater.emit('update-available', { version: '0.5.1' })
  fail = false
  rejectFirst(new Error('network reset'))
  await firstDownload.catch(() => {})
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(retry.controller.getState().phase, 'error')
  assert.equal(retry.updater.downloadCalls, 1)
  assert.equal(retry.controller.getInstallCandidateVersion(), null)

  fail = false
  retry.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(retry.controller.getState().phase, 'downloading')
  assert.equal(retry.updater.downloadCalls, 2)
  retry.updater.emit('update-downloaded', { version: '0.5.1' })
  assert.equal(retry.controller.getState().phase, 'downloaded')
  retry.controller.dispose()
})

test('install fallback restores quit flag and tray when quitAndInstall never exits', async () => {
  const events = []
  const updater = new FakeUpdater(events)
  const settings = {
    language: 'zh',
    closeAction: 'tray',
    autoCheckUpdates: true,
    autoDownloadUpdates: false,
    ignoredUpdateVersion: null
  }
  const controller = new UpdateController({
    isPackaged: true,
    portable: false,
    currentVersion: '0.5.0',
    owner: 'acme',
    repo: 'remote',
    updater,
    getSettings: () => ({ ...settings }),
    updateSettings: (patch) => Object.assign(settings, patch),
    setQuitting: (value) => events.push(`setQuitting:${value}`),
    destroyTray: () => events.push('destroyTray'),
    ensureTray: () => events.push('ensureTray'),
    getCloseAction: () => 'tray',
    installFallbackMs: 20
  })
  updater.emit('update-available', { version: '0.6.0' })
  await controller.downloadUpdate()
  updater.emit('update-downloaded', { version: '0.6.0' })
  events.length = 0
  controller.installUpdate()
  assert.equal(controller.getState().phase, 'installing')
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(controller.getState().phase, 'downloaded')
  assert.equal(controller.getState().error, null)
  assert.deepEqual(events, [
    'setQuitting:true',
    'destroyTray',
    'quitAndInstall:false:true',
    'setQuitting:false',
    'ensureTray'
  ])
  // After fallback recovery, a fresh install attempt is still possible.
  controller.installUpdate()
  assert.equal(updater.quitCalls.length, 2)
  controller.dispose()
})

test('lower returned candidate keeps an already downloaded candidate installable', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  harness.updater.emit('update-available', { version: '0.6.0' })
  await harness.controller.downloadUpdate()
  harness.updater.emit('update-downloaded', { version: '0.6.0' })
  assert.equal(harness.controller.getState().phase, 'downloaded')
  assert.equal(harness.controller.getInstallCandidateVersion(), '0.6.0')

  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.5.1' }
  })
  const state = await harness.controller.checkForUpdates()
  assert.equal(state.phase, 'downloaded')
  assert.equal(state.availableVersion, '0.6.0')
  assert.equal(state.downloadedVersion, '0.6.0')
  assert.equal(harness.controller.getInstallCandidateVersion(), '0.6.0')
  harness.controller.dispose()
})

test('consecutive manual checks keep the higher candidate when the second result returns a lower version', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.6.0', releaseNotes: 'six' }
  })
  const first = await harness.controller.checkForUpdates()
  assert.equal(first.phase, 'available')
  assert.equal(first.availableVersion, '0.6.0')
  assert.equal(first.error, null)
  assert.equal(harness.updater.downloadCalls, 0)

  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.5.1', releaseNotes: 'one' }
  })
  const second = await harness.controller.checkForUpdates()
  // A lower returned candidate must not erase the valid candidate already shown.
  assert.equal(second.phase, 'available')
  assert.equal(second.availableVersion, '0.6.0')
  assert.equal(second.releaseNotes, 'six')
  assert.equal(second.error, null)
  assert.equal(harness.updater.checkCalls, 2)
  assert.equal(harness.updater.downloadCalls, 0)
  assert.equal(harness.controller.getInstallCandidateVersion(), null)
  harness.controller.dispose()
})

test('lower event emitted during a check does not turn its own valid return result into not-available', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  harness.updater.emit('update-available', { version: '0.6.0', releaseNotes: 'six' })
  assert.equal(harness.controller.getState().phase, 'available')

  harness.updater.checkImpl = async () => {
    harness.updater.emit('update-available', { version: '0.5.1', releaseNotes: 'late' })
    return { isUpdateAvailable: true, updateInfo: { version: '0.5.1', releaseNotes: 'late' } }
  }
  const state = await harness.controller.checkForUpdates()
  assert.equal(state.phase, 'available')
  assert.equal(state.availableVersion, '0.6.0')
  assert.equal(harness.updater.checkCalls, 1)
  assert.equal(harness.updater.downloadCalls, 0)
  harness.controller.dispose()

  // The same sequence starting from idle must settle on a real candidate,
  // never checking or not-available.
  const fresh = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  fresh.updater.checkImpl = async () => {
    fresh.updater.emit('update-available', { version: '0.6.0' })
    return { isUpdateAvailable: true, updateInfo: { version: '0.5.1' } }
  }
  const freshState = await fresh.controller.checkForUpdates()
  assert.equal(freshState.phase, 'available')
  assert.equal(freshState.availableVersion, '0.6.0')
  fresh.controller.dispose()
})

test('stale late events during and after a check cannot clear or hang a new check result', async () => {
  // An event-driven stale not-available before the return value arrives.
  const interleaved = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  interleaved.updater.checkImpl = async () => {
    interleaved.updater.emit('update-not-available')
    interleaved.updater.emit('update-available', { version: '0.5.1' })
    interleaved.updater.emit('update-available', { version: '0.6.0' })
    return { isUpdateAvailable: true, updateInfo: { version: '0.6.0' } }
  }
  const interleavedState = await interleaved.controller.checkForUpdates()
  assert.equal(interleavedState.phase, 'available')
  assert.equal(interleavedState.availableVersion, '0.6.0')
  assert.equal(interleaved.updater.downloadCalls, 0)
  interleaved.controller.dispose()

  // A late lower available after the check settled stays ignored.
  const settled = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  settled.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.6.0' }
  })
  await settled.controller.checkForUpdates()
  settled.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.5.1' }
  })
  settled.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(settled.controller.getState().availableVersion, '0.6.0')
  const afterLate = await settled.controller.checkForUpdates()
  assert.equal(afterLate.phase, 'available')
  assert.equal(afterLate.availableVersion, '0.6.0')
  assert.equal(settled.updater.checkCalls, 2)
  settled.controller.dispose()

  // The same lower-return sequence with auto-download enabled stays available
  // for the higher candidate and never downloads the lower version.
  const auto = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true, ignoredUpdateVersion: '0.6.0' }
  })
  auto.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.6.0' }
  })
  await auto.controller.checkForUpdates()
  auto.settings.ignoredUpdateVersion = null
  auto.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.5.1' }
  })
  const autoState = await auto.controller.checkForUpdates()
  assert.equal(autoState.phase, 'available')
  assert.equal(autoState.availableVersion, '0.6.0')
  assert.equal(auto.updater.downloadCalls, 0)
  auto.controller.dispose()
})

test('repeated checks with genuinely no update report not-available and clear candidates', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: false }
  })
  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.6.0' }
  })
  const first = await harness.controller.checkForUpdates()
  assert.equal(first.phase, 'available')
  assert.equal(first.availableVersion, '0.6.0')

  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: false,
    updateInfo: { version: '0.5.0' }
  })
  const second = await harness.controller.checkForUpdates()
  assert.equal(second.phase, 'not-available')
  assert.equal(second.availableVersion, null)
  assert.equal(second.downloadedVersion, null)
  assert.equal(second.error, null)
  assert.equal(harness.updater.downloadCalls, 0)

  // A third check can still find a newer candidate.
  harness.updater.checkImpl = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.6.1' }
  })
  const third = await harness.controller.checkForUpdates()
  assert.equal(third.phase, 'available')
  assert.equal(third.availableVersion, '0.6.1')
  assert.equal(harness.updater.checkCalls, 3)
  harness.controller.dispose()
})

test('dispose removes only this controller listeners and timers; late callbacks are ignored', async () => {
  const harness = createHarness({
    currentVersion: '0.5.0',
    settings: { autoDownloadUpdates: true }
  })
  const external = () => {}
  harness.updater.on('update-available', external)
  const before = harness.updater.listenerCount('update-available')
  assert.ok(before >= 2)

  const pending = deferred()
  harness.updater.downloadImpl = () => pending.promise
  harness.updater.emit('update-available', { version: '0.5.1' })
  assert.equal(harness.controller.getState().phase, 'downloading')

  harness.controller.dispose()
  assert.equal(harness.updater.listenerCount('update-available'), 1)
  assert.equal(harness.updater.listeners.get('update-available')[0], external)
  assert.equal(harness.updater.listenerCount('update-downloaded'), 0)

  pending.resolve([])
  await Promise.resolve()
  // Late events after dispose do not mutate state.
  harness.updater.emit('update-downloaded', { version: '0.5.1' })
  assert.equal(harness.controller.getState().phase, 'downloading')
  assert.equal(await harness.controller.checkForUpdates(false).then((s) => s.phase), 'downloading')
  assert.equal(harness.updater.checkCalls, 0)
})

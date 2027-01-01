import { once } from 'node:events'
import ssh2 from 'ssh2'
import { SshPool } from '../ssh/pool.ts'
import { SftpConnectionManager } from './connection.ts'

const { Server, utils } = ssh2
const hostKey = utils.generateKeyPairSync('ed25519').private

const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
const S_IFIFO = 0o010000

export function compareFile(size, mtime, extra = {}) {
  return { kind: 'file', size, mtime, ...extra }
}
export function compareDir(entries = [], extra = {}) {
  const list = Array.isArray(entries)
    ? entries
    : Object.entries(entries).map(([name, node]) => ({ name, node }))
  return { kind: 'directory', entries: list, ...extra }
}
export function compareSymlink(extra = {}) {
  return { kind: 'symlink', ...extra }
}
export function compareSpecial(extra = {}) {
  return { kind: 'special', ...extra }
}

function normalizePath(input) {
  let raw = String(input ?? '/')
  if (!raw.startsWith('/')) raw = `/${raw}`
  const parts = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return parts.length ? `/${parts.join('/')}` : '/'
}

function lookup(root, targetPath) {
  const normalized = normalizePath(targetPath)
  if (normalized === '/') return root
  const segments = normalized.split('/').filter(Boolean)
  let node = root
  for (const segment of segments) {
    if (!node || node.kind !== 'directory' || !Array.isArray(node.entries)) return null
    const entry = node.entries.find((item) => item.name === segment)
    if (!entry) return null
    node = entry.node
  }
  return node
}

function attrsFor(node, strip = []) {
  const attrs = {}
  const typeBits =
    node.kind === 'directory'
      ? S_IFDIR | 0o755
      : node.kind === 'file'
        ? S_IFREG | 0o644
        : node.kind === 'symlink'
          ? S_IFLNK | 0o777
          : S_IFIFO | 0o644
  if (!node.omitMode && !strip.includes('mode')) attrs.mode = node.rawMode ?? typeBits
  if (node.kind === 'file' && typeof node.size === 'number' && !strip.includes('size')) {
    attrs.size = node.size
  }
  if (typeof node.mtime === 'number' && !strip.includes('mtime')) {
    attrs.atime = node.mtime
    attrs.mtime = node.mtime
  }
  if (node.attrsExtra && typeof node.attrsExtra === 'object') {
    Object.assign(attrs, node.attrsExtra)
  }
  return attrs
}

/**
 * Loopback-only SSH/SFTP server backed by an in-memory synthetic tree. It
 * records every request so tests can prove zero content/link-target access and
 * zero extra connections. Gates and fail maps simulate stalls and failures.
 */
export async function createCompareFixture(t, options = {}) {
  const clients = new Set()
  const handles = new Map()
  let handleSeq = 0
  let sftpChannels = 0
  let connections = 0

  const stats = {
    opendir: [],
    readdir: [],
    lstat: [],
    stat: [],
    realpath: [],
    open: [],
    read: [],
    close: [],
    handlesActive: 0
  }
  const gates = {
    opendir: new Map(),
    readdir: new Map(),
    lstat: new Map(),
    realpath: new Map()
  }
  const fail = {
    opendir: new Map(),
    readdir: new Map(),
    lstat: new Map(),
    realpath: new Map()
  }
  const hooks = {
    onOpendir: null,
    onReaddir: null,
    onLstat: null,
    onRealpath: null,
    onClose: null
  }

  async function applyGate(kind, key) {
    const gate = gates[kind].get(key) ?? (key.includes('#') ? gates[kind].get(key.split('#')[0]) : null)
    if (gate) await gate
  }

  const tree = compareDir(
    options.entries ??
      [
        {
          name: 'root',
          node: compareDir([
            { name: 'alpha.txt', node: compareFile(10, 1000) },
            { name: 'beta.txt', node: compareFile(20, 2000) }
          ])
        }
      ]
  )

  function closeAllHandles() {
    handles.clear()
    stats.handlesActive = 0
  }

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    connections += 1
    clients.add(client)
    client.on('close', () => {
      clients.delete(client)
      closeAllHandles()
    })
    client.on('error', () => {})
    client.on('authentication', (ctx) => ctx.accept())
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp, reject) => {
          if (options.rejectSftp) return reject()
          sftpChannels += 1
          const sftp = acceptSftp()
          const safeStatus = (id, code) => {
            try {
              sftp.status(id, code)
            } catch {
              // Connection may already be closed.
            }
          }
          const safeAttrs = (id, attrs) => {
            try {
              sftp.attrs(id, attrs)
            } catch {
              // Connection may already be closed.
            }
          }
          const safeName = (id, list) => {
            try {
              sftp.name(id, list)
            } catch {
              // Connection may already be closed.
            }
          }
          const safeHandle = (id, handle) => {
            try {
              sftp.handle(id, handle)
            } catch {
              // Connection may already be closed.
            }
          }

          sftp.on('REALPATH', async (id, path) => {
            const normalized = normalizePath(path)
            stats.realpath.push(normalized)
            hooks.onRealpath?.(normalized, tree)
            if (fail.realpath.has(normalized)) return safeStatus(id, fail.realpath.get(normalized))
            try {
              await applyGate('realpath', normalized)
            } catch {
              return
            }
            const node = lookup(tree, normalized)
            if (!node) return safeStatus(id, 2)
            const real = typeof node.realpathOverride === 'string' ? node.realpathOverride : normalized
            safeName(id, [{ filename: real, longname: real, attrs: {} }])
          })

          sftp.on('LSTAT', async (id, path) => {
            const normalized = normalizePath(path)
            stats.lstat.push(normalized)
            hooks.onLstat?.(normalized, tree)
            if (fail.lstat.has(normalized)) return safeStatus(id, fail.lstat.get(normalized))
            try {
              await applyGate('lstat', normalized)
            } catch {
              return
            }
            const node = lookup(tree, normalized)
            if (!node) return safeStatus(id, 2)
            safeAttrs(id, attrsFor(node, node.lstatStrip ?? []))
          })

          sftp.on('STAT', async (id, path) => {
            const normalized = normalizePath(path)
            stats.stat.push(normalized)
            const node = lookup(tree, normalized)
            if (!node) return safeStatus(id, 2)
            safeAttrs(id, attrsFor(node))
          })

          sftp.on('OPENDIR', async (id, path) => {
            const normalized = normalizePath(path)
            stats.opendir.push(normalized)
            hooks.onOpendir?.(normalized, tree)
            if (fail.opendir.has(normalized)) return safeStatus(id, fail.opendir.get(normalized))
            try {
              await applyGate('opendir', normalized)
            } catch {
              return
            }
            const node = lookup(tree, normalized)
            if (!node) return safeStatus(id, 2)
            if (node.kind !== 'directory') return safeStatus(id, 4)
            const handle = Buffer.from(`h${++handleSeq}`)
            handles.set(handle.toString(), {
              path: normalized,
              node,
              batch: 0
            })
            stats.handlesActive = handles.size
            safeHandle(id, handle)
          })

          sftp.on('READDIR', async (id, handle) => {
            const key = handle.toString()
            const entry = handles.get(key)
            if (!entry) return safeStatus(id, 4)
            const batchIndex = entry.batch
            stats.readdir.push(`${entry.path}#${batchIndex}`)
            const batchKey = `${entry.path}#${batchIndex}`
            if (fail.readdir.has(batchKey)) return safeStatus(id, fail.readdir.get(batchKey))
            if (fail.readdir.has(entry.path)) return safeStatus(id, fail.readdir.get(entry.path))
            const node = lookup(tree, entry.path) ?? entry.node
            if (node.kind !== 'directory') return safeStatus(id, 4)
            let batch
            if (Array.isArray(node.batches)) {
              batch = node.batches[batchIndex]
            } else {
              batch =
                batchIndex === 0
                  ? (node.entries ?? []).map((item) => ({
                      filename: item.name,
                      attrs: attrsFor(item.node, item.node.readdirStrip ?? [])
                    }))
                  : undefined
            }
            if (node.includeDots && batchIndex === 0) {
              batch = [
                { filename: '.', attrs: attrsFor(node) },
                { filename: '..', attrs: attrsFor(node) },
                ...(batch ?? [])
              ]
            }
            // Hooks observe after the batch snapshot is built, so they can
            // emulate a directory being replaced after listing but before descent.
            hooks.onReaddir?.(entry.path, batchIndex, tree, entry.node)
            try {
              await applyGate('readdir', batchKey)
            } catch {
              return
            }
            if (!handles.has(key)) {
              // The client closed the handle while the batch was stalled.
              return safeStatus(id, 4)
            }
            entry.batch += 1
            if (!batch) return safeStatus(id, 1)
            safeName(id, batch.map((item) => ({ ...item, longname: item.filename })))
          })

          sftp.on('CLOSE', (id, handle) => {
            const key = handle.toString()
            stats.close.push(key)
            handles.delete(key)
            stats.handlesActive = handles.size
            hooks.onClose?.(key)
            safeStatus(id, 0)
          })

          sftp.on('OPEN', (id, path) => {
            stats.open.push(normalizePath(path))
            safeStatus(id, 4)
          })
          sftp.on('READ', (id) => {
            stats.read.push(id)
            safeStatus(id, 4)
          })
          sftp.on('FSTAT', (id) => safeStatus(id, 4))
          sftp.on('ERROR', () => {})
        })
      })
    })
  })

  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const record = {
    id: 'compare-session',
    name: 'Compare Loopback',
    type: 'ssh',
    host: '127.0.0.1',
    port: server.address().port,
    username: 'tester',
    authType: 'password',
    keyPath: null,
    jumpSessionId: null,
    proxyType: 'none'
  }
  let currentRecord = record
  const pool = new SshPool({
    getSessionWithSecret: async () => ({ record: currentRecord, password: 'test-only', proxyPassword: null }),
    listSessions: () => [currentRecord],
    getKnownHost: () => null,
    saveKnownHost: () => {}
  })
  pool.on('hostkey', ({ requestId }) => pool.confirmHostKey(requestId, true))
  const connection = new SftpConnectionManager(pool)

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    connection.closeAll()
    pool.disconnectAll()
    for (const client of clients) client.end()
    await new Promise((resolve) => server.close(resolve))
  }
  if (t?.after) t.after(close)

  const markBrowsed = async (sessionId, rootPath) => {
    await connection.listDirectory(sessionId, false, async () => ({
      path: rootPath,
      parent: rootPath === '/' ? null : '/',
      entries: []
    }))
  }

  return {
    pool,
    connection,
    sessionId: record.id,
    record,
    setRecord: (next) => {
      currentRecord = next
    },
    tree,
    lookup: (path) => lookup(tree, path),
    stats,
    gates,
    fail,
    hooks,
    connections: () => connections,
    sftpChannels: () => sftpChannels,
    markBrowsed,
    close
  }
}

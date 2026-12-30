import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  expectedArtifacts,
  installArtifacts,
  validateArtifacts
} from './verify-build-artifacts.mjs'

function sha512(buf) {
  return createHash('sha512').update(buf).digest('base64')
}

async function makeTemp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-artifacts-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeBuild(dir, version, options = {}) {
  const names = expectedArtifacts(version)
  const portable = options.portable ?? Buffer.from('MZ-portable-body')
  const setup = options.setup ?? Buffer.from('MZ-setup-body')
  if (!options.missing?.includes('portable')) {
    await fs.writeFile(path.join(dir, names.portable), portable)
  }
  if (!options.missing?.includes('setup')) {
    await fs.writeFile(path.join(dir, names.setup), setup)
  }
  if (!options.missing?.includes('latest')) {
    const hash = options.sha512 ?? sha512(setup)
    const size = options.size ?? setup.length
    const url = (options.url ?? names.setup).replace(/ /g, '-')
    const yml = [
      `version: ${options.version ?? version}`,
      'files:',
      `  - url: ${url}`,
      `    sha512: ${hash}`,
      `    size: ${size}`,
      `path: ${url}`,
      `sha512: ${hash}`,
      "releaseDate: '2026-12-30T00:00:00.000Z'"
    ].join('\n')
    await fs.writeFile(path.join(dir, names.latest), yml)
  }
  return names
}

test('expected artifact names come from the package version', () => {
  const names = expectedArtifacts('0.5.0')
  assert.equal(names.portable, 'Remote Terminal-0.5.0-x64-portable.exe')
  assert.equal(names.setup, 'Remote Terminal-0.5.0-x64-setup.exe')
  assert.equal(names.latest, 'latest.yml')
  assert.throws(() => expectedArtifacts(''), /无效的版本号/)
  assert.throws(() => expectedArtifacts('latest'), /无效的版本号/)
})

test('validateArtifacts accepts a complete consistent trio', async (t) => {
  const dir = await makeTemp(t)
  await writeBuild(dir, '0.5.0')
  const report = await validateArtifacts({ sourceDir: dir, version: '0.5.0' })
  assert.equal(report.version, '0.5.0')
  assert.equal(report.files.setup.sha512, sha512(Buffer.from('MZ-setup-body')))
  assert.equal(report.files.portable.size, Buffer.byteLength('MZ-portable-body'))
})

test('validateArtifacts rejects missing pieces, mismatched checksums/sizes/version and bad exe', async (t) => {
  const missingPortable = await makeTemp(t)
  await writeBuild(missingPortable, '0.5.0', { missing: ['portable'] })
  await assert.rejects(
    validateArtifacts({ sourceDir: missingPortable, version: '0.5.0' }),
    /缺少 便携版/
  )

  const missingSetup = await makeTemp(t)
  await writeBuild(missingSetup, '0.5.0', { missing: ['setup'] })
  await assert.rejects(
    validateArtifacts({ sourceDir: missingSetup, version: '0.5.0' }),
    /缺少 安装包/
  )

  const missingLatest = await makeTemp(t)
  await writeBuild(missingLatest, '0.5.0', { missing: ['latest'] })
  await assert.rejects(
    validateArtifacts({ sourceDir: missingLatest, version: '0.5.0' }),
    /缺少 更新元数据/
  )

  const badHash = await makeTemp(t)
  await writeBuild(badHash, '0.5.0', { sha512: 'wrong-hash' })
  await assert.rejects(
    validateArtifacts({ sourceDir: badHash, version: '0.5.0' }),
    /SHA-512/
  )

  const badSize = await makeTemp(t)
  await writeBuild(badSize, '0.5.0', { size: 999 })
  await assert.rejects(
    validateArtifacts({ sourceDir: badSize, version: '0.5.0' }),
    /大小不一致/
  )

  const badVersion = await makeTemp(t)
  await writeBuild(badVersion, '0.5.0', { version: '0.4.0' })
  await assert.rejects(
    validateArtifacts({ sourceDir: badVersion, version: '0.5.0' }),
    /版本不一致/
  )

  const badExe = await makeTemp(t)
  await writeBuild(badExe, '0.5.0', { portable: Buffer.from('not-an-exe') })
  await assert.rejects(
    validateArtifacts({ sourceDir: badExe, version: '0.5.0' }),
    /不是有效的 Windows 可执行文件/
  )
})

test('incomplete, ambiguous or malformed update metadata never replaces the previous package', async (t) => {
  const version = '0.5.0'
  const sourceDir = await makeTemp(t)
  const destDir = await makeTemp(t)
  const names = await writeBuild(sourceDir, version)
  const latest = path.join(sourceDir, names.latest)
  const valid = await fs.readFile(latest, 'utf8')
  for (const name of Object.values(names)) await fs.writeFile(path.join(destDir, name), 'previous')
  for (const invalid of [
    valid.split('path:')[0],
    valid.replace(/^sha512: .*$/m, ''),
    valid.replace(/^path: .*$/m, 'path: other.exe'),
    valid.replace('files:', 'other:'),
    valid.replace('files:', 'files:\n  - url: other.exe'),
    'version: 0.4.0\n' + valid,
    valid + '\ninvalid: ['
  ]) {
    await fs.writeFile(latest, invalid)
    await assert.rejects(installArtifacts({ sourceDir, destDir, version }), /latest\.yml/)
    assert.deepEqual((await fs.readdir(destDir)).sort(), Object.values(names).sort())
    for (const name of Object.values(names)) {
      assert.equal(await fs.readFile(path.join(destDir, name), 'utf8'), 'previous')
    }
  }
})

test('installArtifacts replaces only the trio and keeps unrelated files', async (t) => {
  const source = await makeTemp(t)
  const dest = await makeTemp(t)
  const names = await writeBuild(source, '0.5.0')
  await fs.writeFile(path.join(dest, 'user-note.txt'), 'keep me')
  await fs.writeFile(path.join(dest, names.portable), 'MZ-old-portable')
  await fs.writeFile(path.join(dest, names.setup), 'MZ-old-setup')
  await fs.writeFile(path.join(dest, names.latest), 'old latest')

  const report = await installArtifacts({ sourceDir: source, destDir: dest, version: '0.5.0' })
  assert.equal(report.version, '0.5.0')
  assert.equal(await fs.readFile(path.join(dest, 'user-note.txt'), 'utf8'), 'keep me')
  assert.equal(await fs.readFile(path.join(dest, names.portable), 'utf8'), 'MZ-portable-body')
  assert.equal(await fs.readFile(path.join(dest, names.setup), 'utf8'), 'MZ-setup-body')
  const latest = await fs.readFile(path.join(dest, names.latest), 'utf8')
  assert.match(latest, /version: 0\.5\.0/)
  const leftovers = (await fs.readdir(dest)).filter((name) => name.startsWith('.rt-'))
  assert.deepEqual(leftovers, [])
})

test('a busy destination or a corrupt or partial copy fails before replacing any old file', async (t) => {
  const sourceDir = await makeTemp(t)
  const destDir = await makeTemp(t)
  const version = '0.5.0'
  const names = await writeBuild(sourceDir, version)
  for (const name of Object.values(names)) await fs.writeFile(path.join(destDir, name), 'previous')
  for (const fault of ['stat', 'partial', 'portable', 'setup', 'latest']) {
    let renames = 0
    const io = {
      ...fs,
      mkdir: (dir) => fs.mkdir(dir, { recursive: true }),
      stat: (file) => {
        if (fault === 'stat' && file.endsWith(names.setup)) {
          throw Object.assign(new Error('busy destination'), { code: 'EBUSY' })
        }
        return fs.stat(file)
      },
      copyFile: async (from, to) => {
        if (fault === 'partial') {
          await fs.writeFile(to, 'partial')
          throw new Error('partial copy')
        }
        if (path.basename(from) === names[fault]) {
          const data = await fs.readFile(from)
          data[data.length - 1] ^= 1
          return fs.writeFile(to, data)
        }
        return fs.copyFile(from, to)
      },
      rename: async (from, to) => {
        renames += 1
        return fs.rename(from, to)
      }
    }
    await assert.rejects(installArtifacts({ sourceDir, destDir, version }, io),
      /busy destination|partial copy|暂存文件校验失败/)
    assert.equal(renames, 0)
    assert.deepEqual((await fs.readdir(destDir)).sort(), Object.values(names).sort())
    for (const name of Object.values(names)) {
      assert.equal(await fs.readFile(path.join(destDir, name), 'utf8'), 'previous')
    }
  }
})

test('a failed rollback reports the surviving backup and still restores the other files', async (t) => {
  const sourceDir = await makeTemp(t)
  const destDir = await makeTemp(t)
  const version = '0.5.0'
  const names = await writeBuild(sourceDir, version)
  for (const name of Object.values(names)) await fs.writeFile(path.join(destDir, name), 'previous')
  const io = {
    ...fs,
    mkdir: (dir) => fs.mkdir(dir, { recursive: true }),
    rename: async (from, to) => {
      if (path.basename(from).startsWith('.rt-stage-') && to.endsWith(names.setup)) throw new Error('move failed')
      if (path.basename(from).startsWith('.rt-backup-') && to.endsWith(names.portable)) throw new Error('locked')
      return fs.rename(from, to)
    }
  }
  await assert.rejects(installArtifacts({ sourceDir, destDir, version }, io),
    /move failed.*回滚未完成[\s\S]*\.rt-backup-.*portable\.exe.*locked/)
  const [backup] = (await fs.readdir(destDir)).filter((name) => name.startsWith('.rt-backup-'))
  assert.equal(await fs.readFile(path.join(destDir, backup), 'utf8'), 'previous')
  assert.equal(await fs.readFile(path.join(destDir, names.setup), 'utf8'), 'previous')
  assert.equal(await fs.readFile(path.join(destDir, names.latest), 'utf8'), 'previous')
})

test('failed validation or replacement preserves the previous trio and unrelated files', async (t) => {
  const source = await makeTemp(t)
  const dest = await makeTemp(t)
  const names = await writeBuild(source, '0.5.0')
  await fs.writeFile(path.join(dest, 'unrelated.txt'), 'mine')
  await fs.writeFile(path.join(dest, names.portable), 'MZ-previous-portable')
  await fs.writeFile(path.join(dest, names.setup), 'MZ-previous-setup')
  await fs.writeFile(path.join(dest, names.latest), 'previous latest')

  // Missing artifact: nothing in dest may change.
  const brokenSource = await makeTemp(t)
  await writeBuild(brokenSource, '0.5.0', { missing: ['setup'] })
  await assert.rejects(
    installArtifacts({ sourceDir: brokenSource, destDir: dest, version: '0.5.0' }),
    /缺少 安装包/
  )
  assert.equal(await fs.readFile(path.join(dest, names.portable), 'utf8'), 'MZ-previous-portable')
  assert.equal(await fs.readFile(path.join(dest, names.setup), 'utf8'), 'MZ-previous-setup')
  assert.equal(await fs.readFile(path.join(dest, names.latest), 'utf8'), 'previous latest')

  // Failure while placing the second file rolls the first back.
  let renameCalls = 0
  const io = {
    stat: (p) => fs.stat(p),
    readFile: (p, enc) => fs.readFile(p, enc),
    copyFile: (a, b) => fs.copyFile(a, b),
    mkdir: (p) => fs.mkdir(p, { recursive: true }),
    rm: (p) => fs.rm(p, { force: true }),
    rename: async (a, b) => {
      renameCalls += 1
      // Call 1 backs up portable, 2 places portable, 3 backs up setup, 4 places setup.
      if (renameCalls === 4) throw new Error('simulated move failure')
      return fs.rename(a, b)
    }
  }
  await assert.rejects(
    installArtifacts({ sourceDir: source, destDir: dest, version: '0.5.0' }, io),
    /simulated move failure/
  )
  assert.equal(await fs.readFile(path.join(dest, names.portable), 'utf8'), 'MZ-previous-portable')
  assert.equal(await fs.readFile(path.join(dest, names.setup), 'utf8'), 'MZ-previous-setup')
  assert.equal(await fs.readFile(path.join(dest, names.latest), 'utf8'), 'previous latest')
  assert.equal(await fs.readFile(path.join(dest, 'unrelated.txt'), 'utf8'), 'mine')
  const leftovers = (await fs.readdir(dest)).filter((name) => name.startsWith('.rt-'))
  assert.deepEqual(leftovers, [])
})

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'

export function expectedArtifacts(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`无效的版本号：${String(version)}`)
  }
  return {
    portable: `Remote Terminal-${version}-x64-portable.exe`,
    setup: `Remote Terminal-${version}-x64-setup.exe`,
    latest: 'latest.yml'
  }
}

function sanitizeUrlName(name) {
  return name.replace(/ /g, '-')
}

function parseLatestYml(text) {
  let parsed
  try {
    // Use the same YAML parser as electron-updater, including its duplicate key checks.
    parsed = load(text)
  } catch (cause) {
    throw new Error('latest.yml 格式错误，请重新构建', { cause })
  }
  // The local Windows x64 build publishes a single NSIS update target. The
  // portable executable must not be picked up by the automatic updater.
  if (!Array.isArray(parsed?.files) || parsed.files.length !== 1 || !parsed.files[0]?.url) {
    throw new Error('latest.yml 必须包含且仅包含一个安装包条目')
  }
  return parsed
}

async function readHead(filePath, length = 2) {
  const handle = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function sha512Base64(filePath) {
  const hash = createHash('sha512')
  const handle = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, position)
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
      position += bytesRead
    }
    return hash.digest('base64')
  } finally {
    await handle.close()
  }
}

async function regularFileSize(filePath, label) {
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    throw new Error(`缺少 ${label}：${path.basename(filePath)}`)
  }
  if (!stat.isFile()) throw new Error(`${label}不是普通文件：${path.basename(filePath)}`)
  if (stat.size <= 0) throw new Error(`${label}为空：${path.basename(filePath)}`)
  return stat.size
}

/**
 * Validates that this build produced the complete trio for the given version
 * and that latest.yml matches the setup executable's SHA-512 and size.
 */
export async function validateArtifacts({ sourceDir, version }) {
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) throw new Error('缺少构建产物目录')
  const names = expectedArtifacts(version)
  const portablePath = path.join(sourceDir, names.portable)
  const setupPath = path.join(sourceDir, names.setup)
  const latestPath = path.join(sourceDir, names.latest)

  const portableSize = await regularFileSize(portablePath, '便携版')
  const setupSize = await regularFileSize(setupPath, '安装包')
  const latestSize = await regularFileSize(latestPath, '更新元数据')
  for (const [label, filePath] of [['便携版', portablePath], ['安装包', setupPath]]) {
    const head = await readHead(filePath, 2)
    if (head.length < 2 || head[0] !== 0x4d || head[1] !== 0x5a) {
      throw new Error(`${label}不是有效的 Windows 可执行文件：${path.basename(filePath)}`)
    }
  }

  const latestBytes = await fs.readFile(latestPath)
  const parsed = parseLatestYml(latestBytes.toString('utf8'))
  if (parsed.version !== version) {
    throw new Error(`latest.yml 版本不一致：期望 ${version}，实际 ${parsed.version ?? '缺失'}`)
  }
  const setupUrl = sanitizeUrlName(names.setup)
  const [fileEntry] = parsed.files
  if (fileEntry.url !== setupUrl && fileEntry.url !== names.setup) {
    throw new Error(`latest.yml 缺少安装包条目：${setupUrl}`)
  }
  const setupHash = await sha512Base64(setupPath)
  if (fileEntry.sha512 !== setupHash) {
    throw new Error('latest.yml 中安装包 SHA-512 与实际文件不一致')
  }
  if (fileEntry.size !== setupSize) {
    throw new Error(`latest.yml 中安装包大小不一致：期望 ${setupSize}，实际 ${fileEntry.size}`)
  }
  const topPath = parsed.path
  if (topPath !== fileEntry.url) {
    throw new Error('latest.yml 顶层 path 缺失或与安装包条目不一致')
  }
  if (parsed.sha512 !== setupHash) {
    throw new Error('latest.yml 顶层 SHA-512 缺失或与实际安装包不一致')
  }

  return {
    version,
    names,
    files: {
      portable: { name: names.portable, size: portableSize, sha512: await sha512Base64(portablePath) },
      setup: { name: names.setup, size: setupSize, sha512: setupHash },
      latest: { name: names.latest, size: latestSize, sha512: createHash('sha512').update(latestBytes).digest('base64') }
    }
  }
}

function defaultIo() {
  return {
    stat: (p) => fs.lstat(p),
    copyFile: (a, b) => fs.copyFile(a, b),
    rename: (a, b) => fs.rename(a, b),
    rm: (p) => fs.rm(p, { force: true }),
    mkdir: (p) => fs.mkdir(p, { recursive: true })
  }
}

/**
 * Replaces only the three fixed artifacts in destDir after full validation.
 * Verify the staged copies before replacing anything. If rollback is blocked,
 * leave the original backups in place and report their paths.
 */
export async function installArtifacts({ sourceDir, destDir, version }, io = defaultIo()) {
  const report = await validateArtifacts({ sourceDir, version })
  await io.mkdir(destDir)
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const staged = []
  const backups = []
  const placed = []
  try {
    for (const { name, sha512 } of Object.values(report.files)) {
      const src = path.join(sourceDir, name)
      const stage = path.join(destDir, `.rt-stage-${suffix}-${name}`)
      const final = path.join(destDir, name)
      let hasExisting = true
      try {
        const stat = await io.stat(final)
        if (!stat.isFile()) throw new Error(`目标不是普通文件：${final}`)
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        hasExisting = false
      }
      staged.push({ name, stage, final, hasExisting })
      await io.copyFile(src, stage)
      if (await sha512Base64(stage) !== sha512) throw new Error(`暂存文件校验失败：${name}`)
    }
    for (const entry of staged) {
      if (entry.hasExisting) {
        const backup = path.join(destDir, `.rt-backup-${suffix}-${entry.name}`)
        await io.rename(entry.final, backup)
        backups.push({ backup, final: entry.final })
      }
      await io.rename(entry.stage, entry.final)
      if (!entry.hasExisting) placed.push(entry.final)
    }
    for (const { backup } of backups) {
      try {
        await io.rm(backup)
      } catch {
        // Leftover backup files are harmless; the new set is already in place.
      }
    }
    return report
  } catch (err) {
    const recovery = []
    for (const finalPath of placed) {
      try {
        await io.rm(finalPath)
      } catch (failure) {
        recovery.push(`无法撤回新文件 ${finalPath}（${failure.message}）`)
      }
    }
    for (const { backup, final } of backups) {
      try {
        await io.rename(backup, final)
      } catch (failure) {
        recovery.push(`请从 ${backup} 恢复 ${final}（${failure.message}）`)
      }
    }
    for (const entry of staged) {
      try {
        await io.rm(entry.stage)
      } catch {
        // Best-effort cleanup of our staging files only.
      }
    }
    if (recovery.length) {
      throw new Error(`${err.message}。回滚未完成。\n${recovery.join('\n')}`, { cause: err })
    }
    throw err
  }
}

async function readPackageVersion() {
  const pkgPath = path.resolve(process.cwd(), 'package.json')
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
  if (!pkg.version) throw new Error('package.json 缺少 version')
  return String(pkg.version)
}

async function main() {
  const args = process.argv.slice(2)
  const getArg = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 ? args[idx + 1] : null
  }
  const sourceDir = getArg('--source')
  const destDir = getArg('--dest')
  const versionArg = getArg('--version')
  if (!sourceDir || !destDir) {
    throw new Error('用法：verify-build-artifacts.mjs --source <目录> --dest <目录> [--version x.y.z]')
  }
  const version = versionArg || (await readPackageVersion())
  const report = await installArtifacts({ sourceDir, destDir, version })
  console.log(`[artifacts] 已校验并替换 ${version} 三件套：${report.names.portable}, ${report.names.setup}, ${report.names.latest}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[artifacts] 失败：${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}

export { parseLatestYml }

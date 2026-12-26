import { app, dialog } from 'electron'
import fs from 'fs'
import path from 'path'
import type { SftpEntry, SftpListing, SftpPickPathsInput } from '@shared/types'
import { compareEntries } from './paths'

function toEntry(dir: string, dirent: fs.Dirent): SftpEntry | null {
  const fullPath = path.join(dir, dirent.name)
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(fullPath)
  } catch {
    return null
  }
  const isSymlink = stat.isSymbolicLink()
  let isDirectory = stat.isDirectory()
  if (isSymlink) {
    try {
      isDirectory = fs.statSync(fullPath).isDirectory()
    } catch {
      isDirectory = false
    }
  }
  return {
    name: dirent.name,
    path: fullPath,
    isDirectory,
    isSymlink,
    size: stat.size,
    mtime: Math.floor(stat.mtimeMs)
  }
}

export async function listLocal(target?: string): Promise<SftpListing> {
  const base = path.resolve(target && target.trim() ? target.trim() : app.getPath('home'))
  const dirents = await fs.promises.readdir(base, { withFileTypes: true })
  const entries: SftpEntry[] = []
  for (const dirent of dirents) {
    const entry = toEntry(base, dirent)
    if (entry) entries.push(entry)
  }
  entries.sort(compareEntries)
  const parentDir = path.dirname(base)
  return {
    path: base,
    parent: parentDir === base ? null : parentDir,
    entries
  }
}

export async function pickLocalPaths(input: SftpPickPathsInput): Promise<string[]> {
  const folder = input.mode === 'folder'
  const result = await dialog.showOpenDialog({
    defaultPath: app.getPath('home'),
    properties: folder
      ? ['openDirectory', ...(input.multiple ? (['multiSelections'] as const) : [])]
      : ['openFile', ...(input.multiple ? (['multiSelections'] as const) : [])]
  })
  if (result.canceled) return []
  return result.filePaths
}

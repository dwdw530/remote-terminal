import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertDatabaseCompatible, migrateDatabase, type Migration } from './migrations.ts'

export interface InitializeDatabaseOptions {
  /** Directory that will contain the database file. Created recursively. */
  userDataDir: string
  /** Optional migration list override (tests). */
  migrations?: Migration[]
  /** Optional database file name override (tests). */
  fileName?: string
}

export interface OpenDatabaseResult {
  db: DatabaseSync
  version: number
}

/**
 * Opens the database in a local variable and completes the compatibility
 * check and migrations before returning it. Nothing is handed to the running
 * app until this function succeeds. On failure the temporary connection is
 * closed and a half-created brand-new database file is removed; an existing
 * database file is never deleted or reset.
 */
export function openDatabaseFile(options: InitializeDatabaseOptions): OpenDatabaseResult {
  const dir = options.userDataDir
  mkdirSync(dir, { recursive: true })
  const file = join(dir, options.fileName ?? 'remote-terminal.db')
  const existedBefore = existsSync(file)
  const conn = new DatabaseSync(file)
  let open = true
  const closeQuietly = (): void => {
    if (!open) return
    open = false
    try {
      conn.close()
    } catch {
      // Closing a broken handle is best-effort.
    }
  }
  try {
    conn.exec('PRAGMA foreign_keys = ON;')
    assertDatabaseCompatible(conn, options.migrations)
    conn.exec('PRAGMA journal_mode = WAL;')
    migrateDatabase(conn, options.migrations)
    const row = conn.prepare('SELECT version FROM schema_version LIMIT 1').get() as
      | { version: number }
      | undefined
    const version = typeof row?.version === 'number' ? row.version : 0
    return { db: conn, version }
  } catch (err) {
    closeQuietly()
    if (!existedBefore) {
      // Remove every sidecar created by this failed first initialization.
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try {
          const target = `${file}${suffix}`
          if (existsSync(target)) rmSync(target, { force: true })
        } catch {
          // Cleanup is best-effort; the startup error is still reported.
        }
      }
    }
    throw err
  }
}

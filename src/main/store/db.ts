import { app } from 'electron'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { migrateDatabase } from './migrations'

let db: DatabaseSync | null = null

/** Minimal wrapper around Node's built-in SQLite (Electron 45 ships Node 24). */
export function initDatabase(): void {
  if (db) return
  const dir = app.getPath('userData')
  const file = join(dir, 'remote-terminal.db')
  db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  migrateDatabase(db)
}

export function getDb(): DatabaseSync {
  if (!db) throw new Error('Database not initialized')
  return db
}

export function closeDatabase(): void {
  if (db) {
    db.close()
    db = null
  }
}

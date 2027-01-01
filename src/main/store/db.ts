import { app } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { openDatabaseFile } from './dbInit'

let db: DatabaseSync | null = null

/**
 * Opens the user database and completes compatibility checks/migrations before
 * exposing the connection to the rest of the app. If anything fails, the
 * temporary connection is closed and the failure propagates to startup so no
 * service can use a half-initialized database.
 */
export function initDatabase(): void {
  if (db) return
  const { db: opened } = openDatabaseFile({ userDataDir: app.getPath('userData') })
  db = opened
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

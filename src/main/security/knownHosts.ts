import { getDb } from '../store/db'

export interface KnownHost {
  hostPort: string
  keyType: string
  fingerprint: string
  addedAt: string
}

export function hostPortKey(host: string, port: number): string {
  return `${host}:${port}`
}

export function getKnownHost(host: string, port: number): KnownHost | null {
  const row = getDb()
    .prepare('SELECT host_port, key_type, fingerprint, added_at FROM known_hosts WHERE host_port = ?')
    .get(hostPortKey(host, port)) as
    | { host_port: string; key_type: string; fingerprint: string; added_at: string }
    | undefined
  if (!row) return null
  return {
    hostPort: row.host_port,
    keyType: row.key_type,
    fingerprint: row.fingerprint,
    addedAt: row.added_at
  }
}

export function saveKnownHost(host: string, port: number, keyType: string, fingerprint: string): void {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO known_hosts (host_port, key_type, fingerprint, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(host_port) DO UPDATE SET key_type = excluded.key_type, fingerprint = excluded.fingerprint, added_at = excluded.added_at`
    )
    .run(hostPortKey(host, port), keyType, fingerprint, now)
}

export function deleteKnownHost(host: string, port: number): void {
  getDb().prepare('DELETE FROM known_hosts WHERE host_port = ?').run(hostPortKey(host, port))
}

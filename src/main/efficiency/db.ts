export interface EfficiencyDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
}

let provider: (() => EfficiencyDb) | null = null

/** Production wiring supplies `getDb`; tests always pass an explicit `:memory:` database. */
export function setEfficiencyDbProvider(next: () => EfficiencyDb): void {
  provider = next
}

export function resolveEfficiencyDb(db?: EfficiencyDb): EfficiencyDb {
  if (db) return db
  if (!provider) throw new Error('Database not initialized')
  return provider()
}

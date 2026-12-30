import type { DatabaseSync } from 'node:sqlite'

export interface Migration {
  version: number
  up: (conn: DatabaseSync) => void
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (conn) => {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('ssh', 'rdp')),
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT NOT NULL DEFAULT '',
          auth_type TEXT NOT NULL DEFAULT 'password',
          key_path TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS secrets (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          ciphertext BLOB NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS known_hosts (
          host_port TEXT PRIMARY KEY,
          key_type TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          added_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS quick_commands (
          id TEXT PRIMARY KEY,
          group_name TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          command TEXT NOT NULL,
          auto_enter INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS command_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          command TEXT NOT NULL,
          executed_at TEXT NOT NULL
        );
      `)
    }
  },
  {
    version: 2,
    up: (conn) => {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS ai_providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          base_url TEXT NOT NULL,
          model TEXT NOT NULL,
          api_key_ciphertext BLOB,
          supports_tools INTEGER NOT NULL DEFAULT 1,
          context_limit INTEGER NOT NULL DEFAULT 128000,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_conversations (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          reasoning_content TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_runs (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          prompt TEXT NOT NULL DEFAULT '',
          error TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT
        );

        CREATE TABLE IF NOT EXISTS ai_audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          command TEXT NOT NULL DEFAULT '',
          risk_level TEXT NOT NULL DEFAULT 'low',
          approval TEXT NOT NULL DEFAULT '',
          result_summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
      `)
    }
  },
  {
    version: 3,
    up: (conn) => {
      conn.exec(`
        ALTER TABLE ai_providers ADD COLUMN api_protocol TEXT NOT NULL DEFAULT 'openai-completions';
        ALTER TABLE ai_providers ADD COLUMN stream INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE ai_providers ADD COLUMN custom_headers TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE ai_providers ADD COLUMN proxy_mode TEXT NOT NULL DEFAULT 'system';
        ALTER TABLE ai_providers ADD COLUMN proxy_url TEXT NOT NULL DEFAULT '';
      `)
    }
  },
  {
    version: 4,
    up: (conn) => {
      conn.exec(`
        ALTER TABLE sessions ADD COLUMN jump_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
        ALTER TABLE sessions ADD COLUMN proxy_type TEXT NOT NULL DEFAULT 'none' CHECK (proxy_type IN ('none', 'http', 'socks5'));
        ALTER TABLE sessions ADD COLUMN proxy_host TEXT NOT NULL DEFAULT '';
        ALTER TABLE sessions ADD COLUMN proxy_port INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN proxy_username TEXT NOT NULL DEFAULT '';
        ALTER TABLE sessions ADD COLUMN proxy_secret_ciphertext BLOB;

        CREATE TABLE IF NOT EXISTS port_forwards (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          name TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL CHECK (type IN ('local', 'remote', 'dynamic')),
          bind_host TEXT NOT NULL DEFAULT '127.0.0.1',
          bind_port INTEGER NOT NULL,
          target_host TEXT NOT NULL DEFAULT '',
          target_port INTEGER NOT NULL DEFAULT 0,
          auto_start INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_port_forwards_session ON port_forwards(session_id);
      `)
    }
  },
  {
    version: 5,
    up: (conn) => {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS mcp_session_grants (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          enabled INTEGER NOT NULL DEFAULT 1,
          expires_at TEXT,
          updated_at TEXT NOT NULL
        );
      `)
    }
  },
  {
    version: 6,
    up: (conn) => {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS session_groups (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES session_groups(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_session_groups_parent_order
          ON session_groups(parent_id, sort_order);

        ALTER TABLE sessions ADD COLUMN group_id TEXT REFERENCES session_groups(id) ON DELETE SET NULL;
        ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1));
        ALTER TABLE sessions ADD COLUMN last_used_at TEXT;
        ALTER TABLE sessions ADD COLUMN note TEXT NOT NULL DEFAULT '';
        ALTER TABLE sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE sessions ADD COLUMN color TEXT;
        ALTER TABLE sessions ADD COLUMN rdp_options_json TEXT;

        CREATE INDEX IF NOT EXISTS idx_sessions_group_order ON sessions(group_id, sort_order);
      `)
      // Backfill existing rows in original created_at order; rowid breaks ties
      // in the original physical row order. Only touches the new sort_order column.
      const rows = conn
        .prepare('SELECT rowid, id FROM sessions ORDER BY created_at ASC, rowid ASC')
        .all() as unknown as Array<{ rowid: number; id: string }>
      const update = conn.prepare('UPDATE sessions SET sort_order = ? WHERE rowid = ?')
      rows.forEach((row, index) => {
        update.run(index, row.rowid)
      })
    }
  },
  {
    version: 7,
    up: (conn) => {
      conn.exec(`
        ALTER TABLE ai_runs ADD COLUMN conversation_id TEXT;
        ALTER TABLE ai_runs ADD COLUMN user_message_id INTEGER;
        ALTER TABLE ai_runs ADD COLUMN verification_status TEXT;
        ALTER TABLE ai_runs ADD COLUMN stop_reason TEXT;
        ALTER TABLE ai_runs ADD COLUMN task_summary_json TEXT;

        CREATE INDEX IF NOT EXISTS idx_ai_runs_session_started
          ON ai_runs(session_id, started_at, id);
        CREATE INDEX IF NOT EXISTS idx_ai_runs_session_conversation
          ON ai_runs(session_id, conversation_id);
      `)
    }
  },
  {
    version: 8,
    up: (conn) => {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS sftp_bookmarks (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          remote_path TEXT NOT NULL,
          local_path TEXT,
          target_fingerprint TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sftp_bookmarks_session_name
          ON sftp_bookmarks(session_id, name);
      `)
    }
  }
]

export function migrateDatabase(conn: DatabaseSync, migrations: Migration[] = MIGRATIONS): void {
  conn.exec(
    'CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL CHECK (version >= 0));'
  )
  const row = conn.prepare('SELECT version FROM schema_version LIMIT 1').get() as
    | { version: number }
    | undefined
  if (!row) {
    conn.prepare('INSERT INTO schema_version(version) VALUES (0)').run()
  }
  const current = row?.version ?? 0

  for (const migration of migrations) {
    if (migration.version <= current) continue
    conn.exec('BEGIN')
    try {
      migration.up(conn)
      conn.prepare('UPDATE schema_version SET version = ?').run(migration.version)
      conn.exec('COMMIT')
    } catch (err) {
      conn.exec('ROLLBACK')
      throw err
    }
  }
}

/**
 * The Store's SQLite schema as an ordered list of steps. `schema_version` in the kv table
 * says how many have run; a new deployment runs them all, an old one only the missing ones.
 * Never edit a step that has shipped: add the next one.
 */
const STEPS: ((sql: SqlStorage) => void)[] = [
  // v1: the first deployed schema.
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS titles (
      video_id TEXT PRIMARY KEY, key TEXT NOT NULL, prefix TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT, reason TEXT, detail TEXT, language TEXT, provider TEXT, model TEXT, track TEXT,
      prompt_version INTEGER, attempts INTEGER NOT NULL DEFAULT 0, retry_after INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS titles_prefix ON titles (prefix)");
    sql.exec(`CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      created_at INTEGER NOT NULL, revoked_at INTEGER)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS counters (
      key TEXT NOT NULL, win INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key, win))`);
  },
  // v2: token roles, where a title came from, and the wanted queue.
  (sql) => {
    addColumn(sql, "titles", "source", "TEXT NOT NULL DEFAULT 'server'");
    addColumn(sql, "tokens", "role", "TEXT NOT NULL DEFAULT 'supplier'");
    sql.exec(`CREATE TABLE IF NOT EXISTS wanted (
      video_id TEXT PRIMARY KEY, origin TEXT NOT NULL, not_before INTEGER NOT NULL,
      leased_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL)`);
  },
  // v3: precompute. Channels are a shared list with no link to whoever added them. The only
  // row tied to a person is a sealed Google token, and nothing here points from it to a
  // channel or a video.
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS channels (
      channel_id TEXT PRIMARY KEY, source TEXT NOT NULL, added_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, hub_requested_at INTEGER NOT NULL DEFAULT 0,
      hub_lease_until INTEGER NOT NULL DEFAULT 0, hub_gone INTEGER NOT NULL DEFAULT 0,
      next_poll_at INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS google_tokens (
      id TEXT PRIMARY KEY, enc TEXT NOT NULL, manage_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, last_pull_at INTEGER NOT NULL DEFAULT 0,
      last_ok_at INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0)`);
  },
  // v4: one row per pipeline run, for the operator's console. No token, role or address:
  // a run says what was read and written for a video, never who asked for it.
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, at INTEGER NOT NULL,
      origin TEXT NOT NULL, source TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, detail TEXT,
      title TEXT, community TEXT, original_title TEXT, channel TEXT, channel_id TEXT,
      length_s INTEGER, views INTEGER, language TEXT, track TEXT, transcript TEXT,
      transcript_chars INTEGER, speech_chars INTEGER, sampled INTEGER, provider TEXT, model TEXT,
      prompt_version INTEGER, llm_attempts INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      ms_total INTEGER, ms_read INTEGER, ms_llm INTEGER, steps TEXT)`);
    sql.exec("CREATE INDEX IF NOT EXISTS runs_video ON runs (video_id, id)");
    sql.exec("CREATE INDEX IF NOT EXISTS runs_at ON runs (at)");
  },
];

export const SCHEMA_VERSION = STEPS.length;

function addColumn(sql: SqlStorage, table: string, column: string, definition: string): void {
  const have = sql
    .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
    .toArray()
    .some((c) => c.name === column);
  if (!have) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** Brings the database up to the newest schema. Safe to run on every start. */
export function migrate(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = sql
    .exec<{ value: string }>("SELECT value FROM kv WHERE key = 'schema_version'")
    .toArray()[0];
  const current = Number(row?.value ?? 0);
  for (let version = Number.isInteger(current) ? current : 0; version < STEPS.length; version++) {
    STEPS[version]?.(sql);
    sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES ('schema_version', ?)",
      String(version + 1),
    );
  }
}

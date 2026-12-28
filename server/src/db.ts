import { DatabaseSync } from 'node:sqlite';

/** Schema migrations; migration N is MIGRATIONS[N - 1]. Append only, never edit a shipped one. */
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    avatar TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );

  CREATE TABLE nights (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    settings_json TEXT NOT NULL,
    last_hand_ended_at INTEGER,
    hands_played INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE night_results (
    night_id TEXT NOT NULL REFERENCES nights(id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES players(id),
    stack INTEGER NOT NULL,
    PRIMARY KEY (night_id, player_id)
  );

  CREATE TABLE buy_ins (
    id TEXT PRIMARY KEY,
    night_id TEXT NOT NULL REFERENCES nights(id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES players(id),
    amount INTEGER NOT NULL,
    granted_by TEXT REFERENCES players(id),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE table_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seq INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  // A saved table that could not be restored at startup (#9), kept for a person to look at.
  `CREATE TABLE table_state_rejected (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seq INTEGER,
    state_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    saved_at INTEGER,
    rejected_at INTEGER NOT NULL
  );`,
  // When the open night last saw play: a deal or any move in a hand (#10). The idle window is counted from it.
  'ALTER TABLE nights ADD COLUMN last_activity_at INTEGER;',
];

/**
 * Opens the SQLite database in WAL mode and brings it up to date. Each pending
 * migration runs in its own transaction, and PRAGMA user_version records the
 * last one applied, so a failed migration leaves the database at the one before.
 */
export function openDb(path: string, migrations: readonly string[] = MIGRATIONS): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (current > migrations.length) {
      throw new Error(`Database ${path} is at schema version ${current}, newer than this app's ${migrations.length}.`);
    }
    for (const [index, sql] of migrations.slice(current).entries()) {
      db.exec('BEGIN');
      try {
        db.exec(sql);
        db.exec(`PRAGMA user_version = ${current + index + 1}`);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Runs `work` in one transaction: every write in it is kept, or none is. Not
 * nestable: the callers are the few places where several writes must agree.
 */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

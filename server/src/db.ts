import { DatabaseSync } from 'node:sqlite';

/** Schema migrations; migration N is MIGRATIONS[N - 1]. Append only, never edit a shipped one. */
export const MIGRATIONS: string[] = [];

/**
 * Opens the SQLite database in WAL mode and brings it up to date. Each pending
 * migration runs in its own transaction, and PRAGMA user_version records the
 * last one applied, so a failed migration leaves the database at the one before.
 */
export function openDb(path: string, migrations = MIGRATIONS): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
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
        db.exec('ROLLBACK');
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

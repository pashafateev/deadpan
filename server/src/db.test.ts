import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openDb } from './db';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'deadpan-db-'));
  path = join(dir, 'deadpan.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const userVersion = (db: ReturnType<typeof openDb>) =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

describe('openDb', () => {
  test('uses WAL, sets busy_timeout, and runs migrations in order', () => {
    const db = openDb(path, ['CREATE TABLE a (x)', 'INSERT INTO a VALUES (1)']);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    expect(userVersion(db)).toBe(2);
    expect(db.prepare('SELECT x FROM a').all()).toEqual([{ x: 1 }]);
    db.close();
  });

  test('reopening runs only migrations added since', () => {
    openDb(path, ['CREATE TABLE a (x)']).close();
    const db = openDb(path, ['CREATE TABLE a (x)', 'INSERT INTO a VALUES (2)']);
    expect(userVersion(db)).toBe(2);
    expect(db.prepare('SELECT x FROM a').all()).toEqual([{ x: 2 }]);
    db.close();
  });

  test('a failing migration rolls back and keeps earlier ones', () => {
    openDb(path, ['CREATE TABLE a (x)']).close();
    expect(() => openDb(path, ['CREATE TABLE a (x)', 'CREATE TABLE b (y); INSERT INTO nope VALUES (1)']))
      .toThrow(/nope/);
    const db = openDb(path, ['CREATE TABLE a (x)']);
    expect(userVersion(db)).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get()).toBeUndefined();
    db.close();
  });

  test('preserves the original error when a failing migration auto-aborts its transaction', () => {
    expect(() => openDb(path, [
      'CREATE TABLE a (x INTEGER UNIQUE ON CONFLICT ROLLBACK); INSERT INTO a VALUES (1); INSERT INTO a VALUES (1);',
    ])).toThrow(/UNIQUE/);
    const db = openDb(path, []);
    expect(userVersion(db)).toBe(0);
    db.close();
  });

  test('refuses a database from a newer version of the app', () => {
    openDb(path, ['CREATE TABLE a (x)', 'CREATE TABLE b (y)']).close();
    expect(() => openDb(path, ['CREATE TABLE a (x)'])).toThrow(/newer/);
  });
});

describe('schema', () => {
  test('creates every table and is safe to reopen', () => {
    const db = openDb(path);
    expect(userVersion(db)).toBe(3);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map((row) => row.name);
    expect(tables).toEqual(['buy_ins', 'night_results', 'nights', 'players', 'sqlite_sequence', 'table_state', 'table_state_rejected']);
    db.prepare('INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('p1', 'Mike', 'mike', '🦊', 1000, 1000);
    db.close();

    const reopened = openDb(path);
    expect(userVersion(reopened)).toBe(3);
    expect(reopened.prepare('SELECT id, name FROM players').all()).toEqual([{ id: 'p1', name: 'Mike' }]);
    reopened.close();
  });

  test('enforces unique player name_key', () => {
    const db = openDb(path);
    const insert = db.prepare(
      'INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('p1', 'Mike', 'mike', '🦊', 1000, 1000);
    expect(() => insert.run('p2', 'MIKE', 'mike', '🐼', 1001, 1001)).toThrow(/UNIQUE/);
    db.close();
  });

  test('enforces night_results primary key, buy_ins foreign keys, night cascade delete, and single table_state row', () => {
    const db = openDb(path);
    db.prepare('INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('p1', 'Alex', 'alex', '🦊', 1000, 1000);
    db.prepare('INSERT INTO nights (id, started_at, settings_json) VALUES (?, ?, ?)')
      .run('n1', 1000, '{"smallBlind":10,"bigBlind":20}');

    const insertResult = db.prepare('INSERT INTO night_results (night_id, player_id, stack) VALUES (?, ?, ?)');
    insertResult.run('n1', 'p1', 1500);
    expect(() => insertResult.run('n1', 'p1', 1600)).toThrow(/UNIQUE|PRIMARY KEY/);

    const insertBuyIn = db.prepare(
      'INSERT INTO buy_ins (id, night_id, player_id, amount, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertBuyIn.run('b1', 'n1', 'p1', 1000, null, 1000);
    expect(() => insertBuyIn.run('b2', 'n1', 'missing', 1000, null, 1001)).toThrow(/FOREIGN KEY/);

    // Deleting a player with history is refused, while deleting an unplayed night cascades its child rows.
    expect(() => db.prepare('DELETE FROM players WHERE id = ?').run('p1')).toThrow(/FOREIGN KEY/);
    db.prepare('DELETE FROM nights WHERE id = ?').run('n1');
    expect(db.prepare('SELECT * FROM buy_ins').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM night_results').all()).toEqual([]);

    const insertState = db.prepare('INSERT INTO table_state (seq, state_json, updated_at) VALUES (?, ?, ?)');
    insertState.run(1, '{}', 1000);
    expect(() => insertState.run(2, '{}', 1001)).toThrow(/CHECK/);
    db.close();
  });
});

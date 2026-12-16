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
  test('uses WAL and runs migrations in order', () => {
    const db = openDb(path, ['CREATE TABLE a (x)', 'INSERT INTO a VALUES (1)']);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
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

  test('refuses a database from a newer version of the app', () => {
    openDb(path, ['CREATE TABLE a (x)', 'CREATE TABLE b (y)']).close();
    expect(() => openDb(path, ['CREATE TABLE a (x)'])).toThrow(/newer/);
  });
});

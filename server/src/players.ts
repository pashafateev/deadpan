import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizePlayerName, type HelloMessage } from '@deadpan/shared';

export interface PlayerRecord {
  id: string;
  name: string;
  nameKey: string;
  avatar: string;
  createdAt: number;
  lastSeenAt: number;
}

interface PlayerRow {
  id: string;
  name: string;
  name_key: string;
  avatar: string;
  created_at: number;
  last_seen_at: number;
}

const SELECT_PLAYER = 'SELECT id, name, name_key, avatar, created_at, last_seen_at FROM players';

function toRecord(row: PlayerRow | undefined): PlayerRecord | null {
  return row ? {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    avatar: row.avatar,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  } : null;
}

export function getPlayerById(db: DatabaseSync, id: string): PlayerRecord | null {
  return toRecord(db.prepare(`${SELECT_PLAYER} WHERE id = ?`).get(id) as PlayerRow | undefined);
}

/** Finds the player a parsed hello joins by name (matching `name_key`) or resumes by id, without writing. */
export function findPlayer(db: DatabaseSync, hello: HelloMessage): PlayerRecord | null {
  if ('playerId' in hello) return getPlayerById(db, hello.playerId);
  const { nameKey } = normalizePlayerName(hello.name)!;
  return toRecord(db.prepare(`${SELECT_PLAYER} WHERE name_key = ?`).get(nameKey) as PlayerRow | undefined);
}

/**
 * Creates the player for a new name, or updates an existing player's `avatar`
 * and `last_seen_at` while keeping its stable `id` and stored display `name`.
 */
export function savePlayer(
  db: DatabaseSync,
  hello: HelloMessage,
  existing: PlayerRecord | null,
  now = Date.now(),
): PlayerRecord {
  if (existing) {
    db.prepare('UPDATE players SET avatar = ?, last_seen_at = ? WHERE id = ?').run(hello.avatar, now, existing.id);
    return { ...existing, avatar: hello.avatar, lastSeenAt: now };
  }
  if ('playerId' in hello) throw new Error('A resumed player must already exist.');
  const { name, nameKey } = normalizePlayerName(hello.name)!;
  const id = randomUUID();
  db.prepare(
    'INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, name, nameKey, hello.avatar, now, now);
  return { id, name, nameKey, avatar: hello.avatar, createdAt: now, lastSeenAt: now };
}

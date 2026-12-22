import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isValidAvatar, normalizePlayerName } from '@deadpan/shared';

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

export class InvalidPlayerInput extends Error {}

function toRecord(row: PlayerRow): PlayerRecord {
  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    avatar: row.avatar,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function getPlayerById(db: DatabaseSync, id: string): PlayerRecord | null {
  const row = db
    .prepare('SELECT id, name, name_key, avatar, created_at, last_seen_at FROM players WHERE id = ?')
    .get(id) as PlayerRow | undefined;
  return row ? toRecord(row) : null;
}

/**
 * Finds an existing player by normalized `name_key` or creates a new row.
 * Updates `avatar` and `last_seen_at` on return visits while preserving the
 * player's stable `id` and stored display `name`.
 */
export function joinPlayer(
  db: DatabaseSync,
  input: { name: string; avatar: string; now?: number },
): PlayerRecord {
  const normalized = normalizePlayerName(input.name);
  if (!normalized) {
    throw new InvalidPlayerInput('Enter a name between 1 and 20 printable characters.');
  }
  if (!isValidAvatar(input.avatar)) {
    throw new InvalidPlayerInput('Choose a valid avatar.');
  }
  const now = input.now ?? Date.now();
  const existing = db
    .prepare('SELECT id, name, name_key, avatar, created_at, last_seen_at FROM players WHERE name_key = ?')
    .get(normalized.nameKey) as PlayerRow | undefined;

  if (existing) {
    db.prepare('UPDATE players SET avatar = ?, last_seen_at = ? WHERE id = ?')
      .run(input.avatar, now, existing.id);
    return toRecord({ ...existing, avatar: input.avatar, last_seen_at: now });
  }

  const id = randomUUID();
  db.prepare(
    'INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, normalized.name, normalized.nameKey, input.avatar, now, now);

  return {
    id,
    name: normalized.name,
    nameKey: normalized.nameKey,
    avatar: input.avatar,
    createdAt: now,
    lastSeenAt: now,
  };
}

/** Looks up a remembered player by stable id, updating `last_seen_at` (and `avatar` if given). */
export function resumePlayer(
  db: DatabaseSync,
  input: { playerId: string; avatar?: string; now?: number },
): PlayerRecord | null {
  if (input.avatar !== undefined && !isValidAvatar(input.avatar)) {
    throw new InvalidPlayerInput('Choose a valid avatar.');
  }
  const existing = getPlayerById(db, input.playerId);
  if (!existing) return null;
  const now = input.now ?? Date.now();
  const avatar = input.avatar ?? existing.avatar;
  db.prepare('UPDATE players SET avatar = ?, last_seen_at = ? WHERE id = ?')
    .run(avatar, now, existing.id);
  return { ...existing, avatar, lastSeenAt: now };
}

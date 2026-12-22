import { describe, expect, it } from 'vitest';
import { isValidAvatar, normalizePlayerName, PLAYER_AVATARS } from '@deadpan/shared';
import { openDb } from './db';
import { findPlayer, getPlayerById, savePlayer } from './players';

describe('normalizePlayerName & isValidAvatar', () => {
  it('trims, collapses whitespace, and NFKC-normalizes names', () => {
    expect(normalizePlayerName('  Mike  ')).toEqual({ name: 'Mike', nameKey: 'mike' });
    expect(normalizePlayerName('Ｍｉｋｅ')).toEqual({ name: 'Mike', nameKey: 'mike' });
    expect(normalizePlayerName('Big   Al')).toEqual({ name: 'Big Al', nameKey: 'big al' });
    expect(normalizePlayerName('Café')).toEqual({ name: 'Café', nameKey: 'café' });
  });

  it('rejects empty, overlong, and control/format characters', () => {
    expect(normalizePlayerName('')).toBeNull();
    expect(normalizePlayerName('   ')).toBeNull();
    expect(normalizePlayerName('a'.repeat(21))).toBeNull();
    expect(normalizePlayerName('a'.repeat(20))).toEqual({ name: 'a'.repeat(20), nameKey: 'a'.repeat(20) });
    expect(normalizePlayerName('Mike\u0000')).toBeNull();
    expect(normalizePlayerName('Mike\u200B')).toBeNull();
  });

  it('validates avatars against the allowlist', () => {
    expect(isValidAvatar(PLAYER_AVATARS[0])).toBe(true);
    expect(isValidAvatar('not-an-avatar')).toBe(false);
    expect(isValidAvatar(42)).toBe(false);
  });
});

describe('SQLite players store', () => {
  it('creates a new player with a stable id and matches case/NFKC variants on return', () => {
    const db = openDb(':memory:');
    try {
      const join = { kind: 'hello', name: '  Mike  ', avatar: '🦊' } as const;
      expect(findPlayer(db, join)).toBeNull();
      const created = savePlayer(db, join, null, 1000);
      expect(created).toMatchObject({ name: 'Mike', nameKey: 'mike', avatar: '🦊', createdAt: 1000, lastSeenAt: 1000 });
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/);

      const returning = { kind: 'hello', name: 'ｍｉｋｅ', avatar: '🐼' } as const;
      const found = findPlayer(db, returning);
      expect(found).toEqual(created);
      const saved = savePlayer(db, returning, found, 2000);
      expect(saved).toEqual({ ...created, avatar: '🐼', lastSeenAt: 2000 });
      expect(getPlayerById(db, created.id)).toEqual(saved);
    } finally {
      db.close();
    }
  });

  it('finds a remembered player by id and returns null for unknown ids', () => {
    const db = openDb(':memory:');
    try {
      const created = savePlayer(db, { kind: 'hello', name: 'Sam', avatar: '🐻' }, null, 100);
      expect(findPlayer(db, { kind: 'hello', playerId: created.id, avatar: '🐸' })).toEqual(created);
      expect(findPlayer(db, { kind: 'hello', playerId: 'missing-id', avatar: '🐸' })).toBeNull();
    } finally {
      db.close();
    }
  });
});

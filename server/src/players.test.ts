import { describe, expect, it } from 'vitest';
import { isValidAvatar, normalizePlayerName, PLAYER_AVATARS } from '@deadpan/shared';
import { openDb } from './db';
import { getPlayerById, InvalidPlayerInput, joinPlayer, resumePlayer } from './players';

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
      const created = joinPlayer(db, { name: '  Mike  ', avatar: '🦊', now: 1000 });
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(created.name).toBe('Mike');
      expect(created.nameKey).toBe('mike');
      expect(created.avatar).toBe('🦊');
      expect(created.createdAt).toBe(1000);
      expect(created.lastSeenAt).toBe(1000);

      const returning = joinPlayer(db, { name: 'ｍｉｋｅ', avatar: '🐼', now: 2000 });
      expect(returning.id).toBe(created.id);
      expect(returning.name).toBe('Mike');
      expect(returning.avatar).toBe('🐼');
      expect(returning.createdAt).toBe(1000);
      expect(returning.lastSeenAt).toBe(2000);

      expect(getPlayerById(db, created.id)).toEqual(returning);
    } finally {
      db.close();
    }
  });

  it('resumes an existing player by id and returns null for unknown ids', () => {
    const db = openDb(':memory:');
    try {
      const created = joinPlayer(db, { name: 'Sam', avatar: '🐻', now: 100 });
      const resumed = resumePlayer(db, { playerId: created.id, avatar: '🐸', now: 500 });
      expect(resumed).toEqual({ ...created, avatar: '🐸', lastSeenAt: 500 });

      const resumedSameAvatar = resumePlayer(db, { playerId: created.id, now: 900 });
      expect(resumedSameAvatar).toEqual({ ...created, avatar: '🐸', lastSeenAt: 900 });

      expect(resumePlayer(db, { playerId: 'missing-id', now: 900 })).toBeNull();
    } finally {
      db.close();
    }
  });

  it('rejects invalid names and avatars', () => {
    const db = openDb(':memory:');
    try {
      expect(() => joinPlayer(db, { name: '   ', avatar: '🦊' })).toThrow(InvalidPlayerInput);
      expect(() => joinPlayer(db, { name: 'Mike', avatar: 'bad' })).toThrow(InvalidPlayerInput);
      expect(() => resumePlayer(db, { playerId: 'any', avatar: 'bad' })).toThrow(InvalidPlayerInput);
    } finally {
      db.close();
    }
  });
});

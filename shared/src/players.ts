export const PLAYER_NAME_MIN_LENGTH = 1;
export const PLAYER_NAME_MAX_LENGTH = 20;

export const PLAYER_AVATARS = [
  '🦊', '🐼', '🐻', '🐸', '🦁', '🐙', '🦉', '🐺', '🐱', '🐶', '🦄', '🐲',
] as const;

export type PlayerAvatar = (typeof PLAYER_AVATARS)[number];

export interface NormalizedPlayerName {
  name: string;
  nameKey: string;
}

const DISALLOWED_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Cn}]/u;

export function isValidAvatar(value: unknown): value is PlayerAvatar {
  return typeof value === 'string' && (PLAYER_AVATARS as readonly string[]).includes(value);
}

/**
 * Trims, NFKC-normalizes, and collapses whitespace in a lobby name.
 * Returns null if the result violates length or character limits.
 */
export function normalizePlayerName(raw: string): NormalizedPlayerName | null {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (name.length < PLAYER_NAME_MIN_LENGTH || name.length > PLAYER_NAME_MAX_LENGTH) {
    return null;
  }
  if (DISALLOWED_NAME_CHARS.test(name)) {
    return null;
  }
  return { name, nameKey: name.toLowerCase() };
}

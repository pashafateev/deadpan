export const PLAYER_NAME_MAX_LENGTH = 20;

export const PLAYER_AVATARS = [
  '🦊', '🐼', '🐻', '🐸', '🦁', '🐙', '🦉', '🐺', '🐱', '🐶', '🦄', '🐲',
] as const;

export type PlayerAvatar = (typeof PLAYER_AVATARS)[number];

export interface NormalizedPlayerName {
  name: string;
  nameKey: string;
}

const DISALLOWED_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Cs}]/u;

export function isValidAvatar(value: unknown): value is PlayerAvatar {
  return typeof value === 'string' && (PLAYER_AVATARS as readonly string[]).includes(value);
}

/**
 * Trims, NFKC-normalizes, and collapses whitespace in a lobby name.
 * Returns null if the result violates length or character limits.
 */
export function normalizePlayerName(raw: string): NormalizedPlayerName | null {
  const name = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (name.length === 0 || name.length > PLAYER_NAME_MAX_LENGTH || DISALLOWED_NAME_CHARS.test(name)) {
    return null;
  }
  return { name, nameKey: name.toLowerCase() };
}

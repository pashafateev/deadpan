import { describe, expect, test } from 'vitest';
import { createRateLimiter, signSessionToken, verifyPassword, verifySessionToken } from './auth';

const SECRET = 'a'.repeat(32);
const OTHER_SECRET = 'b'.repeat(32);

describe('password verification', () => {
  test('accepts the exact password and rejects mismatches of any length', () => {
    expect(verifyPassword('pocket-aces', 'pocket-aces')).toBe(true);
    expect(verifyPassword('pocket-ace', 'pocket-aces')).toBe(false);
    expect(verifyPassword('pocket-aces ', 'pocket-aces')).toBe(false);
    expect(verifyPassword('', 'pocket-aces')).toBe(false);
  });
});

describe('stateless session tokens', () => {
  test('round-trips issuedAt and optional playerId', () => {
    const bare = signSessionToken({ issuedAt: 1_700_000_000_000 }, SECRET);
    expect(verifySessionToken(bare, SECRET)).toEqual({ issuedAt: 1_700_000_000_000 });

    const withPlayer = signSessionToken({ issuedAt: 1_700_000_000_000, playerId: 'dev-a' }, SECRET);
    expect(verifySessionToken(withPlayer, SECRET)).toEqual({
      issuedAt: 1_700_000_000_000,
      playerId: 'dev-a',
    });
  });

  test('rotating SESSION_SECRET invalidates existing tokens', () => {
    const token = signSessionToken({ issuedAt: 1_700_000_000_000 }, SECRET);
    expect(verifySessionToken(token, OTHER_SECRET)).toBeNull();
  });

  test('rejects tampered, malformed, or extra-field tokens', () => {
    const token = signSessionToken({ issuedAt: 100 }, SECRET);
    const [encoded, signature] = token.split('.') as [string, string];
    const flipped = `${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`;

    expect(verifySessionToken(`${encoded}.${flipped}`, SECRET)).toBeNull();
    expect(verifySessionToken('', SECRET)).toBeNull();
    expect(verifySessionToken('not-a-token', SECRET)).toBeNull();
    expect(verifySessionToken(`${encoded}.${signature}.extra`, SECRET)).toBeNull();

    const forged = signSessionToken({ issuedAt: -1 }, SECRET);
    expect(verifySessionToken(forged, SECRET)).toBeNull();
  });
});

describe('in-memory rate limiter', () => {
  test('allows up to the limit per IP and blocks until the window slides', () => {
    let clock = 10_000;
    const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => clock });

    expect(limiter.check('10.0.0.1')).toEqual({ allowed: true });
    clock += 1_000;
    expect(limiter.check('10.0.0.1')).toEqual({ allowed: true });
    clock += 1_000;
    expect(limiter.check('10.0.0.1')).toEqual({ allowed: true });
    expect(limiter.check('10.0.0.1')).toEqual({ allowed: false, retryAfterSec: 58 });

    // Other IPs are independent.
    expect(limiter.check('10.0.0.2')).toEqual({ allowed: true });

    // Once the oldest attempt ages out, another attempt is allowed.
    clock = 70_000;
    expect(limiter.check('10.0.0.1')).toEqual({ allowed: true });
    expect(limiter.check('10.0.0.1')).toEqual({ allowed: false, retryAfterSec: 1 });
  });
});

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface SessionPayload {
  issuedAt: number;
  playerId?: string;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time password comparison on fixed-length SHA-256 digests. */
export function verifyPassword(candidate: string, expected: string): boolean {
  return timingSafeEqual(digest(candidate), digest(expected));
}

const sign = (encoded: string, secret: string) =>
  createHmac('sha256', secret).update(encoded).digest('base64url');

/** Creates a stateless HMAC-SHA256 session token (`payload.signature`). */
export function signSessionToken(payload: SessionPayload, secret: string): string {
  const body: SessionPayload = {
    issuedAt: payload.issuedAt,
    ...(payload.playerId !== undefined ? { playerId: payload.playerId } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  return `${encoded}.${sign(encoded, secret)}`;
}

/** Verifies signature and decodes the payload, or returns null if invalid. */
export function verifySessionToken(token: string, secret: string): SessionPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.') || dot === token.length - 1) return null;
  const encoded = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = sign(encoded, secret);
  const actualBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'issuedAt' && key !== 'playerId')) return null;
  if (typeof record.issuedAt !== 'number' || !Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0) {
    return null;
  }
  if (record.playerId !== undefined && (typeof record.playerId !== 'string' || record.playerId.length === 0)) {
    return null;
  }
  return {
    issuedAt: record.issuedAt,
    ...(record.playerId !== undefined ? { playerId: record.playerId } : {}),
  };
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSec: number };

/** In-memory sliding-window rate limiter keyed by client IP. */
export function createRateLimiter({
  limit = 10,
  windowMs = 60_000,
  now = Date.now,
}: {
  limit?: number;
  windowMs?: number;
  now?: () => number;
} = {}) {
  const attempts = new Map<string, number[]>();

  return {
    check(key: string): RateLimitResult {
      const current = now();
      const cutoff = current - windowMs;
      if (attempts.size > 1000) {
        for (const [entryKey, times] of attempts) {
          const active = times.filter((t) => t > cutoff);
          if (active.length === 0) attempts.delete(entryKey);
          else attempts.set(entryKey, active);
        }
      }
      const recent = (attempts.get(key) ?? []).filter((t) => t > cutoff);
      if (recent.length >= limit) {
        attempts.set(key, recent);
        const retryAfterSec = Math.max(1, Math.ceil((recent[0]! + windowMs - current) / 1000));
        return { allowed: false, retryAfterSec };
      }
      recent.push(current);
      attempts.set(key, recent);
      return { allowed: true };
    },
  };
}

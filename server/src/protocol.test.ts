import { describe, expect, test } from 'vitest';
import { InvalidMessage, parseClientMessage } from './protocol';

describe('parseClientMessage', () => {
  test.each([
    { kind: 'hello', name: 'Alex', avatar: '🦊' },
    { kind: 'hello', token: 'payload.signature', name: 'Alex', avatar: '🦊' },
    { kind: 'hello', playerId: 'player-123', avatar: '🐼' },
    { kind: 'hello', token: 'payload.signature', playerId: 'player-123', avatar: '🐼', lastSeq: 4, buildVersion: 'v1' },
    { kind: 'deal', expectedSeq: 0, requestId: 1 },
    { kind: 'sit-out', requestId: 4 },
    { kind: 'sit-in', requestId: 5 },
    { kind: 'sync', requestId: 6 },
    ...['fold', 'check', 'call'].map((kind) => ({ kind: 'act', expectedSeq: 12, requestId: 2, action: { kind } })),
    { kind: 'act', expectedSeq: 12, requestId: 3, action: { kind: 'raise', to: 60 } },
  ])('accepts a supported message: %j', (message) => {
    expect(parseClientMessage(JSON.stringify(message))).toEqual(message);
  });

  test.each([
    '', '{', 'null', '[]', 'true', '"hello"',
    JSON.stringify({ kind: 'auth', token: 'payload.signature' }),
    JSON.stringify({ kind: 'identify', playerId: 'dev-a' }),
    JSON.stringify({ kind: 'hello' }),
    JSON.stringify({ kind: 'hello', name: 'Alex' }),
    JSON.stringify({ kind: 'hello', name: '   ', avatar: '🦊' }),
    JSON.stringify({ kind: 'hello', name: 'Alex', avatar: 'invalid' }),
    JSON.stringify({ kind: 'hello', name: 'Alex', avatar: '🦊', playerId: 'both' }),
    JSON.stringify({ kind: 'hello', token: '', name: 'Alex', avatar: '🦊' }),
    JSON.stringify({ kind: 'hello', token: 123, name: 'Alex', avatar: '🦊' }),
    JSON.stringify({ kind: 'hello', name: 'Alex', avatar: '🦊', extra: true }),
    JSON.stringify({ kind: 'hello', playerId: 'p1' }),
    JSON.stringify({ kind: 'hello', playerId: '', avatar: '🦊' }),
    JSON.stringify({ kind: 'hello', playerId: 0, avatar: '🦊' }),
    JSON.stringify({ kind: 'hello', playerId: 'p1', avatar: 'invalid' }),
    JSON.stringify({ kind: 'hello', playerId: 'p1', avatar: '🦊', lastSeq: -1 }),
    JSON.stringify({ kind: 'hello', playerId: 'p1', avatar: '🦊', buildVersion: '' }),
    JSON.stringify({ kind: 'deal' }),
    JSON.stringify({ kind: 'sync' }),
    JSON.stringify({ kind: 'sync', requestId: 0 }),
    JSON.stringify({ kind: 'sync', requestId: 1, expectedSeq: 1 }),
    JSON.stringify({ kind: 'sync', requestId: 1, playerId: 'someone-else' }),
    ...['sit-out', 'sit-in'].flatMap((kind) => [
      JSON.stringify({ kind }),
      JSON.stringify({ kind, requestId: 0 }),
      JSON.stringify({ kind, requestId: '1' }),
      JSON.stringify({ kind, requestId: 1, expectedSeq: 1 }),
      JSON.stringify({ kind, requestId: 1, playerId: 'someone-else' }),
      JSON.stringify({ kind, requestId: 1, mode: 'auto-fold' }),
      JSON.stringify({ kind, requestId: 1, reason: 'admin' }),
    ]),
    JSON.stringify({ kind: 'set-seat-mode', expectedSeq: 1, requestId: 1, mode: 'auto-fold' }),
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', null].map((expectedSeq) => JSON.stringify({ kind: 'deal', expectedSeq, requestId: 1 })),
    ...[undefined, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', null].map((requestId) =>
      JSON.stringify({ kind: 'deal', expectedSeq: 1, requestId })),
    JSON.stringify({ kind: 'act', expectedSeq: 1, requestId: 1, playerId: 'dev-b', action: { kind: 'call' } }),
    JSON.stringify({ kind: 'act', expectedSeq: 1, requestId: 1, action: null }),
    JSON.stringify({ kind: 'act', expectedSeq: 1, requestId: 1, action: { kind: 'call', to: 10 } }),
    JSON.stringify({ kind: 'act', expectedSeq: 1, requestId: 1, action: { kind: 'bet', to: 10 } }),
    ...[-1, 0, 3.5, Number.MAX_SAFE_INTEGER + 1, '60', null].map((to) =>
      JSON.stringify({ kind: 'act', expectedSeq: 1, requestId: 1, action: { kind: 'raise', to } })),
    JSON.stringify({ kind: 'snapshot', snapshot: { seats: [] } }),
  ])('rejects malformed/untrusted data without echoing it: %s', (raw) => {
    expect(() => parseClientMessage(raw)).toThrow('Invalid message.');
  });

  test('a malformed request echoes only a validated request ID, never raw input', () => {
    for (const requestId of [7, -1, 'private', Number.MAX_SAFE_INTEGER + 1]) {
      try {
        parseClientMessage(JSON.stringify({ kind: 'act', requestId, expectedSeq: 0, action: { kind: 'raise', to: 1.5 } }));
        throw new Error('Expected rejection');
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidMessage);
        expect((error as InvalidMessage).replyTo).toBe(requestId === 7 ? 7 : undefined);
        expect((error as Error).message).toBe('Invalid message.');
      }
    }
  });
});

import { CLOSE_CODES } from '@deadpan/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PLAYER_ID_STORAGE_KEY, SESSION_STORAGE_KEY, type TokenStorage } from './connection';
import { connected, playing, setup, snapshot } from './connection.test-support';
import {
  ATTEMPT_TIMEOUT_MS, GIVE_UP_MS, QUIET_TIMEOUT_MS, REQUEST_TIMEOUT_MS, STALE_AFTER_HIDDEN_MS, STABLE_CONNECTION_MS,
  STALLED_ATTEMPT_MS,
} from './reconnect';

function memoryStorage(initial: Record<string, string> = {}): TokenStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A joined connection that has been up long enough to count as stable. */
function established(initial = playing(), options: Parameters<typeof connected>[1] = {}) {
  const result = connected(initial, options);
  vi.advanceTimersByTime(STABLE_CONNECTION_MS);
  return result;
}

describe('automatic reconnect', () => {
  test('resumes with the remembered player, avatar, token, last revision and build version in one hello', () => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'stored.token' });
    const { connection, socket, sockets } = established(playing({ seq: 7 }), { storage, buildVersion: 'build-1' });
    socket.closed(1006);
    expect(connection.getState().status).toBe('reconnecting');
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(connection.getState().status).toBe('reconnecting');
    sockets[1]!.open();
    expect(sockets[1]!.messages()).toEqual([{
      kind: 'hello', token: 'stored.token', playerId: 'player-alex', avatar: '🦊', lastSeq: 7, buildVersion: 'build-1',
    }]);
    expect(connection.act({ kind: 'call' }, 7)).toBe(false);
    sockets[1]!.message({ kind: 'snapshot', snapshot: playing({ seq: 9 }) });
    expect(connection.getState()).toMatchObject({ status: 'connected', error: null, pending: null, stopped: null });
    expect(connection.getState().snapshot?.seq).toBe(9);
    expect(connection.act({ kind: 'call' }, 9)).toBe(true);
  });

  test('a first join also sends the build version, without a last revision', () => {
    const { connection, sockets } = setup(undefined, { buildVersion: 'build-1' });
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', name: 'Alex', avatar: '🦊', buildVersion: 'build-1' }]);
  });

  test('jumps straight to the server snapshot after a restart reset the revision and the hand', () => {
    const { connection, socket, sockets } = established(playing({ seq: 12 }));
    socket.closed();
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() });
    expect(connection.getState()).toMatchObject({ status: 'connected', snapshot: snapshot() });
  });

  test('backs off 0.5s, 1s, 2s … up to 10s while the server stays unreachable', () => {
    const { connection, socket, sockets } = established();
    socket.closed();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const before = sockets.length;
      let waited = 0;
      while (sockets.length === before) {
        vi.advanceTimersByTime(250);
        waited += 250;
        if (waited > 20_000) throw new Error('no reconnect attempt');
      }
      waits.push(waited);
      sockets.at(-1)!.fail();
      expect(connection.getState().status).toBe('reconnecting');
    }
    expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  test('retries immediately when the page becomes visible or the network returns', () => {
    for (const event of ['visible', 'online'] as const) {
      const { socket, sockets, page } = established();
      socket.closed();
      vi.advanceTimersByTime(500);
      sockets[1]!.closed();
      // Now waiting a full second; the wake-up should not wait for it.
      page.emit(event);
      expect(sockets).toHaveLength(3);
      // The cancelled timer must not open a duplicate socket.
      vi.advanceTimersByTime(5000);
      expect(sockets).toHaveLength(3);
    }
  });

  test('a page hidden long enough reconnects when it returns, because its socket may be dead without a close event', () => {
    const { connection, socket, sockets, page } = established(playing({ seq: 4 }));
    page.emit('hidden');
    vi.advanceTimersByTime(STALE_AFTER_HIDDEN_MS);
    page.emit('visible');
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', pending: null });
    sockets[1]!.open();
    expect(sockets[1]!.messages()[0]).toMatchObject({ kind: 'hello', playerId: 'player-alex', lastSeq: 4 });
    sockets[1]!.message({ kind: 'snapshot', snapshot: playing({ seq: 4 }) });
    expect(connection.getState().status).toBe('connected');
  });

  test('a brief trip to another app keeps the open socket, and coming back online replaces it', () => {
    const { connection, sockets, page } = established();
    page.emit('hidden');
    vi.advanceTimersByTime(STALE_AFTER_HIDDEN_MS - 1);
    page.emit('visible');
    expect(sockets).toHaveLength(1);
    expect(connection.getState().status).toBe('connected');
    page.emit('online');
    expect(sockets).toHaveLength(2);
    expect(connection.getState().status).toBe('reconnecting');
  });

  test('keeps retrying player-in-use until the server frees the seat', () => {
    const { connection, socket, sockets } = established();
    socket.closed();
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'error', code: 'player-in-use', message: 'That player is already seated in another tab.' });
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', error: null });
    expect(sockets[1]!.close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    sockets[2]!.open();
    sockets[2]!.message({ kind: 'snapshot', snapshot: playing() });
    expect(connection.getState().status).toBe('connected');
  });

  test('gives up on player-in-use once the seat must be held by a live tab', () => {
    const { connection, socket, sockets } = established();
    socket.closed();
    for (let i = 0; i < 40 && connection.getState().status === 'reconnecting'; i++) {
      vi.advanceTimersByTime(10_000);
      const latest = sockets.at(-1)!;
      latest.open();
      latest.message({ kind: 'error', code: 'player-in-use', message: 'Seated in another tab.' });
    }
    expect(connection.getState()).toMatchObject({
      status: 'disconnected', error: { code: 'player-in-use', message: 'Seated in another tab.' },
    });
    const count = sockets.length;
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(count);
  });

  test('a manual connection that fails is reported, not retried', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.closed(1006);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', error: { code: 'connection-error' } });
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });
});

describe('closes that stop reconnecting', () => {
  test.each([
    ['an unauthorized error', (socket: ReturnType<typeof connected>['socket']) => {
      socket.open();
      socket.message({ kind: 'error', code: 'unauthorized', message: 'Session expired or invalid. Enter the table password.' });
    }],
    ['a bare 4401 close', (socket: ReturnType<typeof connected>['socket']) => {
      socket.open();
      socket.closed(CLOSE_CODES.unauthorized);
    }],
  ])('%s during a reconnect shows the password prompt instead of looping', (_name, refuse) => {
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'rotated.token' });
    const { connection, socket, sockets } = established(playing(), { storage });
    const before = connection.getState().snapshot;
    socket.closed();
    vi.advanceTimersByTime(500);
    refuse(sockets[1]!);
    expect(connection.getState()).toMatchObject({
      status: 'disconnected', authRequired: true, sessionRejected: true, playerId: 'player-alex', error: null,
    });
    expect(connection.getState().snapshot).toBe(before);
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(2);
  });

  test('a 4401 close on an established connection also stops and asks for the password', () => {
    const { connection, socket, sockets } = established();
    socket.closed(CLOSE_CODES.unauthorized);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', authRequired: true });
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(1);
  });

  test('a night-over close stops reconnecting until the player chooses to rejoin', () => {
    expect(CLOSE_CODES.nightOver).toBe(4410);
    const { connection, socket, sockets, page } = established(playing({ seq: 30 }));
    socket.closed(CLOSE_CODES.nightOver);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', stopped: 'night-over', error: null, pending: null });
    expect(connection.getState().snapshot?.seq).toBe(30);
    vi.advanceTimersByTime(120_000);
    page.emit('visible');
    page.emit('online');
    expect(sockets).toHaveLength(1);

    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    expect(connection.getState()).toMatchObject({ status: 'connecting', stopped: null });
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() });
    expect(connection.getState()).toMatchObject({ status: 'connected', stopped: null, snapshot: snapshot() });
  });

  test.each([
    ['a version-mismatch error', (socket: ReturnType<typeof connected>['socket']) => {
      socket.message({ kind: 'error', code: 'version-mismatch', message: 'A new version is available. Reload to continue.' });
    }],
    ['a bare 4426 close', (socket: ReturnType<typeof connected>['socket']) => {
      socket.closed(CLOSE_CODES.versionMismatch);
    }],
  ])('%s after a deploy asks for a reload and stops', (_name, refuse) => {
    const { connection, socket, sockets } = established(playing(), { buildVersion: 'old-build' });
    socket.closed();
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    refuse(sockets[1]!);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', stopped: 'reload', authRequired: false });
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(2);
  });

  test('a first join from an out-of-date page asks for a reload too', () => {
    const { connection, sockets } = setup(undefined, { buildVersion: 'old-build' });
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'version-mismatch', message: 'Reload.' });
    expect(connection.getState()).toMatchObject({ status: 'disconnected', stopped: 'reload' });
  });

  test('a reload request replaces a pending password prompt, which the old page could not use anyway', () => {
    const { connection, sockets } = setup(undefined, { buildVersion: 'old-build' });
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Enter the table password.' });
    expect(connection.getState().authRequired).toBe(true);
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'error', code: 'version-mismatch', message: 'Reload.' });
    expect(connection.getState()).toMatchObject({ stopped: 'reload', authRequired: false, error: null });
  });

  test('an unknown player or a full table after a restart stops with the error and forgets a vanished player', () => {
    const storage = memoryStorage();
    const gone = established(playing(), { storage });
    expect(storage.getItem(PLAYER_ID_STORAGE_KEY)).toBe('player-alex');
    gone.socket.closed();
    vi.advanceTimersByTime(500);
    gone.sockets[1]!.open();
    gone.sockets[1]!.message({ kind: 'error', code: 'unknown-player', message: 'Player not found.' });
    expect(gone.connection.getState()).toMatchObject({ status: 'disconnected', playerId: null, error: { code: 'unknown-player' } });
    expect(storage.getItem(PLAYER_ID_STORAGE_KEY)).toBeNull();

    const full = established();
    full.socket.closed();
    vi.advanceTimersByTime(500);
    full.sockets[1]!.open();
    full.sockets[1]!.message({ kind: 'error', code: 'table-full', message: 'The table is full.' });
    expect(full.connection.getState()).toMatchObject({ status: 'disconnected', error: { code: 'table-full' } });
    vi.advanceTimersByTime(120_000);
    expect(gone.sockets).toHaveLength(2);
    expect(full.sockets).toHaveLength(2);
  });
});

describe('cancelling', () => {
  test('disconnecting or disposing while waiting cancels the retry and stops listening to the page', () => {
    for (const cancel of ['disconnect', 'dispose'] as const) {
      const { connection, socket, sockets, page } = established();
      expect(page.listeners.size).toBe(1);
      socket.closed();
      connection[cancel]();
      expect(connection.getState()).toMatchObject({ status: 'disconnected', error: null });
      expect(page.listeners.size).toBe(0);
      vi.advanceTimersByTime(120_000);
      page.emit('visible');
      expect(sockets).toHaveLength(1);
    }
  });

  test('disconnecting mid-attempt closes that socket and ignores its late events', () => {
    const { connection, socket, sockets } = established();
    socket.closed();
    vi.advanceTimersByTime(500);
    const attempt = sockets[1]!;
    const lateOpen = attempt.onopen;
    connection.disconnect();
    expect(attempt.close).toHaveBeenCalledTimes(1);
    lateOpen?.(new Event('open'));
    expect(attempt.sent).toEqual([]);
    expect(connection.getState().status).toBe('disconnected');
  });

  test('a manual connect during the wait replaces the scheduled retry', () => {
    const { connection, socket, sockets } = established();
    socket.closed();
    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    expect(sockets).toHaveLength(2);
    expect(connection.getState().status).toBe('connecting');
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
  });
});

describe('noticing a connection that died without saying so', () => {
  test('a socket that goes quiet for longer than two server heartbeats is replaced', () => {
    const { connection, socket, sockets } = established(playing({ seq: 3 }));
    vi.advanceTimersByTime(QUIET_TIMEOUT_MS - STABLE_CONNECTION_MS - 1);
    expect(connection.getState().status).toBe('connected');
    vi.advanceTimersByTime(1);
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', error: null });
    expect(socket.close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    expect(sockets[1]!.messages()[0]).toMatchObject({ kind: 'hello', playerId: 'player-alex', lastSeq: 3 });
  });

  test('server heartbeats and table updates keep a healthy connection, and a heartbeat changes nothing on screen', () => {
    const { connection, socket, sockets } = established(playing());
    const before = connection.getState();
    for (let i = 0; i < 20; i++) {
      socket.message(i % 2 ? { kind: 'heartbeat' } : { kind: 'snapshot', snapshot: playing() });
      vi.advanceTimersByTime(QUIET_TIMEOUT_MS - 1);
    }
    socket.message({ kind: 'heartbeat' });
    expect(connection.getState().error).toBeNull();
    expect(connection.getState().status).toBe('connected');
    expect(connection.getState().snapshot).toEqual(before.snapshot);
    expect(sockets).toHaveLength(1);
  });

  test('a heartbeat before the join reply is ignored rather than taken for the reply', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'heartbeat' });
    expect(connection.getState().status).toBe('joining');
  });

  test('a request the server never answers is treated as a lost connection', () => {
    const { connection, sockets } = established(playing());
    expect(connection.act({ kind: 'call' }, 1)).toBe(true);
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS - 1);
    expect(connection.getState().pending).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', pending: null });
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
  });

  test('an answered request does not trip the timeout later', () => {
    const { connection, socket, sockets } = established(playing());
    connection.act({ kind: 'call' }, 1);
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 2 }), replyTo: 1 });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(connection.getState().status).toBe('connected');
    connection.act({ kind: 'call' }, 2);
    socket.message({ kind: 'error', code: 'stale-state', message: 'Changed.', replyTo: 2 });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(connection.getState().status).toBe('connected');
    expect(sockets).toHaveLength(1);
  });
});

describe('attempts that hang', () => {
  test.each([
    ['never opens', () => {}],
    ['opens but never answers hello', (socket: ReturnType<typeof connected>['socket']) => socket.open()],
  ])('a reconnect attempt that %s is abandoned after the attempt timeout and retried', (_name, hang) => {
    const { connection, socket, sockets } = established();
    socket.closed();
    vi.advanceTimersByTime(500);
    hang(sockets[1]!);
    vi.advanceTimersByTime(ATTEMPT_TIMEOUT_MS - 1);
    expect(sockets[1]!.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sockets[1]!.close).toHaveBeenCalledTimes(1);
    expect(connection.getState().status).toBe('reconnecting');
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(3);
  });

  test('a hand-started connection that hangs is reported after the attempt timeout', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Alex', avatar: '🦊' });
    vi.advanceTimersByTime(ATTEMPT_TIMEOUT_MS);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', error: { code: 'connection-error' } });
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
  });

  test('coming back to the page restarts a stalled attempt instead of waiting for it', () => {
    const { socket, sockets, page } = established();
    socket.closed();
    vi.advanceTimersByTime(500);
    page.emit('visible');
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(STALLED_ATTEMPT_MS);
    page.emit('visible');
    expect(sockets).toHaveLength(3);
    expect(sockets[1]!.close).toHaveBeenCalledTimes(1);
    // The replaced attempt's timeout must not fire against the new one.
    vi.advanceTimersByTime(ATTEMPT_TIMEOUT_MS - 1);
    expect(sockets[2]!.close).not.toHaveBeenCalled();
  });
});

describe('giving up', () => {
  test('after five minutes without the server it stops and offers Rejoin; returning to the page tries again', () => {
    const { connection, socket, sockets, page } = established(playing({ seq: 5 }));
    socket.closed();
    for (let waited = 0; waited < GIVE_UP_MS + 20_000 && connection.getState().status === 'reconnecting'; waited += 250) {
      vi.advanceTimersByTime(250);
      const latest = sockets.at(-1)!;
      if (latest.close.mock.calls.length === 0 && latest.readyState === 0) latest.fail();
    }
    expect(connection.getState()).toMatchObject({ status: 'disconnected', stopped: 'unreachable', error: null });
    expect(connection.getState().snapshot?.seq).toBe(5);
    const count = sockets.length;
    vi.advanceTimersByTime(10 * 60_000);
    expect(sockets).toHaveLength(count);

    page.emit('visible');
    expect(sockets).toHaveLength(count + 1);
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', stopped: null });
    sockets.at(-1)!.open();
    sockets.at(-1)!.message({ kind: 'snapshot', snapshot: playing({ seq: 6 }) });
    expect(connection.getState()).toMatchObject({ status: 'connected', stopped: null });
  });
});

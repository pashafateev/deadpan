import { CLOSE_CODES } from '@deadpan/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  AVATAR_STORAGE_KEY, createConnection, getServerUrl, getSessionUrl,
  PLAYER_ID_STORAGE_KEY, SESSION_STORAGE_KEY, type TokenStorage,
} from './connection';
import { connected, FakeSocket, playing, setup, snapshot } from './connection.test-support';

function memoryStorage(initial: Record<string, string> = {}): TokenStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

describe('server URL selection', () => {
  test('defaults to /ws on the page origin, so the server or the Vite proxy answers', () => {
    expect(getServerUrl(undefined, { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws');
    expect(getServerUrl('   ', { protocol: 'http:', host: '127.0.0.1:3001' })).toBe('ws://127.0.0.1:3001/ws');
    expect(getServerUrl(undefined, { protocol: 'https:', host: 'deadpan.example' })).toBe('wss://deadpan.example/ws');
  });

  test('without a page origin (tests, native shells) falls back to the local server', () => {
    expect(getServerUrl()).toBe('ws://127.0.0.1:3001/ws');
  });

  test('a configured server address wins over the page origin', () => {
    expect(getServerUrl(' ws://localhost:4567/ws ', { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:4567/ws');
    const { connection, createSocket } = setup('ws://localhost:4567');
    connection.connect({ name: 'Sam', avatar: '🐼' });
    expect(createSocket).toHaveBeenCalledWith('ws://localhost:4567');
  });

  test('reads an http(s) server address as ws(s), keeping its path', () => {
    const page = { protocol: 'capacitor:', host: 'localhost' };
    expect(getServerUrl('https://deadpan.example/ws', page)).toBe('wss://deadpan.example/ws');
    expect(getServerUrl('http://192.168.1.20:3001/ws', page)).toBe('ws://192.168.1.20:3001/ws');
  });

  test('from an HTTPS page a plain ws:// address becomes wss://, except on loopback', () => {
    const page = { protocol: 'https:', host: 'deadpan.example' };
    expect(getServerUrl('ws://table.example/ws', page)).toBe('wss://table.example/ws');
    expect(getServerUrl('http://table.example/ws', page)).toBe('wss://table.example/ws');
    expect(getServerUrl('wss://table.example/ws', page)).toBe('wss://table.example/ws');
    expect(getServerUrl('ws://localhost:3001/ws', page)).toBe('ws://localhost:3001/ws');
    expect(getServerUrl('ws://127.0.0.1:3001/ws', page)).toBe('ws://127.0.0.1:3001/ws');
    expect(getServerUrl('ws://table.example/ws', { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://table.example/ws');
  });

  test('derives the HTTP session endpoint from the WebSocket URL', () => {
    expect(getSessionUrl('ws://localhost:5173/ws')).toBe('http://localhost:5173/api/session');
    expect(getSessionUrl('wss://deadpan.example/ws')).toBe('https://deadpan.example/api/session');
    expect(getSessionUrl('https://deadpan.example/ws')).toBe('https://deadpan.example/api/session');
  });
});

describe('session token authentication & remembered player', () => {
  test('sends stored token and join fields in one hello message, then saves playerId and avatar', () => {
    const sockets: FakeSocket[] = [];
    const createSocket = vi.fn(() => { const s = new FakeSocket(); sockets.push(s); return s; });
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'stored.token' });
    const connection = createConnection({ url: 'ws://127.0.0.1:3001/ws', createSocket, storage });

    connection.connect({ name: 'Alex', avatar: '🦊' });
    expect(createSocket).toHaveBeenCalledWith('ws://127.0.0.1:3001/ws');
    sockets[0]!.open();
    expect(connection.getState().status).toBe('joining');
    expect(sockets[0]!.messages()).toEqual([
      { kind: 'hello', token: 'stored.token', name: 'Alex', avatar: '🦊' },
    ]);

    sockets[0]!.message({ kind: 'snapshot', snapshot: snapshot() });
    expect(connection.getState()).toMatchObject({
      status: 'connected',
      playerId: 'player-alex',
      avatar: '🦊',
      authRequired: false,
    });
    expect(storage.getItem(PLAYER_ID_STORAGE_KEY)).toBe('player-alex');
    expect(storage.getItem(AVATAR_STORAGE_KEY)).toBe('🦊');
  });

  test('loads remembered playerId and avatar from storage and clears playerId on unknown-player', () => {
    const sockets: FakeSocket[] = [];
    const storage = memoryStorage({
      [PLAYER_ID_STORAGE_KEY]: 'player-alex',
      [AVATAR_STORAGE_KEY]: '🦉',
    });
    const connection = createConnection({
      url: 'ws://127.0.0.1:3001/ws',
      createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
      storage,
    });
    expect(connection.getState()).toMatchObject({ playerId: 'player-alex', avatar: '🦉' });

    connection.connect({ playerId: 'player-alex', avatar: '🦉' });
    sockets[0]!.open();
    expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', playerId: 'player-alex', avatar: '🦉' }]);

    sockets[0]!.message({ kind: 'error', code: 'unknown-player', message: 'Player not found.' });
    expect(storage.getItem(PLAYER_ID_STORAGE_KEY)).toBeNull();
    expect(connection.getState()).toMatchObject({
      status: 'disconnected',
      playerId: null,
      error: { code: 'unknown-player', message: 'Player not found.' },
    });
  });

  test('clears an invalid token and sets authRequired on unauthorized error', () => {
    const sockets: FakeSocket[] = [];
    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: 'expired.token' });
    const connection = createConnection({
      url: 'ws://127.0.0.1:3001/ws',
      createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
      storage,
    });

    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Session expired.' });
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    // No error: the prompt says what happened, in the page's own words (#36).
    expect(connection.getState()).toMatchObject({
      status: 'disconnected', authRequired: true, sessionRejected: true, gate: 'required', error: null,
    });
  });

  test('a hello refused with no session to send is a first visit, not a rejected session', () => {
    const { connection, sockets } = setup('ws://127.0.0.1:3001/ws');
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Session expired or invalid. Enter the table password.' });
    expect(connection.getState()).toMatchObject({
      status: 'disconnected', authRequired: true, sessionRejected: false, gate: 'required', error: null,
    });
  });

  test('a hello accepted with no session shows the server is not gated', () => {
    const { connection } = connected();
    expect(connection.getState()).toMatchObject({ gate: 'open', authRequired: false });
  });

  test('checkGate asks the server whether a password is required, and prompts a browser with no session', async () => {
    const gateReply = (body: unknown, status = 200) => vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
    const make = (fetchImpl: typeof fetch, stored: Record<string, string> = {}) => createConnection({
      url: 'wss://deadpan.example/ws', createSocket: () => new FakeSocket(), storage: memoryStorage(stored), fetchImpl,
    });

    const required = gateReply({ passwordRequired: true });
    const first = make(required);
    expect(first.getState()).toMatchObject({ gate: 'unknown', authRequired: false, sessionRejected: false });
    await first.checkGate();
    expect(required).toHaveBeenCalledWith('https://deadpan.example/api/session', { method: 'GET' });
    expect(first.getState()).toMatchObject({ gate: 'required', authRequired: true, sessionRejected: false, error: null });
    // Known for the page's lifetime: it is not asked again.
    await first.checkGate();
    expect(required).toHaveBeenCalledTimes(1);

    // A stored session is not judged here: it is tried at the first hello.
    const returning = make(gateReply({ passwordRequired: true }), { [SESSION_STORAGE_KEY]: 'stored.token' });
    await returning.checkGate();
    expect(returning.getState()).toMatchObject({ gate: 'required', authRequired: false });

    const open = make(gateReply({ passwordRequired: false }));
    await open.checkGate();
    expect(open.getState()).toMatchObject({ gate: 'open', authRequired: false });
  });

  test('checkGate leaves the gate unknown when the server cannot say, and asks again next time', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(new Response('Method not allowed.', { status: 405 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ passwordRequired: 'yes' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ passwordRequired: true }), { status: 200 }));
    const connection = createConnection({
      url: 'ws://127.0.0.1:3001/ws', createSocket: () => new FakeSocket(), storage: null, fetchImpl,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await connection.checkGate();
      expect(connection.getState()).toMatchObject({ gate: 'unknown', authRequired: false });
    }
    await connection.checkGate();
    expect(connection.getState().gate).toBe('required');
  });

  test('a late gate answer raises no prompt on a page that cannot use one', async () => {
    const late = () => {
      let answer!: () => void;
      const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => {
        answer = () => resolve(new Response(JSON.stringify({ passwordRequired: true }), { status: 200 }));
      }));
      const sockets: FakeSocket[] = [];
      const connection = createConnection({
        url: 'ws://127.0.0.1:3001/ws', storage: null, fetchImpl, lifecycle: null,
        createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
      });
      const checked = connection.checkGate();
      connection.connect({ name: 'Alex', avatar: '🦊' });
      sockets[0]!.open();
      return { connection, socket: sockets[0]!, settle: async () => { answer(); await checked; } };
    };

    // Out of date: the reloaded page asks again.
    const stale = late();
    stale.socket.closed(CLOSE_CODES.versionMismatch);
    await stale.settle();
    expect(stale.connection.getState()).toMatchObject({ stopped: 'reload', gate: 'required', authRequired: false });

    // Night over: Rejoin sends a hello, and a refusal asks then.
    const over = late();
    over.socket.message({ kind: 'snapshot', snapshot: snapshot() });
    over.socket.closed(CLOSE_CODES.nightOver);
    await over.settle();
    expect(over.connection.getState()).toMatchObject({ stopped: 'night-over', authRequired: false });

    // Connected, seated or watching: there is nothing to unlock.
    const seated = late();
    seated.socket.message({ kind: 'snapshot', snapshot: snapshot() });
    await seated.settle();
    expect(seated.connection.getState()).toMatchObject({ status: 'connected', authRequired: false });
    const watcher = late();
    watcher.socket.message({
      kind: 'snapshot', snapshot: snapshot({ mySeat: null }), watching: { id: 'player-alex', name: 'Alex', avatar: '🦊' },
    });
    await watcher.settle();
    expect(watcher.connection.getState()).toMatchObject({ status: 'connected', authRequired: false });
  });

  test('a server that answers the password with "no gate here" needs no password', async () => {
    const fetchImpl = vi.fn<typeof fetch>((_url, init) => Promise.resolve(init?.method === 'GET'
      ? new Response(JSON.stringify({ passwordRequired: true }), { status: 200 })
      : new Response(JSON.stringify({ error: 'Password gate is not enabled.' }), { status: 404 })));
    const storage = memoryStorage();
    const connection = createConnection({ url: 'ws://127.0.0.1:3001/ws', createSocket: () => new FakeSocket(), storage, fetchImpl });
    await connection.checkGate();
    expect(connection.getState()).toMatchObject({ gate: 'required', authRequired: true });
    expect(await connection.authenticate('river')).toEqual({ ok: true });
    expect(connection.getState()).toMatchObject({ gate: 'open', authRequired: false, sessionRejected: false });
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  test('concurrent checkGate calls share one request', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify({ passwordRequired: false }), { status: 200 })));
    const connection = createConnection({ url: 'ws://127.0.0.1:3001/ws', createSocket: () => new FakeSocket(), storage: null, fetchImpl });
    await Promise.all([connection.checkGate(), connection.checkGate()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('authenticate exchanges a password for a token, stores it, and surfaces errors', async () => {
    const storage = memoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Incorrect password.' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'fresh.token' }), { status: 200 }));
    const connection = createConnection({
      url: 'wss://deadpan.example/ws',
      createSocket: () => new FakeSocket(),
      storage,
      fetchImpl,
    });

    expect(await connection.authenticate('wrong')).toEqual({ ok: false, failure: 'wrong-password' });
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    expect(await connection.authenticate('river')).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenLastCalledWith('https://deadpan.example/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBe('fresh.token');
    expect(connection.getState()).toMatchObject({ authRequired: false, sessionRejected: false, gate: 'required' });
  });

  test('keeps the token in memory when storage is unavailable or throws', async () => {
    const throwingStorage: TokenStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('blocked'); },
    };

    for (const storage of [null, throwingStorage]) {
      const sockets: FakeSocket[] = [];
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'mem.token' }), { status: 200 }));
      const connection = createConnection({
        url: 'ws://127.0.0.1:3001/ws',
        createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
        storage,
        fetchImpl,
      });

      expect(await connection.authenticate('river')).toEqual({ ok: true });
      connection.connect({ name: 'Alex', avatar: '🦊' });
      sockets[0]!.open();
      expect(connection.getState().status).toBe('joining');
      expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', token: 'mem.token', name: 'Alex', avatar: '🦊' }]);

      // Clearing on unauthorized also drops the in-memory token.
      sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Expired.' });
      expect(connection.getState().authRequired).toBe(true);
      connection.connect({ name: 'Alex', avatar: '🦊' });
      sockets[1]!.open();
      expect(sockets[1]!.messages()).toEqual([{ kind: 'hello', name: 'Alex', avatar: '🦊' }]);
    }
  });

  test('authenticate surfaces network failures, non-JSON error responses, and invalid token payloads', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Too many password attempts. Try again later.' }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: '' }), { status: 200 }));
    const connection = createConnection({
      url: 'ws://127.0.0.1:3001/ws',
      createSocket: () => new FakeSocket(),
      storage: null,
      fetchImpl,
    });

    expect(await connection.authenticate('river')).toEqual({ ok: false, failure: 'unreachable' });
    expect(await connection.authenticate('river')).toEqual({ ok: false, failure: 'failed' });
    expect(await connection.authenticate('river')).toEqual({ ok: false, failure: 'rate-limited' });
    expect(await connection.authenticate('river')).toEqual({ ok: false, failure: 'failed' });
  });
});

describe('connection lifecycle and joining', () => {
  test('does not connect automatically and has stable observable state between updates', () => {
    const { connection, createSocket } = setup();
    const state = connection.getState();
    expect(state).toMatchObject({ status: 'disconnected', snapshot: null, pending: null, error: null });
    expect(connection.getState()).toBe(state);
    expect(createSocket).not.toHaveBeenCalled();
    expect(connection.deal(0)).toBe(false);
    expect(connection.act({ kind: 'fold' }, 0)).toBe(false);
  });

  test('sends hello once after opening and waits for the private snapshot before enabling requests', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Sam', avatar: '🐼' });
    const socket = sockets[0]!;
    expect(connection.getState()).toMatchObject({ status: 'connecting', avatar: '🐼' });
    expect(socket.sent).toEqual([]);
    socket.open();
    socket.open();
    expect(socket.messages()).toEqual([{ kind: 'hello', name: 'Sam', avatar: '🐼' }]);
    expect(connection.getState().status).toBe('joining');
    expect(connection.deal(0)).toBe(false);
    socket.message({ kind: 'snapshot', snapshot: snapshot({ mySeat: 1 }) });
    expect(connection.getState()).toMatchObject({
      status: 'connected', playerId: 'player-sam', avatar: '🐼', snapshot: snapshot({ mySeat: 1 }), pending: null,
    });
  });

  test('notifies subscribers only on updates and supports unsubscribing', () => {
    const { connection } = setup();
    const listener = vi.fn();
    const unsubscribe = connection.subscribe(listener);
    connection.connect({ name: 'Alex', avatar: '🦊' });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    connection.disconnect();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('surfaces a join rejection, closes that socket, and allows trying another player', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'player-in-use', message: 'Alex is already connected.' });
    expect(connection.getState()).toMatchObject({
      status: 'disconnected', pending: null,
      error: { code: 'player-in-use', message: 'Alex is already connected.' },
    });
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
    connection.connect({ name: 'Sam', avatar: '🐼' });
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot({ mySeat: 1 }) });
    expect(connection.getState().status).toBe('connected');
  });

  test('reports socket creation failure without exposing thrown details', () => {
    const connection = createConnection({
      createSocket: () => { throw new Error('private implementation detail'); },
      storage: null,
    });
    expect(() => connection.connect({ name: 'Alex', avatar: '🦊' })).not.toThrow();
    expect(connection.getState()).toMatchObject({ status: 'disconnected', pending: null });
    expect(connection.getState().error?.message).not.toContain('private implementation detail');
    expect(connection.getState().error?.code).toBe('connection-error');
  });
});

describe('authoritative requests and revisions', () => {
  test('tags a deal with the displayed revision, allows only one pending request, and never deals optimistically', () => {
    const { connection, socket } = connected();
    const before = connection.getState().snapshot;
    expect(connection.deal(0)).toBe(true);
    expect(connection.getState().pending).toEqual({ kind: 'deal', expectedSeq: 0, requestId: 1 });
    expect(connection.getState().snapshot).toBe(before);
    expect(connection.deal(0)).toBe(false);
    expect(connection.act({ kind: 'fold' }, 0)).toBe(false);
    expect(socket.messages()).toEqual([
      { kind: 'hello', name: 'Alex', avatar: '🦊' }, { kind: 'deal', expectedSeq: 0, requestId: 1 },
    ]);
    socket.message({ kind: 'snapshot', snapshot: snapshot() });
    expect(connection.getState().pending).not.toBeNull();
    socket.message({ kind: 'snapshot', snapshot: playing(), replyTo: 1 });
    expect(connection.getState()).toMatchObject({ snapshot: playing(), pending: null });
  });

  test('tags actions without identity and waits for a newer authoritative snapshot', () => {
    const { connection, socket } = connected(playing());
    const before = connection.getState().snapshot;
    expect(connection.act({ kind: 'raise', to: 60 }, 1)).toBe(true);
    expect(connection.getState().snapshot).toBe(before);
    expect(connection.getState().pending).toEqual({ kind: 'act', expectedSeq: 1, requestId: 1 });
    expect(connection.act({ kind: 'fold' }, 1)).toBe(false);
    expect(socket.messages()[1]).toEqual({ kind: 'act', expectedSeq: 1, action: { kind: 'raise', to: 60 }, requestId: 1 });
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 2, turn: { seat: 1, clock: null }, legalActions: null }), replyTo: 1 });
    expect(connection.getState().pending).toBeNull();
    expect(connection.getState().snapshot?.seq).toBe(2);
  });

  test('rejects callbacks from an older rendered revision rather than tagging them with the latest revision', () => {
    const { connection, socket } = connected(playing({ seq: 3 }));
    expect(connection.act({ kind: 'call' }, 2)).toBe(false);
    expect(connection.deal(2)).toBe(false);
    expect(socket.sent).toHaveLength(1);
    expect(connection.getState().pending).toBeNull();
  });

  test('does not submit betting for a waiting, completed, nonacting, or nonactionable viewer', () => {
    for (const view of [
      snapshot(),
      playing({ handStatus: 'complete' }),
      playing({ turn: { seat: 1, clock: null } }),
      playing({ legalActions: null }),
    ]) {
      const { connection, socket } = connected(view);
      expect(connection.act({ kind: 'fold' }, view.seq)).toBe(false);
      expect(socket.sent).toHaveLength(1);
    }
  });

  test('offers manual dealing only outside an active hand and leaves funds/connections to server validation', () => {
    const active = connected(playing());
    expect(active.connection.deal(1)).toBe(false);
    const complete = connected(snapshot({ seq: 8, handStatus: 'complete' }));
    expect(complete.connection.deal(8)).toBe(true);
  });

  test('shows request errors without changing the snapshot, clears pending, and permits retry', () => {
    const { connection, socket } = connected();
    const before = connection.getState().snapshot;
    connection.deal(0);
    socket.message({ kind: 'error', code: 'cannot-deal', message: 'Both players must be connected.', replyTo: 1 });
    expect(connection.getState()).toMatchObject({
      status: 'connected', pending: null,
      error: { code: 'cannot-deal', message: 'Both players must be connected.' },
    });
    expect(connection.getState().snapshot).toBe(before);
    expect(connection.deal(0)).toBe(true);
    expect(connection.getState().error).toBeNull();
  });

  test('ignores older snapshots within the same connection', () => {
    const { connection, socket } = connected(playing({ seq: 5 }));
    const before = connection.getState().snapshot;
    connection.act({ kind: 'call' }, 5);
    socket.message({ kind: 'snapshot', snapshot: snapshot({ seq: 4 }) });
    expect(connection.getState().snapshot).toBe(before);
    expect(connection.getState().pending).not.toBeNull();
  });

  test('accepts unsolicited authoritative updates without submitting or calculating anything', () => {
    const { connection, socket } = connected();
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 9 }) });
    expect(connection.getState().snapshot).toEqual(playing({ seq: 9 }));
    expect(socket.messages()).toEqual([{ kind: 'hello', name: 'Alex', avatar: '🦊' }]);
  });

  test('opponent updates cannot acknowledge our request or unlock a second submission', () => {
    const { connection, socket } = connected(snapshot({ seq: 5 }));
    connection.deal(5);
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 6 }) });
    expect(connection.getState().snapshot?.seq).toBe(6);
    expect(connection.getState().pending?.requestId).toBe(1);
    expect(connection.act({ kind: 'call' }, 6)).toBe(false);
    socket.message({ kind: 'error', code: 'stale-state', message: 'Old deal rejected.', replyTo: 1 });
    expect(connection.getState().pending).toBeNull();
    expect(connection.act({ kind: 'call' }, 6)).toBe(true);
    expect(connection.getState().pending?.requestId).toBe(2);

    socket.message({ kind: 'error', code: 'stale-state', message: 'Late old error.', replyTo: 1 });
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 6 }) }); // presence only
    expect(connection.getState().pending?.requestId).toBe(2);
    expect(connection.getState().error).toBeNull();
    expect(connection.act({ kind: 'call' }, 6)).toBe(false);
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 7 }), replyTo: 2 });
    expect(connection.getState().pending).toBeNull();
  });

  test('only a matching response resolves pending, including an acknowledgement older than the latest view', () => {
    const { connection, socket } = connected(playing({ seq: 5 }));
    connection.act({ kind: 'call' }, 5);
    socket.message({ kind: 'error', code: 'invalid-message', message: 'Uncorrelated diagnostic.' });
    expect(connection.getState().pending?.requestId).toBe(1);
    expect(connection.getState().error).toBeNull();
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 8 }) });
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 7 }), replyTo: 1 });
    expect(connection.getState().snapshot?.seq).toBe(8);
    expect(connection.getState().pending).toBeNull();
    socket.message({ kind: 'error', code: 'illegal-action', message: 'Late duplicate error.', replyTo: 1 });
    expect(connection.getState().error).toBeNull();
  });

  test('rejected requests retried at the same revision get distinct IDs', () => {
    const { connection, socket } = connected();
    connection.deal(0);
    socket.message({ kind: 'error', code: 'cannot-deal', message: 'Wait for Sam.', replyTo: 1 });
    connection.deal(0);
    expect(socket.messages()[2]).toMatchObject({ kind: 'deal', requestId: 2, expectedSeq: 0 });
    socket.message({ kind: 'error', code: 'cannot-deal', message: 'Old retry response.', replyTo: 1 });
    expect(connection.getState().pending?.requestId).toBe(2);
  });
});

describe('disconnect, replacement, and disposal', () => {
  test('connection loss retains the last snapshot, clears pending, and disables submissions while it reconnects', () => {
    const { connection, socket, createSocket } = connected(playing());
    const before = connection.getState().snapshot;
    connection.act({ kind: 'fold' }, 1);
    socket.closed();
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', pending: null, error: null });
    expect(connection.getState().snapshot).toBe(before);
    expect(connection.deal(1)).toBe(false);
    expect(connection.act({ kind: 'fold' }, 1)).toBe(false);
    expect(createSocket).toHaveBeenCalledTimes(1);
    connection.dispose();
  });

  test('manual disconnect is silent, retains display, and disables requests', () => {
    const { connection, socket } = connected(playing());
    const before = connection.getState().snapshot;
    connection.disconnect();
    expect(connection.getState()).toMatchObject({ status: 'disconnected', pending: null, error: null });
    expect(connection.getState().snapshot).toBe(before);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(connection.act({ kind: 'fold' }, 1)).toBe(false);
  });

  test('treats socket errors and send failures as a lost connection without changing game data', () => {
    const failed = connected(playing());
    failed.socket.fail();
    expect(failed.connection.getState().status).toBe('reconnecting');
    expect(failed.socket.close).toHaveBeenCalledTimes(1);
    failed.connection.dispose();
    const { connection, socket } = connected(playing());
    const before = connection.getState().snapshot;
    socket.send.mockImplementation(() => { throw new Error('private failure'); });
    expect(() => connection.act({ kind: 'call' }, 1)).not.toThrow();
    expect(connection.getState()).toMatchObject({ status: 'reconnecting', pending: null });
    expect(connection.getState().snapshot).toBe(before);
    expect(JSON.stringify(connection.getState())).not.toContain('private failure');
    connection.dispose();
  });

  test('does not send if the socket has already stopped being open', () => {
    const { connection, socket } = connected(playing());
    socket.readyState = 2;
    expect(connection.act({ kind: 'call' }, 1)).toBe(false);
    expect(socket.sent).toHaveLength(1);
    expect(connection.getState().status).toBe('reconnecting');
    connection.dispose();
  });

  test('manual reconnect waits for hello reply and accepts a reset server revision', () => {
    const { connection, socket, sockets } = connected(playing({ seq: 12 }));
    socket.closed();
    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    expect(connection.getState().snapshot?.seq).toBe(12);
    expect(connection.act({ kind: 'call' }, 12)).toBe(false);
    sockets[1]!.open();
    expect(connection.getState().status).toBe('joining');
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() });
    expect(connection.getState()).toMatchObject({ status: 'connected', snapshot: snapshot() });
  });

  test('replacing an identity clears its private view and ignores all late events from the old socket', () => {
    const { connection, socket, sockets } = connected(playing());
    const late = {
      open: socket.onopen, message: socket.onmessage, error: socket.onerror, close: socket.onclose,
    };
    connection.connect({ name: 'Sam', avatar: '🐼' });
    expect(connection.getState().snapshot).toBeNull();
    expect(socket.close).toHaveBeenCalledTimes(1);
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot({ mySeat: 1 }) });
    const before = connection.getState();
    late.open?.(new Event('open'));
    late.message?.({ data: JSON.stringify({ kind: 'snapshot', snapshot: playing({ seq: 99 }) }) } as MessageEvent);
    late.error?.(new Event('error'));
    late.close?.({} as CloseEvent);
    expect(connection.getState()).toBe(before);
    expect(socket.sent).toHaveLength(1);
  });

  test('disposal closes and invalidates the socket, including already queued callbacks', () => {
    const { connection, socket, createSocket } = connected(playing());
    const lateMessage = socket.onmessage;
    const lateClose = socket.onclose;
    connection.dispose();
    const before = connection.getState();
    lateMessage?.({ data: JSON.stringify({ kind: 'snapshot', snapshot: playing({ seq: 99 }) }) } as MessageEvent);
    lateClose?.({} as CloseEvent);
    connection.connect({ name: 'Sam', avatar: '🐼' });
    expect(connection.getState()).toBe(before);
    expect(connection.getState().status).toBe('disconnected');
    expect(connection.act({ kind: 'call' }, 1)).toBe(false);
    expect(createSocket).toHaveBeenCalledTimes(1);
  });
});

describe('unexpected network responses', () => {
  test.each([
    'not JSON',
    'null',
    '{"kind":"unknown"}',
    '{"kind":"error","code":"cannot-deal","message":{"secret":"not a string"}}',
    '{"kind":"error","code":"unknown","message":"not a known error"}',
    '{"kind":"snapshot","snapshot":{"seq":2}}',
    JSON.stringify({ kind: 'snapshot', snapshot: playing({ seq: -1 }) }),
    JSON.stringify({ kind: 'snapshot', snapshot: playing({ turn: { seat: 0, clock: { turnTimeMs: 0, timeBankFullMs: 0, turnRemainingMs: 0, timeBankRemainingMs: 0 } } }) }),
  ])('fails closed on malformed input without replacing the previous snapshot: %s', (data) => {
    const { connection, socket } = connected(playing());
    const before = connection.getState().snapshot;
    connection.act({ kind: 'call' }, 1);
    expect(() => socket.receive(data)).not.toThrow();
    expect(connection.getState()).toMatchObject({ status: 'disconnected', pending: null });
    expect(connection.getState().error?.code).toBe('invalid-response');
    expect(connection.getState().snapshot).toBe(before);
  });

  test('does not accept a private snapshot belonging to a different player when resuming by playerId', () => {
    const { connection, sockets } = setup();
    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'snapshot', snapshot: snapshot({ mySeat: 1 }) });
    expect(connection.getState()).toMatchObject({ status: 'disconnected', snapshot: null });
    expect(connection.getState().error?.code).toBe('invalid-response');
  });
});

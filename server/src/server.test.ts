import { afterEach, describe, expect, test, vi } from 'vitest';
import { Server as HttpServer } from 'node:http';
import WebSocket from 'ws';
import type { ClientMessage, ServerMessage, TableSnapshot } from '@deadpan/shared';
import { startServer } from './server';
import { TableRoom } from './room';
import { ACES_BOARD, riggedRandom, seededRandom } from './engine/test-fixtures';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { fakeTurnTimer } from './turnClock.test-support';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type Intent = ClientMessage
  | Omit<Extract<ClientMessage, { kind: 'deal' }>, 'requestId'>
  | Omit<Extract<ClientMessage, { kind: 'act' }>, 'requestId'>;

async function start(room = new TableRoom({ settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: fakeTurnTimer().timer })) {
  const server = await startServer({ port: 0, room });
  cleanups.push(server.close);
  return server;
}

async function connect(port: number, origin?: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin === undefined ? {} : { origin });
  let requestCounter = 0;
  const queue: ServerMessage[] = [];
  let receive: ((message: ServerMessage) => void) | undefined;
  socket.on('message', (raw) => {
    const message: ServerMessage = JSON.parse(raw.toString());
    if (receive) { const resolve = receive; receive = undefined; resolve(message); }
    else queue.push(message);
  });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  return {
    socket,
    send: (message: Intent | string) => {
      const wire = typeof message === 'string' || message.kind === 'hello' ? message : {
        ...message, requestId: 'requestId' in message ? message.requestId : ++requestCounter,
      };
      socket.send(typeof wire === 'string' ? wire : JSON.stringify(wire));
    },
    next: async (): Promise<ServerMessage> => {
      if (queue.length) return queue.shift()!;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { receive = undefined; reject(new Error('Expected a server message')); }, 2000);
        receive = (message) => { clearTimeout(timeout); resolve(message); };
      });
    },
    close: () => new Promise<void>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) return resolve();
      socket.once('close', () => resolve()); socket.close();
    }),
  };
}

async function snapshot(client: Awaited<ReturnType<typeof connect>>): Promise<TableSnapshot> {
  const message = await client.next();
  expect(message.kind).toBe('snapshot');
  if (message.kind !== 'snapshot') throw new Error('Expected snapshot');
  return message.snapshot;
}

async function players(port: number) {
  const a = await connect(port); const b = await connect(port);
  a.send({ kind: 'hello', name: 'Alex', avatar: '🦊' });
  const aView = await snapshot(a);
  b.send({ kind: 'hello', name: 'Sam', avatar: '🐼' });
  await Promise.all([snapshot(a), snapshot(b)]);
  return { a, b, alexId: aView.seats[0]!.player!.id };
}

describe('local WebSocket transport', () => {
  test('binds loopback only, rejects duplicate control, and resumes the current view on a fresh connection', async () => {
    const server = await start();
    expect(server.host).toBe('127.0.0.1');
    const { a, b, alexId } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    const [before] = await Promise.all([snapshot(a), snapshot(b)]);
    const duplicate = await connect(server.port);
    duplicate.send({ kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(await duplicate.next()).toMatchObject({ kind: 'error', code: 'player-in-use' });
    await a.close();
    const fresh = await connect(server.port);
    fresh.send({ kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(await snapshot(fresh)).toEqual(before);
  });

  test('a complete two-socket hand, rejection, payout and another deal use shared revisions and private views', async () => {
    const server = await start();
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    let [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    expect([av.seq, bv.seq]).toEqual([1, 1]);
    expect(av.seats[1]?.player?.cards.kind).toBe('hidden');
    expect(bv.seats[0]?.player?.cards.kind).toBe('hidden');
    b.send({ kind: 'act', expectedSeq: 1, action: { kind: 'call' } });
    expect(await b.next()).toMatchObject({ kind: 'error', code: 'not-your-turn' });
    a.send({ kind: 'act', expectedSeq: 1, action: { kind: 'call' } });
    [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    a.send({ kind: 'act', expectedSeq: 1, action: { kind: 'call' } });
    expect(await a.next()).toMatchObject({ kind: 'error', code: 'stale-state' });
    for (let step = 0; av.handStatus === 'playing'; step++) {
      expect(step).toBeLessThan(20);
      const actor = av.turn!.seat === 0 ? a : b;
      const view = av.turn!.seat === 0 ? av : bv;
      actor.send({ kind: 'act', expectedSeq: view.seq, action: { kind: view.legalActions!.canCheck ? 'check' : 'call' } });
      [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
      expect(av.seq).toBe(bv.seq);
    }
    expect(av).toMatchObject({ handStatus: 'complete', street: 'showdown', turn: null, pots: [] });
    expect(av.seats.every((seat) => seat.player?.cards.kind === 'shown')).toBe(true);
    expect(av.seats.reduce((sum, seat) => sum + seat.player!.stack, 0)).toBe(2000);
    const finalStacks = av.seats.map((seat) => seat.player!.stack);
    b.send({ kind: 'deal', expectedSeq: bv.seq });
    [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    expect(av.buttonSeat).toBe(1);
    expect(av.seats.map((seat) => seat.player?.stack)).toEqual([finalStacks[0]! - 10, finalStacks[1]! - 5]);
    expect(av.winners).toEqual([]);
  });

  test('malformed text, binary, spoofed identities and invalid amounts do not break the next valid request', async () => {
    const server = await start();
    const a = await connect(server.port);
    for (const raw of ['{', '{"kind":"hello","name":"","avatar":"🦊"}', '{"kind":"deal","expectedSeq":-1}']) {
      a.send(raw);
      expect(await a.next()).toEqual({ kind: 'error', code: 'invalid-message', message: 'Invalid message.' });
    }
    a.socket.send(Buffer.from('{}'));
    expect(await a.next()).toMatchObject({ kind: 'error', code: 'invalid-message' });
    a.send({ kind: 'hello', name: 'Alex', avatar: '🦊' });
    expect((await snapshot(a)).seq).toBe(0);
    const b = await connect(server.port);
    b.send({ kind: 'hello', name: 'Sam', avatar: '🐼' }); await Promise.all([snapshot(a), snapshot(b)]);
    a.send({ kind: 'deal', expectedSeq: 0 }); await Promise.all([snapshot(a), snapshot(b)]);
    a.send('{"kind":"act","expectedSeq":1,"requestId":200,"playerId":"dev-b","action":{"kind":"fold"}}');
    expect(await a.next()).toMatchObject({ kind: 'error', code: 'invalid-message' });
    a.send('{"kind":"act","expectedSeq":1,"requestId":201,"action":{"kind":"raise","to":60.5}}');
    expect(await a.next()).toMatchObject({ kind: 'error', code: 'invalid-message' });
    a.send({ kind: 'act', expectedSeq: 1, action: { kind: 'fold' } });
    const [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    expect(av.seq).toBe(2); expect(bv.seq).toBe(2);
    expect(av.seats[1]?.player?.cards.kind).toBe('hidden');
    expect(av.winners[0]?.bestCards).toEqual([]);
  });

  test('all-in completion and a busted player are handled by the real server', async () => {
    const server = await start(new TableRoom({
      settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 },
      stacks: [100, 100], randomProvider: riggedRandom([['As', 'Ah'], ['Kc', 'Kd']], ACES_BOARD),
      turnTimer: fakeTurnTimer().timer,
    }));
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 }); await Promise.all([snapshot(a), snapshot(b)]);
    a.send({ kind: 'act', expectedSeq: 1, action: { kind: 'raise', to: 100 } });
    await Promise.all([snapshot(a), snapshot(b)]);
    b.send({ kind: 'act', expectedSeq: 2, action: { kind: 'call' } });
    const [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    expect(av).toMatchObject({ seq: 3, handStatus: 'complete', turn: null, board: expect.any(Array) });
    expect(av.board).toHaveLength(5);
    expect(av.seats.map((seat) => seat.player?.stack)).toEqual([200, 0]);
    expect(av.seats.map((seat) => seat.player?.status)).toEqual(['active', 'out']);
    // The player with no chips is out for the night (#10); the one with chips has nobody to deal to.
    b.send({ kind: 'deal', expectedSeq: bv.seq });
    expect(await b.next()).toMatchObject({ kind: 'error', code: 'illegal-action' });
    a.send({ kind: 'deal', expectedSeq: av.seq });
    expect(await a.next()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
  });

  test('a turn that runs out is acted on by the server and published to every socket, on fake time', async () => {
    const time = fakeTurnTimer();
    const server = await start(new TableRoom({
      settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: time.timer,
    }));
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    const [dealt] = await Promise.all([snapshot(a), snapshot(b)]);
    expect(dealt.turn!.clock).toEqual({
      turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000,
    });
    const slow = dealt.turn!.seat;
    time.advance(90_000);
    const [av, bv] = await Promise.all([snapshot(a), snapshot(b)]);
    expect(av.seq).toBe(dealt.seq + 1);
    expect(bv.seq).toBe(dealt.seq + 1);
    expect(av.handStatus).toBe('complete');
    expect(av.seats[slow]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout' });
    expect(time.live()).toHaveLength(0);
  });

  test('sync is answered over the socket with the time left now, to the asker alone', async () => {
    const time = fakeTurnTimer();
    const server = await start(new TableRoom({
      settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: time.timer,
    }));
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    const [dealt] = await Promise.all([snapshot(a), snapshot(b)]);
    time.skip(20_000);
    a.send({ kind: 'sync', requestId: 41 });
    expect(await a.next()).toMatchObject({
      kind: 'snapshot', replyTo: 41,
      snapshot: { seq: dealt.seq, turn: { seat: dealt.turn!.seat, clock: { turnRemainingMs: 10_000, timeBankRemainingMs: 60_000 } } },
    });
    // The next thing the other player hears is the reply to their own request, not a copy of that answer.
    b.send({ kind: 'sync', requestId: 7 });
    expect(await b.next()).toMatchObject({ kind: 'snapshot', replyTo: 7 });
  });

  test('closing the server stops the turn clock', async () => {
    const time = fakeTurnTimer();
    const server = await start(new TableRoom({
      settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: time.timer,
    }));
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    await Promise.all([snapshot(a), snapshot(b)]);
    expect(time.live()).toHaveLength(1);
    await server.close();
    expect(time.live()).toHaveLength(0);
  });

  test('when the night ends every socket is closed with the night-over code, and the next hello opens a new night', async () => {
    const time = fakeTurnTimer();
    const server = await start(new TableRoom({
      settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: time.timer, nightClock: time.clock,
    }));
    const { a, b, alexId } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0 });
    await Promise.all([snapshot(a), snapshot(b)]);
    const closed = [a, b].map((client) => new Promise<[number, string]>((resolve) => {
      client.socket.once('close', (code, reason) => resolve([code, reason.toString()]));
    }));
    // The turn clock ends the hand within two minutes; three hours after that the repeating check
    // finds the night idle. Nothing is sent first: the close code says it all.
    time.advance(3 * 60 * 60_000 + 3 * 60_000);
    expect(await Promise.all(closed)).toEqual([[4410, 'Night over'], [4410, 'Night over']]);
    expect(time.nightChecks()).toHaveLength(0);

    const again = await connect(server.port);
    again.send({ kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(await snapshot(again)).toMatchObject({ seq: 0, handStatus: 'waiting', mySeat: 0, seats: [{ player: { id: alexId, stack: 1000 } }, { player: null }] });
    // Closing the server stops the new night's check as well.
    expect(time.nightChecks()).toHaveLength(1);
    await server.close();
    expect(time.nightChecks()).toHaveLength(0);
  });

  test('allows loopback browser origins and native clients, but rejects foreign and opaque origins', async () => {
    const server = await start();
    for (const origin of ['https://evil.example', 'http://localhost.evil.example:5173', 'null']) {
      await expect(connect(server.port, origin)).rejects.toThrow('Unexpected server response: 401');
    }
    const local = await connect(server.port, 'http://localhost:5174');
    local.send({ kind: 'hello', name: 'Alex', avatar: '🦊' });
    expect((await snapshot(local)).mySeat).toBe(0);
    const native = await connect(server.port);
    native.send({ kind: 'hello', name: 'Sam', avatar: '🐼' });
    await Promise.all([snapshot(local), snapshot(native)]);
  });

  test('server errors after listening are reported without crashing or dropping the table', async () => {
    const emit = vi.spyOn(HttpServer.prototype, 'emit');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await start();
    const raw = emit.mock.contexts.find((value) => value instanceof HttpServer) as HttpServer | undefined;
    expect(raw).toBeDefined();
    expect(() => raw!.emit('error', new Error('Simulated accept failure: EMFILE'))).not.toThrow();
    expect(log).toHaveBeenCalledWith('HTTP server error:', expect.any(Error));
    const { a, b } = await players(server.port);
    a.send({ kind: 'deal', expectedSeq: 0, requestId: 21 });
    const accepted = await a.next();
    expect(accepted).toMatchObject({ kind: 'snapshot', replyTo: 21, snapshot: { seq: 1 } });
    expect(await snapshot(b)).toMatchObject({ seq: 1, handStatus: 'playing' });
  });

  test('startup listen failures still reject rather than being swallowed by the runtime error handler', async () => {
    const server = await start();
    await expect(startServer({ port: server.port })).rejects.toThrow('EADDRINUSE');
  });

  test('password-gated WebSocket authenticates and joins in one hello message, survives password change, and rejects rotated secret', async () => {
    const SECRET_A = 'a'.repeat(32);
    const SECRET_B = 'b'.repeat(32);
    const server = await startServer({ port: 0, tablePassword: 'river', sessionSecret: SECRET_A });
    cleanups.push(server.close);

    // Unauthenticated hello (no token) is rejected and closed with 4401.
    const unauth = await connect(server.port);
    const unauthClose = new Promise<number>((resolve) => unauth.socket.once('close', (code) => resolve(code)));
    unauth.send({ kind: 'hello', name: 'Alex', avatar: '🦊' });
    expect(await unauth.next()).toMatchObject({ kind: 'error', code: 'unauthorized' });
    expect(await unauthClose).toBe(4401);

    // Invalid token in hello is rejected and closed with 4401.
    const badToken = await connect(server.port);
    const badClose = new Promise<number>((resolve) => badToken.socket.once('close', (code) => resolve(code)));
    badToken.send({ kind: 'hello', token: 'forged.token', name: 'Alex', avatar: '🦊' });
    expect(await badToken.next()).toMatchObject({ kind: 'error', code: 'unauthorized' });
    expect(await badClose).toBe(4401);

    // Obtain a real token via POST /api/session and connect in one round-trip.
    const res = await fetch(`http://127.0.0.1:${server.port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    const { token } = await res.json() as { token: string };

    const authed = await connect(server.port);
    authed.send({ kind: 'hello', token, name: 'Alex', avatar: '🦊' });
    expect((await snapshot(authed)).mySeat).toBe(0);
    await authed.close();
    await server.close();

    // Changing TABLE_PASSWORD alone keeps existing tokens valid after restart.
    const restarted = await startServer({ port: 0, tablePassword: 'new-password', sessionSecret: SECRET_A });
    cleanups.push(restarted.close);
    const resumed = await connect(restarted.port);
    resumed.send({ kind: 'hello', token, name: 'Alex', avatar: '🦊' });
    expect((await snapshot(resumed)).mySeat).toBe(0);
    await resumed.close();
    await restarted.close();

    // Rotating SESSION_SECRET logs everyone out.
    const rotated = await startServer({ port: 0, tablePassword: 'new-password', sessionSecret: SECRET_B });
    cleanups.push(rotated.close);
    const loggedOut = await connect(rotated.port);
    loggedOut.send({ kind: 'hello', token, name: 'Alex', avatar: '🦊' });
    expect(await loggedOut.next()).toMatchObject({ kind: 'error', code: 'unauthorized' });
  });

  test('closes unauthenticated sockets on malformed or binary frames, and rejects duplicate hello messages', async () => {
    const SECRET = 'a'.repeat(32);
    const server = await startServer({ port: 0, tablePassword: 'river', sessionSecret: SECRET });
    cleanups.push(server.close);

    for (const sendInvalid of [
      (c: Awaited<ReturnType<typeof connect>>) => c.send('{'),
      (c: Awaited<ReturnType<typeof connect>>) => c.send(JSON.stringify({ kind: 'hello', token: '', name: 'Alex', avatar: '🦊' })),
      (c: Awaited<ReturnType<typeof connect>>) => c.socket.send(Buffer.from('{}')),
    ]) {
      const client = await connect(server.port);
      const closed = new Promise<number>((resolve) => client.socket.once('close', (code) => resolve(code)));
      sendInvalid(client);
      expect(await client.next()).toMatchObject({ kind: 'error', code: 'unauthorized' });
      expect(await closed).toBe(4401);
    }

    const res = await fetch(`http://127.0.0.1:${server.port}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    const { token } = await res.json() as { token: string };

    const authed = await connect(server.port);
    authed.send({ kind: 'hello', token, name: 'Alex', avatar: '🦊' });
    expect((await snapshot(authed)).mySeat).toBe(0);
    authed.send({ kind: 'hello', token, name: 'Sam', avatar: '🐼' });
    expect(await authed.next()).toMatchObject({ kind: 'error', code: 'invalid-message' });
    await authed.close();
  });

  test('accepts a stale token in hello on an open development server and joins immediately', async () => {
    const server = await start();
    const client = await connect(server.port);
    client.send({ kind: 'hello', token: 'stale.dev.token', name: 'Alex', avatar: '🦊' });
    expect((await snapshot(client)).mySeat).toBe(0);
    await client.close();
  });
});

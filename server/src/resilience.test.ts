import { afterEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import { CLOSE_CODES, type HelloMessage, type ServerMessage, type TableSnapshot } from '@deadpan/shared';
import { signSessionToken } from './auth';
import { TableRoom } from './room';
import { startServer } from './server';
import { seededRandom } from './engine/test-fixtures';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { fakeTurnTimer } from './turnClock.test-support';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A heartbeat the test fires by hand, so nothing depends on how fast the runner is. */
function manualHeartbeat() {
  let tick: (() => void) | null = null;
  let cancelled = 0;
  return {
    timer: (run: () => void) => { tick = run; return () => { tick = null; cancelled++; }; },
    tick: () => { if (!tick) throw new Error('heartbeat is not running'); tick(); },
    running: () => tick !== null,
    cancelled: () => cancelled,
  };
}

async function start(options: Partial<Parameters<typeof startServer>[0]> = {}) {
  const server = await startServer({
    port: 0, room: new TableRoom({ settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2 }, randomProvider: seededRandom(), turnTimer: fakeTurnTimer().timer }), ...options,
  });
  cleanups.push(server.close);
  return server;
}

/** A real socket. `autoPong: false` is a phone that went to sleep: the TCP connection stays up but nothing answers. */
async function connect(port: number, { autoPong = true, origin }: { autoPong?: boolean; origin?: string } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { autoPong, ...(origin === undefined ? {} : { origin }) });
  const queue: ServerMessage[] = [];
  const waiting: ((message: ServerMessage) => void)[] = [];
  let heartbeats = 0;
  socket.on('message', (raw) => {
    const message: ServerMessage = JSON.parse(raw.toString());
    if (message.kind === 'heartbeat') { heartbeats++; return; }
    const resolve = waiting.shift();
    if (resolve) resolve(message); else queue.push(message);
  });
  const closed = new Promise<number>((resolve) => { socket.once('close', (code) => resolve(code)); });
  let pings = 0;
  let onPing: (() => void) | null = null;
  socket.on('ping', () => { pings++; onPing?.(); onPing = null; });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  cleanups.push(async () => { socket.terminate(); });
  const next = (): Promise<ServerMessage> => {
    if (queue.length) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Expected a server message')), 2000);
      waiting.push((message) => { clearTimeout(timeout); resolve(message); });
    });
  };
  return {
    socket, closed, next,
    pings: () => pings,
    heartbeats: () => heartbeats,
    /** Resolves when the next ping arrives. Call before the tick that sends it. */
    ping: () => new Promise<void>((resolve) => { onPing = resolve; }),
    send: (message: object) => socket.send(JSON.stringify(message)),
    /**
     * One round trip on this socket. Frames on a connection are ordered, so when
     * the reply arrives the server has processed everything sent before it,
     * including the automatic pong.
     */
    sync: async () => {
      socket.send('not json');
      expect(await next()).toMatchObject({ kind: 'error', code: 'invalid-message' });
    },
    snapshot: async (): Promise<TableSnapshot> => {
      const message = await next();
      if (message.kind !== 'snapshot') throw new Error(`Expected a snapshot, got ${JSON.stringify(message)}`);
      return message.snapshot;
    },
  };
}

const hello = (fields: Partial<HelloMessage> & ({ name: string } | { playerId: string })) =>
  ({ kind: 'hello', avatar: '🦊', ...fields });

/** Fires one heartbeat and waits until the client has seen its ping. */
async function beat(heartbeat: ReturnType<typeof manualHeartbeat>, client: Awaited<ReturnType<typeof connect>>) {
  const pinged = client.ping();
  heartbeat.tick();
  await pinged;
}

describe('heartbeat', () => {
  test('by default runs every 25 seconds', async () => {
    const intervals: number[] = [];
    const real = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) => {
      intervals.push(ms ?? 0);
      return real(run, ms);
    }) as typeof setInterval);
    try {
      await start();
    } finally {
      spy.mockRestore();
    }
    expect(intervals).toContain(25_000);
  });

  test('pings every connection, sends a heartbeat message the page can see, and keeps one that answers', async () => {
    const heartbeat = manualHeartbeat();
    const server = await start({ heartbeatTimer: heartbeat.timer });
    const client = await connect(server.port);
    client.send(hello({ name: 'Alex' }));
    await client.snapshot();
    for (let i = 0; i < 6; i++) {
      await beat(heartbeat, client);
      await client.sync();
    }
    expect(client.pings()).toBe(6);
    expect(client.heartbeats()).toBe(6);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  test('drops a connection that misses two pings, even before it said hello', async () => {
    const heartbeat = manualHeartbeat();
    const server = await start({ heartbeatTimer: heartbeat.timer });
    const silent = await connect(server.port, { autoPong: false });
    await beat(heartbeat, silent);
    await beat(heartbeat, silent);
    expect(silent.socket.readyState).toBe(WebSocket.OPEN);
    // Two pings went unanswered; the third tick drops it instead of pinging again.
    heartbeat.tick();
    expect(await silent.closed).toBe(1006);
    expect(silent.pings()).toBe(2);
  });

  test('a dead tab holds its player only until the ping timeout: peers see it disconnected and a new tab resumes the seat with its private cards', async () => {
    const heartbeat = manualHeartbeat();
    const server = await start({ heartbeatTimer: heartbeat.timer });
    const dead = await connect(server.port, { autoPong: false });
    dead.send(hello({ name: 'Alex' }));
    const alexId = (await dead.snapshot()).seats[0]!.player!.id;
    const sam = await connect(server.port);
    sam.send(hello({ name: 'Sam', avatar: '🐼' }));
    await Promise.all([dead.snapshot(), sam.snapshot()]);
    sam.send({ kind: 'deal', expectedSeq: 0, requestId: 1 });
    const [dealt] = await Promise.all([dead.snapshot(), sam.snapshot()]);
    expect(dealt.seats[0]!.player!.cards.kind).toBe('shown');

    // While the dead socket is still bound, a second tab is refused.
    const early = await connect(server.port);
    early.send(hello({ playerId: alexId, lastSeq: dealt.seq }));
    expect(await early.next()).toMatchObject({ kind: 'error', code: 'player-in-use' });

    // Two heartbeats go unanswered by the dead tab; the live ones answer.
    for (let i = 0; i < 2; i++) {
      const pinged = [dead.ping(), sam.ping(), early.ping()];
      heartbeat.tick();
      await Promise.all(pinged);
      await Promise.all([sam.sync(), early.sync()]);
    }
    heartbeat.tick();
    expect(await dead.closed).toBe(1006);
    const presence = await sam.snapshot();
    expect(presence.seq).toBe(dealt.seq);
    expect(presence.seats[0]!.player!.status).toBe('disconnected');
    expect(sam.socket.readyState).toBe(WebSocket.OPEN);

    // The refused socket can retry on the same connection once the seat is free.
    early.send(hello({ playerId: alexId, lastSeq: dealt.seq, buildVersion: 'any' }));
    const resumed = await early.snapshot();
    expect(resumed).toEqual(dealt);
    expect((await sam.snapshot()).seats[0]!.player!.status).not.toBe('disconnected');
  });

  test('stops the heartbeat when the server closes', async () => {
    const heartbeat = manualHeartbeat();
    const server = await start({ heartbeatTimer: heartbeat.timer });
    expect(heartbeat.running()).toBe(true);
    await server.close();
    expect(heartbeat.running()).toBe(false);
    expect(heartbeat.cancelled()).toBe(1);
  });
});

describe('resume after a drop', () => {
  test('a reconnect with a stale or future lastSeq gets the latest private snapshot in one reply', async () => {
    const server = await start();
    const first = await connect(server.port);
    first.send(hello({ name: 'Alex' }));
    await first.snapshot();
    const second = await connect(server.port);
    second.send(hello({ name: 'Sam', avatar: '🐼' }));
    await Promise.all([first.snapshot(), second.snapshot()]);
    second.send({ kind: 'deal', expectedSeq: 0, requestId: 1 });
    const views = await Promise.all([first.snapshot(), second.snapshot()]);

    // The player who is not to act drops without a clean close and misses an action.
    const actorSeat = views[0].turn!.seat;
    const awaySeat = 1 - actorSeat;
    const actor = [first, second][actorSeat]!;
    const dealt = views[awaySeat]!;
    const awayId = dealt.seats[awaySeat]!.player!.id;
    [first, second][awaySeat]!.socket.terminate();
    expect((await actor.snapshot()).seats[awaySeat]!.player!.status).toBe('disconnected');
    actor.send({ kind: 'act', expectedSeq: dealt.seq, requestId: 2, action: { kind: 'call' } });
    const afterCall = await actor.snapshot();
    expect(afterCall.seq).toBe(dealt.seq + 1);

    for (const lastSeq of [dealt.seq, 9999]) {
      const back = await connect(server.port);
      back.send(hello({ playerId: awayId, lastSeq }));
      const view = await back.snapshot();
      expect(view.seq).toBe(afterCall.seq);
      expect(view.mySeat).toBe(awaySeat);
      expect(view.seats[awaySeat]!.player!.cards).toEqual(dealt.seats[awaySeat]!.player!.cards);
      expect(view.seats[awaySeat]!.player!.cards.kind).toBe('shown');
      expect(view.seats[actorSeat]!.player!.cards.kind).toBe('hidden');
      await actor.snapshot();
      back.socket.terminate();
      await actor.snapshot();
    }
  });
});

describe('build version', () => {
  test('a client from an older build is told to reload and closed before it can join', async () => {
    const server = await start({ buildVersion: 'build-2' });
    const stale = await connect(server.port);
    stale.send(hello({ name: 'Alex', buildVersion: 'build-1' }));
    expect(await stale.next()).toMatchObject({ kind: 'error', code: 'version-mismatch' });
    expect(await stale.closed).toBe(CLOSE_CODES.versionMismatch);

    // It took no seat: the same name joins seat 0 from the current build.
    const current = await connect(server.port);
    current.send(hello({ name: 'Alex', buildVersion: 'build-2' }));
    const view = await current.snapshot();
    expect(view.seats.filter((seat) => seat.player).length).toBe(1);
    expect(current.socket.readyState).toBe(WebSocket.OPEN);
  });

  test('the reload comes before the password check, so a stale page reloads rather than asking for a password', async () => {
    const secret = 's'.repeat(32);
    const server = await start({ buildVersion: 'build-2', tablePassword: 'river', sessionSecret: secret });
    const stale = await connect(server.port);
    stale.send(hello({ name: 'Alex', buildVersion: 'build-1', token: 'not.valid' }));
    expect(await stale.next()).toMatchObject({ kind: 'error', code: 'version-mismatch' });

    const current = await connect(server.port);
    current.send(hello({ name: 'Alex', buildVersion: 'build-2', token: 'not.valid' }));
    expect(await current.next()).toMatchObject({ kind: 'error', code: 'unauthorized' });
    expect(await current.closed).toBe(CLOSE_CODES.unauthorized);

    const allowed = await connect(server.port);
    allowed.send(hello({ name: 'Alex', buildVersion: 'build-2', token: signSessionToken({ issuedAt: Date.now() }, secret) }));
    expect((await allowed.snapshot()).mySeat).toBe(0);
  });

  test('the version is read at each hello, so a client rebuilt under a running server is matched by the page it now serves', async () => {
    let built = 'build-1';
    const server = await start({ buildVersion: () => built });
    const before = await connect(server.port);
    before.send(hello({ name: 'Alex', buildVersion: 'build-1' }));
    expect((await before.snapshot()).mySeat).toBe(0);

    built = 'build-2';
    const stale = await connect(server.port);
    stale.send(hello({ name: 'Sam', buildVersion: 'build-1' }));
    expect(await stale.next()).toMatchObject({ kind: 'error', code: 'version-mismatch' });
    // Reload fetches the files now on disk, which carry build-2, and that is accepted.
    const reloaded = await connect(server.port);
    reloaded.send(hello({ name: 'Sam', buildVersion: 'build-2' }));
    expect((await reloaded.snapshot()).mySeat).toBe(1);
  });

  test('a client that sends no version (the dev server, local tools) and a server with no built client skip the check', async () => {
    const versioned = await start({ buildVersion: 'build-2' });
    const dev = await connect(versioned.port);
    dev.send(hello({ name: 'Alex' }));
    expect((await dev.snapshot()).mySeat).toBe(0);

    const unbuilt = await start();
    const any = await connect(unbuilt.port);
    any.send(hello({ name: 'Alex', buildVersion: 'whatever' }));
    expect((await any.snapshot()).mySeat).toBe(0);
  });
});

describe('Capacitor origin', () => {
  test('capacitor://localhost opens the WebSocket and passes CORS when ALLOWED_ORIGINS lists it', async () => {
    const server = await start({
      production: true, allowedOrigins: ['https://deadpan.example', 'capacitor://localhost'],
      tablePassword: 'river', sessionSecret: 's'.repeat(32),
    });
    const app = await connect(server.port, { origin: 'capacitor://localhost' });
    expect(app.socket.readyState).toBe(WebSocket.OPEN);
    const response = await fetch(`http://127.0.0.1:${server.port}/api/session`, {
      method: 'POST',
      headers: { origin: 'capacitor://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('capacitor://localhost');
    await expect(connect(server.port, { origin: 'capacitor://evil' })).rejects.toThrow();
  });
});

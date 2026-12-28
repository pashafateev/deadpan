import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import WebSocket from 'ws';
import type { ClientMessage, ServerMessage, TableSnapshot } from '@deadpan/shared';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

interface Running {
  child: ChildProcess;
  port: number;
  output: () => string;
  /** Resolves with the exit code (null when a signal killed it) and how long it took after `signal` was sent. */
  stop(signal: NodeJS.Signals): Promise<{ code: number | null; ms: number }>;
}

/** The real entry point, as `pnpm dev` and the Docker image run it, on a data folder that outlives the process. */
async function run(dataDir: string): Promise<Running> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, NODE_ENV: 'development', PORT: '0', DATA_DIR: dataDir, TABLE_PASSWORD: undefined, SESSION_SECRET: undefined, ALLOWED_ORIGINS: undefined },
  });
  let output = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 15_000);
    const read = (chunk: Buffer) => {
      output += chunk;
      const match = /http:\/\/[^:\s]+:(\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`Server exited early:\n${output}`)); });
  });
  return {
    child, port, output: () => output,
    stop: async (signal) => {
      const sent = performance.now();
      child.kill(signal);
      return { code: await exited, ms: performance.now() - sent };
    },
  };
}

/** One player's socket: sends requests and remembers the latest snapshot. */
async function player(port: number, hello: Extract<ClientMessage, { kind: 'hello' }>) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  socket.on('error', () => {});
  let latest: TableSnapshot | null = null;
  let received = 0;
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as ServerMessage;
    if (message.kind === 'error') throw new Error(`Server refused: ${message.message}`);
    if (message.kind === 'snapshot') { latest = message.snapshot; received++; }
  });
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  let requestId = 0;
  const request = async (message: Record<string, unknown>) => {
    const before = received;
    socket.send(JSON.stringify({ ...message, requestId: ++requestId }));
    await expect.poll(() => received).toBeGreaterThan(before);
  };
  socket.send(JSON.stringify(hello));
  await expect.poll(() => latest).not.toBeNull();
  return {
    snapshot: () => latest!,
    request,
    /** Waits for the latest snapshot to satisfy `ready`: another player's request reaches this socket a moment later. */
    until: async (ready: (snapshot: TableSnapshot) => boolean) => {
      await expect.poll(() => ready(latest!)).toBe(true);
      return latest!;
    },
    id: () => latest!.seats[latest!.mySeat!]!.player!.id,
  };
}
type Player = Awaited<ReturnType<typeof player>>;

const withoutClock = (snapshot: TableSnapshot) => ({ ...snapshot, turn: snapshot.turn && { seat: snapshot.turn.seat } });
const AVATARS = ['🦊', '🐼'];
const rejoin = (port: number, ids: string[]) =>
  Promise.all(ids.map((playerId, index) => player(port, { kind: 'hello', playerId, avatar: AVATARS[index]! })));

// Slow for a unit test (three real processes) but it is the only test of the whole path:
// main.ts, the database file on disk, signals, and clients coming back over real sockets.
test('a server killed mid-hand comes back with the same hand, and a stopped one exits quickly having saved', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'deadpan-restart-'));
  const servers: Running[] = [];
  const start = async () => { const server = await run(dataDir); servers.push(server); return server; };
  try {
    // First run: two players sit down, a hand is dealt, and the first to act calls.
    let server = await start();
    expect(server.output()).not.toMatch(/saved table/i);
    let players: Player[] = [
      await player(server.port, { kind: 'hello', name: 'Alex', avatar: AVATARS[0]! }),
      await player(server.port, { kind: 'hello', name: 'Sam', avatar: AVATARS[1]! }),
    ];
    const ids = players.map((who) => who.id());
    await players[0]!.request({ kind: 'deal', expectedSeq: 0 });
    const first = (await players[0]!.until((now) => now.seq === 1)).turn!.seat;
    await players[first]!.request({ kind: 'act', action: { kind: 'call' }, expectedSeq: 1 });
    let before = await Promise.all(players.map((who) => who.until((now) => now.seq === 2)));
    expect(before[0]).toMatchObject({ handStatus: 'playing', street: 'preflop' });
    expect(before.map((snapshot, seat) => snapshot.seats[seat]!.player!.cards.kind)).toEqual(['shown', 'shown']);

    // A crash: no signal handler runs, so only what was saved before each snapshot went out survives.
    expect((await server.stop('SIGKILL')).code).toBeNull();
    server = await start();
    expect(server.output()).toMatch(/saved table/i);
    players = await rejoin(server.port, ids);
    let after = players.map((who) => who.snapshot());
    expect(after.map(withoutClock)).toEqual(before.map(withoutClock));
    // Whoever is to act has a fresh clock: the full turn time, less only the moments since the restart.
    const clock = after[0]!.turn!.clock!;
    expect(clock.turnRemainingMs).toBeGreaterThan(DEFAULT_TABLE_SETTINGS.turnTimeMs - 10_000);
    expect(clock.timeBankRemainingMs).toBe(DEFAULT_TABLE_SETTINGS.timeBankMs);

    // The hand goes on from there, and a change that makes no new revision is made just before a clean stop.
    const second = after[0]!.turn!.seat;
    await players[second]!.request({ kind: 'act', action: { kind: 'check' }, expectedSeq: 2 });
    await players[1]!.request({ kind: 'sit-out' });
    before = await Promise.all(players.map((who) =>
      who.until((now) => now.seq === 3 && now.seats[1]!.player!.seatMode === 'away')));
    expect(before[0]).toMatchObject({ street: 'flop' });

    // A deploy: SIGTERM with both sockets still open. Fly allows 10 seconds; this takes a fraction of one.
    const stopped = await server.stop('SIGTERM');
    expect(stopped.code).toBe(0);
    expect(stopped.ms).toBeLessThan(5_000);
    expect(servers.at(-1)!.output()).not.toMatch(/Could not|Error/);
    server = await start();
    players = await rejoin(server.port, ids);
    after = players.map((who) => who.snapshot());
    expect(after.map(withoutClock)).toEqual(before.map(withoutClock));
    expect(after[0]!.seats[1]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'self' });

    // And the table still plays: the next action is the next revision for both.
    const third = after[0]!.turn!.seat;
    await players[third]!.request({ kind: 'act', action: { kind: 'check' }, expectedSeq: 3 });
    await Promise.all(players.map((who) => who.until((now) => now.seq === 4)));
  } finally {
    await Promise.all(servers.map((server) => server.stop('SIGKILL')));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

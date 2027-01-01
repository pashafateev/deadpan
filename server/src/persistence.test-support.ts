import type { DatabaseSync } from 'node:sqlite';
import type { PlayerAction, SeatMode, ServerMessage, TableSettings, TableSnapshot } from '@deadpan/shared';
import { openDb } from './db';
import { seededRandom } from './engine/test-fixtures';
import { openTable } from './restoreTable';
import type { Connection, TableRoom } from './room';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { fakeTurnTimer } from './turnClock.test-support';

/** A seeded random function that can be copied mid-stream, so two rooms can be dealt the same future cards. */
export interface ForkableRandom {
  (): number;
  fork(): ForkableRandom;
  /** How many numbers have been drawn: `forkableRandom(seed, position())` continues from here. */
  position(): number;
}
export function forkableRandom(seed: number, skip = 0): ForkableRandom {
  const inner = seededRandom(seed);
  let calls = 0;
  const next = (() => { calls++; return inner(); }) as ForkableRandom;
  next.fork = () => forkableRandom(seed, calls);
  next.position = () => calls;
  for (let index = 0; index < skip; index++) next();
  return next;
}

interface Client {
  connection: Connection;
  messages: ServerMessage[];
}
function client(onClose: (code?: number) => void): Client {
  const messages: ServerMessage[] = [];
  return {
    messages,
    connection: { send: (message) => { messages.length = 0; messages.push(JSON.parse(JSON.stringify(message))); }, close: onClose },
  };
}

/** One room with its database, fake time and players; player `n` has id `player-n` and sits in seat `n`. */
export interface Table {
  room: TableRoom;
  db: DatabaseSync;
  settings: TableSettings;
  time: ReturnType<typeof fakeTurnTimer>;
  random: ForkableRandom;
  stacks?: readonly number[];
  /** Null while that player is not connected. */
  clients: (Client | null)[];
  requestId: number;
  nightIdleMs?: number;
  /** Every connection the room closed, in order: which player's, and the close code it gave. */
  closes: { index: number; code?: number }[];
}

export const playerId = (index: number) => `player-${index}`;

/** Adds the `players` row for player `index`, so they can join by id. */
export function addPlayerRow(db: DatabaseSync, index: number): void {
  db.prepare('INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, 1, 1)')
    .run(playerId(index), `Player ${index}`, `player ${index}`, '🦊');
}

function connect(table: Table, index: number): void {
  // A connection the room closes is gone, as a socket would be; the close code is kept for the test to read.
  const who = client((code) => {
    table.closes.push({ index, code });
    if (table.clients[index] === who) table.clients[index] = null;
  });
  table.clients[index] = who;
  table.room.receive(who.connection, { kind: 'hello', playerId: playerId(index), avatar: '🦊' });
}

interface StartOptions {
  settings?: Partial<TableSettings>;
  stacks?: readonly number[];
  seed?: number;
  nightIdleMs?: number;
}

/** A new table with `count` players seated and connected, and no hand dealt. */
export function startTable(count: number, options: StartOptions = {}): Table {
  const db = openDb(':memory:');
  const settings = { ...DEFAULT_TABLE_SETTINGS, maxSeats: Math.max(2, count), ...options.settings };
  // Rows for every seat, so a player who joins later has the same id in every copy of the database.
  for (let index = 0; index < settings.maxSeats; index++) addPlayerRow(db, index);
  const time = fakeTurnTimer();
  const random = forkableRandom(options.seed ?? 1);
  const { nightIdleMs } = options;
  const room = openTable({ db, settings, stacks: options.stacks, randomProvider: random, turnTimer: time.timer, nightClock: time.clock, nightIdleMs });
  const table: Table = { room, db, settings, time, random, stacks: options.stacks, clients: [], requestId: 0, nightIdleMs, closes: [] };
  for (let index = 0; index < count; index++) connect(table, index);
  return table;
}

/** What a new process would find on disk: the players and the saved table, in a database of its own. */
export function copyDb(db: DatabaseSync): DatabaseSync {
  const copy = openDb(':memory:');
  for (const name of ['players', 'nights', 'night_results', 'buy_ins', 'table_state', 'table_state_rejected']) {
    const rows = db.prepare(`SELECT * FROM ${name}`).all() as Record<string, string | number | null>[];
    for (const row of rows) {
      const columns = Object.keys(row);
      copy.prepare(`INSERT INTO ${name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => row[column]!));
    }
  }
  return copy;
}

/**
 * Stops `table` where it stands and starts again from its database, as a
 * crash and restart would: nothing is carried over in memory. The players who
 * were connected reconnect. Cards still to come are the same as `table`'s.
 * The time of day carries on from `table`'s, plus `downtimeMs`.
 */
export function restartTable(table: Table, settings: TableSettings = table.settings, downtimeMs = 0): Table {
  const db = copyDb(table.db);
  const time = fakeTurnTimer(table.time.wallNow() + downtimeMs);
  const random = table.random.fork();
  const room = openTable({
    db, settings, stacks: table.stacks, randomProvider: random, turnTimer: time.timer, nightClock: time.clock, nightIdleMs: table.nightIdleMs,
  });
  const restarted: Table = { ...table, room, db, settings, time, random, clients: table.clients.map(() => null), requestId: 0, closes: [] };
  table.clients.forEach((who, index) => { if (who) connect(restarted, index); });
  return restarted;
}

function sync(table: Table, who: Client): TableSnapshot {
  table.room.receive(who.connection, { kind: 'sync', requestId: ++table.requestId });
  return who.messages.findLast((message) => message.kind === 'snapshot')!.snapshot;
}

/** The current snapshot of each connected player (null for the others), asked for afresh so clocks are current. */
export function views(table: Table): (TableSnapshot | null)[] {
  // Array.from, not map: players may have joined out of order, leaving gaps.
  return Array.from(table.clients, (who) => (who ? sync(table, who) : null));
}

/** One connected player's snapshot, asked for afresh. */
export function view(table: Table): TableSnapshot {
  return sync(table, table.clients.find((who) => who)!);
}

export const withoutClock = (snapshots: (TableSnapshot | null)[]) =>
  snapshots.map((snapshot) => snapshot && { ...snapshot, turn: snapshot.turn && { ...snapshot.turn, clock: null } });

/** Every chip on the table, from what players are shown. */
export function chips(snapshot: TableSnapshot): number {
  return snapshot.seats.reduce((sum, seat) => sum + (seat.player ? seat.player.stack + seat.player.bet : 0), 0)
    + snapshot.pots.reduce((sum, pot) => sum + pot.amount, 0);
}

/** Which player holds a seat: the `n` of `player-n`, or null for an empty seat. Seats and players part ways once a seat is emptied and taken again. */
export const playerAt = (snapshot: TableSnapshot, seat: number): number | null => {
  const id = snapshot.seats[seat]?.player?.id;
  return id === undefined ? null : Number(id.slice('player-'.length));
};
/** The player whose turn it is, or null. */
export const actor = (snapshot: TableSnapshot): number | null => (snapshot.turn ? playerAt(snapshot, snapshot.turn.seat) : null);

/** One thing that happens at a table. Applied to two tables in turn, it must do the same to both. */
export type Step = (table: Table) => void;

const last = (who: Client) => who.messages.at(-1);

/** The first connected player who has a seat and chips asks for a deal; a player who is out for the night cannot. */
export const deal: Step = (table) => {
  const all = views(table);
  const withChips = all.findIndex((snapshot) => snapshot !== null && snapshot.mySeat !== null
    && snapshot.seats[snapshot.mySeat]!.player!.status !== 'out');
  const seated = withChips >= 0 ? withChips : all.findIndex((snapshot) => snapshot !== null && snapshot.mySeat !== null);
  const who = table.clients[seated]!;
  table.room.receive(who.connection, { kind: 'deal', expectedSeq: view(table).seq, requestId: ++table.requestId });
};
/** Whoever's turn it is takes `action`. The step fails if the room refuses it. */
export const turn = (action: PlayerAction): Step => (table) => {
  const now = view(table);
  const who = table.clients[actor(now)!]!;
  table.room.receive(who.connection, { kind: 'act', action, expectedSeq: now.seq, requestId: ++table.requestId });
  const reply = last(who);
  if (reply?.kind === 'error') throw new Error(`${action.kind} refused: ${reply.message}`);
};
export const call = turn({ kind: 'call' });
export const sitOut = (index: number): Step => (table) =>
  table.room.receive(table.clients[index]!.connection, { kind: 'sit-out', requestId: ++table.requestId });
export const sitIn = (index: number): Step => (table) =>
  table.room.receive(table.clients[index]!.connection, { kind: 'sit-in', requestId: ++table.requestId });
export const leave = (index: number): Step => (table) => {
  table.room.disconnect(table.clients[index]!.connection);
  table.clients[index] = null;
};
/** Connects player `index`: a reconnect, or a new player sitting down. */
export const join = (index: number): Step => (table) => connect(table, index);
export const wait = (ms: number): Step => (table) => table.time.advance(ms);
export const admin = (index: number, mode: SeatMode): Step => (table) => table.room.setSeatMode(playerId(index), mode);

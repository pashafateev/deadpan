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
}
export function forkableRandom(seed: number, skip = 0): ForkableRandom {
  const inner = seededRandom(seed);
  let calls = 0;
  const next = (() => { calls++; return inner(); }) as ForkableRandom;
  next.fork = () => forkableRandom(seed, calls);
  for (let index = 0; index < skip; index++) next();
  return next;
}

interface Client {
  connection: Connection;
  messages: ServerMessage[];
}
function client(): Client {
  const messages: ServerMessage[] = [];
  return { messages, connection: { send: (message) => { messages.length = 0; messages.push(JSON.parse(JSON.stringify(message))); }, close: () => {} } };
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
}

export const playerId = (index: number) => `player-${index}`;

function addPlayerRow(db: DatabaseSync, index: number): void {
  db.prepare('INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, 1, 1)')
    .run(playerId(index), `Player ${index}`, `player ${index}`, '🦊');
}

function connect(table: Table, index: number): void {
  const who = client();
  table.clients[index] = who;
  table.room.receive(who.connection, { kind: 'hello', playerId: playerId(index), avatar: '🦊' });
}

interface StartOptions {
  settings?: Partial<TableSettings>;
  stacks?: readonly number[];
  seed?: number;
}

/** A new table with `count` players seated and connected, and no hand dealt. */
export function startTable(count: number, options: StartOptions = {}): Table {
  const db = openDb(':memory:');
  const settings = { ...DEFAULT_TABLE_SETTINGS, maxSeats: Math.max(2, count), ...options.settings };
  // Rows for every seat, so a player who joins later has the same id in every copy of the database.
  for (let index = 0; index < settings.maxSeats; index++) addPlayerRow(db, index);
  const time = fakeTurnTimer();
  const random = forkableRandom(options.seed ?? 1);
  const room = openTable({ db, settings, stacks: options.stacks, randomProvider: random, turnTimer: time.timer });
  const table: Table = { room, db, settings, time, random, stacks: options.stacks, clients: [], requestId: 0 };
  for (let index = 0; index < count; index++) connect(table, index);
  return table;
}

/** What a new process would find on disk: the players and the saved table, in a database of its own. */
export function copyDb(db: DatabaseSync): DatabaseSync {
  const copy = openDb(':memory:');
  for (const name of ['players', 'table_state', 'table_state_rejected']) {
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
 */
export function restartTable(table: Table, settings: TableSettings = table.settings): Table {
  const db = copyDb(table.db);
  const time = fakeTurnTimer();
  const random = table.random.fork();
  const room = openTable({ db, settings, stacks: table.stacks, randomProvider: random, turnTimer: time.timer });
  const restarted: Table = { ...table, room, db, settings, time, random, clients: table.clients.map(() => null), requestId: 0 };
  table.clients.forEach((who, index) => { if (who) connect(restarted, index); });
  return restarted;
}

function sync(table: Table, who: Client): TableSnapshot {
  table.room.receive(who.connection, { kind: 'sync', requestId: ++table.requestId });
  return who.messages.findLast((message) => message.kind === 'snapshot')!.snapshot;
}

/** The current snapshot of each connected player (null for the others), asked for afresh so clocks are current. */
export function views(table: Table): (TableSnapshot | null)[] {
  return table.clients.map((who) => who && sync(table, who));
}

/** One connected player's snapshot, asked for afresh. */
export function view(table: Table): TableSnapshot {
  return sync(table, table.clients.find((who) => who !== null)!);
}

export const withoutClock = (snapshots: (TableSnapshot | null)[]) =>
  snapshots.map((snapshot) => snapshot && { ...snapshot, turn: snapshot.turn && { ...snapshot.turn, clock: null } });

/** Every chip on the table, from what players are shown. */
export function chips(snapshot: TableSnapshot): number {
  return snapshot.seats.reduce((sum, seat) => sum + (seat.player ? seat.player.stack + seat.player.bet : 0), 0)
    + snapshot.pots.reduce((sum, pot) => sum + pot.amount, 0);
}

/** One thing that happens at a table. Applied to two tables in turn, it must do the same to both. */
export type Step = (table: Table) => void;

const last = (who: Client) => who.messages.at(-1);

export const deal: Step = (table) => {
  const who = table.clients.find((candidate) => candidate !== null)!;
  table.room.receive(who.connection, { kind: 'deal', expectedSeq: view(table).seq, requestId: ++table.requestId });
};
/** Whoever's turn it is takes `action`. The step fails if the room refuses it. */
export const turn = (action: PlayerAction): Step => (table) => {
  const now = view(table);
  const who = table.clients[now.turn!.seat]!;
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

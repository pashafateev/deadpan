import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { TableSettings, TableSnapshot } from '@deadpan/shared';
import { openDb } from './db';
import {
  actor, admin, chips, deal, forkableRandom, join, restartTable, sitIn, sitOut, startTable, turn, view, views, type Step, type Table,
} from './persistence.test-support';
import { openTable } from './restoreTable';
import { parseTableState, readTableState, TABLE_STATE_VERSION } from './tableState';
import { fakeTurnTimer } from './turnClock.test-support';

/**
 * Tables saved by a server running `@pokertools/engine` 2.1.0, restored by the
 * version installed now (#47). The saved tables are in
 * `fixtures/table-saves-engine-2.1.0.json`, each with what every player saw
 * when a 2.1.0 server restored it (`before`) and after that server played the
 * same steps on (`after`).
 *
 * The file was written by this test with 2.1.0 installed:
 * `WRITE_ENGINE_SAVES=2.1.0 pnpm --filter @deadpan/server exec vitest run src/room.engineSaves.test.ts`.
 * It cannot be written again without installing 2.1.0, and does not need to be.
 */
const FIXTURE = joinPath(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'table-saves-engine-2.1.0.json');
const DB_TABLES = ['players', 'nights', 'night_results', 'buy_ins', 'table_state', 'table_state_rejected'] as const;
type Rows = Record<(typeof DB_TABLES)[number], Record<string, string | number | null>[]>;

interface SavedTable {
  name: string;
  rows: Rows;
  wallNow: number;
  seed: number;
  position: number;
  settings: TableSettings;
  stacks: readonly number[] | null;
  connected: number[];
  before: (TableSnapshot | null)[];
  after: (TableSnapshot | null)[];
}

const fold = turn({ kind: 'fold' });
const check = turn({ kind: 'check' });
const call = turn({ kind: 'call' });
const raise = (to: number) => turn({ kind: 'raise', to });
/** Everyone checks when they can and calls when they cannot, until the hand is over. */
const playOut: Step = (table) => {
  for (let moves = 0; moves < 60; moves++) {
    const now = view(table);
    if (now.handStatus !== 'playing') return;
    const legal = views(table)[actor(now)!]!.legalActions!;
    (legal.canCheck ? check : call)(table);
  }
  throw new Error('The hand never ended.');
};
const run = (table: Table, steps: readonly Step[]) => { for (const step of steps) step(table); return table; };

/** Each saved table: how a 2.1.0 server got there, and the steps played on after the restore. */
const SCENARIOS: { name: string; seed?: number; start: () => Table; finish: Step[] }[] = [
  {
    name: 'between hands',
    start: () => run(startTable(3), [deal, fold, fold]),
    finish: [deal, playOut],
  },
  {
    name: 'preflop, facing a raise',
    start: () => run(startTable(3), [deal, raise(40)]),
    finish: [playOut, deal, playOut],
  },
  {
    name: 'on the flop with a side pot, facing a bet',
    start: () => run(startTable(3, { stacks: [1000, 1000, 20] }), [deal, raise(40), call, call, raise(50)]),
    finish: [playOut, deal, playOut],
  },
  {
    name: 'on the river with a side pot',
    start: () => run(startTable(3, { stacks: [1000, 1000, 20] }), [deal, raise(40), call, call, raise(50), call, check, check]),
    finish: [playOut, deal, playOut],
  },
  {
    name: 'heads-up with an away player on the bench',
    start: () => run(startTable(3), [sitOut(2), deal, call]),
    finish: [playOut, sitIn(2), deal, playOut],
  },
  {
    name: 'a finished hand with a player out of chips',
    seed: 3,
    start: () => run(startTable(3, { stacks: [1000, 1000, 20], seed: 3 }), [deal, raise(20), call, call, playOut]),
    finish: [deal, playOut],
  },
  // The three below are tables only 2.1.0 leaves behind: the newer library never stops there, or counts the pots differently.
  {
    name: '2.1.0 waits on the small blind who has covered a short all-in big blind',
    start: () => run(startTable(2, { stacks: [1000, 3] }), [deal]),
    finish: [playOut],
  },
  {
    name: '2.1.0 waits on the last player with chips beside all-in players',
    start: () => run(startTable(4, { stacks: [1000, 1000, 20, 20] }), [deal, raise(20), raise(40), call, call, fold]),
    finish: [playOut],
  },
  {
    name: '2.1.0 keeps a pot per level of folded chips',
    seed: 1,
    start: () => run(startTable(5), [deal, raise(25), raise(55), call, fold, fold, fold]),
    finish: [playOut],
  },
];

function rowsOf(db: DatabaseSync): Rows {
  return Object.fromEntries(DB_TABLES.map((name) => [name, db.prepare(`SELECT * FROM ${name}`).all()])) as Rows;
}

/** A server starting on the saved database: nothing but the rows is carried over. */
function load(saved: SavedTable): Table {
  const db = openDb(':memory:');
  for (const name of DB_TABLES) {
    for (const row of saved.rows[name]) {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO ${name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => row[column]!));
    }
  }
  const time = fakeTurnTimer(saved.wallNow);
  const random = forkableRandom(saved.seed, saved.position);
  const stacks = saved.stacks ?? undefined;
  const room = openTable({ db, settings: saved.settings, stacks, randomProvider: random, turnTimer: time.timer, nightClock: time.clock });
  const table: Table = { room, db, settings: saved.settings, time, random, stacks, clients: [], requestId: 0, closes: [] };
  for (const index of saved.connected) join(index)(table);
  return table;
}

const engineVersion = (): string => {
  const entry = createRequire(import.meta.url).resolve('@pokertools/engine');
  return (JSON.parse(readFileSync(joinPath(dirname(entry), '..', 'package.json'), 'utf8')) as { version: string }).version;
};

if (process.env.WRITE_ENGINE_SAVES) {
  test('writes the saved tables', () => {
    expect(engineVersion()).toBe(process.env.WRITE_ENGINE_SAVES);
    const saved: SavedTable[] = SCENARIOS.map(({ name, seed, start, finish }) => {
      const table = start();
      const restarted = restartTable(table);
      const before = views(restarted);
      return {
        name,
        rows: rowsOf(table.db),
        wallNow: table.time.wallNow(),
        seed: seed ?? 1,
        position: table.random.position(),
        settings: table.settings,
        stacks: table.stacks ?? null,
        connected: table.clients.flatMap((who, index) => (who ? [index] : [])),
        before,
        after: views(run(restarted, finish)),
      };
    });
    writeFileSync(FIXTURE, `${JSON.stringify(saved, null, 1)}\n`);
  });
} else {
  const saves = JSON.parse(readFileSync(FIXTURE, 'utf8')) as SavedTable[];
  const saved = (name: string) => saves.find((entry) => entry.name === name)!;
  const scenario = (name: string) => SCENARIOS.find((entry) => entry.name === name)!;
  const brief = (snapshot: TableSnapshot) => ({
    handStatus: snapshot.handStatus,
    turn: snapshot.turn?.seat ?? null,
    pots: snapshot.pots.map((pot) => pot.amount),
    stacks: snapshot.seats.map((seat) => seat.player?.stack ?? null),
    winners: snapshot.winners.map((winner) => [winner.seat, winner.amount]),
  });

  afterEach(() => vi.restoreAllMocks());

  describe('a table saved under @pokertools/engine 2.1.0 is restored by 2.1.2', () => {
    test('the saved tables are the ones this file describes, in the document version still written', () => {
      expect(saves.map((entry) => entry.name)).toEqual(SCENARIOS.map((entry) => entry.name));
      for (const entry of saves) {
        expect(parseTableState(entry.rows.table_state[0]!.state_json as string).version, entry.name).toBe(TABLE_STATE_VERSION);
      }
      expect(engineVersion()).toBe('2.1.2');
    });

    test.each(saves.map((entry) => entry.name))('%s: restored as it was saved, not set aside', (name) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const entry = saved(name);
      const table = load(entry);
      expect(errors).not.toHaveBeenCalled();
      expect(table.db.prepare('SELECT COUNT(*) AS rejected FROM table_state_rejected').get()).toEqual({ rejected: 0 });
      // Every player sees exactly what a 2.1.0 server showed them after the same restart.
      expect(views(table)).toEqual(entry.before);
      const total = chips(view(table));
      run(table, scenario(name).finish);
      expect(chips(view(table))).toBe(total);
      // What the restored table now holds is written back in the same document version.
      expect(parseTableState(readTableState(table.db)!).version).toBe(TABLE_STATE_VERSION);
      expect(views(restartTable(table))).toEqual(views(table));
    });

    // Where both versions play the rest of the hand the same way, the outcome is identical chip for chip.
    test.each(saves.filter((entry) => !entry.name.startsWith('2.1.0 ')).map((entry) => entry.name))(
      '%s: played on, it ends exactly as it did under 2.1.0', (name) => {
        const table = run(load(saved(name)), scenario(name).finish);
        expect(views(table)).toEqual(saved(name).after);
      });

    test('a small blind 2.1.0 left on the clock against a short all-in big blind still has that one turn, and a call ends the hand as before', () => {
      const entry = saved('2.1.0 waits on the small blind who has covered a short all-in big blind');
      const table = load(entry);
      // 2.1.2 would have run this hand out at the deal; a saved turn is honoured, not skipped.
      expect(view(table)).toMatchObject({ handStatus: 'playing', turn: { seat: 0 } });
      expect(table.time.live()).toHaveLength(1);
      call(table);
      expect(views(table)).toEqual(entry.after);
      expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
    });

    test('the last player with chips, left on the clock by 2.1.0, acts once and the hand then runs out', () => {
      const entry = saved('2.1.0 waits on the last player with chips beside all-in players');
      const table = load(entry);
      expect(view(table)).toMatchObject({ handStatus: 'playing', street: 'flop', turn: { seat: 0 } });
      check(table);
      // Under 2.1.0 this player had to check the turn and river as well; the result is the same.
      expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
      expect(brief(view(table))).toEqual(brief(entry.after[0]!));
    });

    test('the library still refuses that player\'s fold, so a seat the room plays for checks instead', () => {
      const table = load(saved('2.1.0 waits on the last player with chips beside all-in players'));
      const reply = () => table.clients[0]!.messages.at(-1)!;
      table.room.receive(table.clients[0]!.connection, { kind: 'act', action: { kind: 'fold' }, expectedSeq: view(table).seq, requestId: 99 });
      expect(reply()).toMatchObject({ kind: 'error', code: 'illegal-action' });
      admin(0, 'auto-fold')(table);
      const now = view(table);
      expect(now).toMatchObject({ handStatus: 'complete', turn: null });
      expect(now.seats[0]!.player!.status).not.toBe('folded');
      expect(now.winners.some((winner) => winner.seat === 0)).toBe(true);
    });

    test('when that player\'s time runs out instead, they are checked and the hand ends', () => {
      const table = load(saved('2.1.0 waits on the last player with chips beside all-in players'));
      table.time.advance(table.settings.turnTimeMs + table.settings.timeBankMs);
      const now = view(table);
      expect(now).toMatchObject({ handStatus: 'complete', turn: null });
      expect(now.seats[0]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout' });
      expect(now.seats[0]!.player!.status).not.toBe('folded');
      expect(table.time.live()).toHaveLength(0);
      expect(views(restartTable(table))).toEqual(views(table));
    });

    test('pots 2.1.0 saved one per level are shown as saved, then counted as one when the betting round ends', () => {
      const entry = saved('2.1.0 keeps a pot per level of folded chips');
      const table = load(entry);
      expect(view(table).pots).toEqual([25, 20, 45, 60].map((amount) => ({ amount, eligibleSeats: [0, 4] })));
      run(table, [check, check]);
      expect(view(table)).toMatchObject({ street: 'turn', pots: [{ amount: 150, eligibleSeats: [0, 4] }] });
      playOut(table);
      // The same players end with the same chips: this hand has no odd chip to place.
      expect(brief(view(table)).stacks).toEqual(brief(entry.after[0]!).stacks);
    });
  });
}

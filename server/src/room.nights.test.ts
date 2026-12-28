import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CLOSE_CODES } from '@deadpan/shared';
import { NIGHT_CHECK_INTERVAL_MS, systemNightClock } from './nights';
import {
  actor, call, chips, copyDb, deal, join, leave, playerId, restartTable, startTable, turn, view, views, wait, type Table,
} from './persistence.test-support';
import { openTable } from './restoreTable';
import { NIGHT_IDLE_MS } from './tableSettings';
import { readTableState } from './tableState';

// A night that ends says so in the log; keep the test output quiet.
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const check = turn({ kind: 'check' });

interface NightRow { id: string; started_at: number; ended_at: number | null; last_hand_ended_at: number | null; hands_played: number; settings_json: string }
const nights = (db: DatabaseSync) => db.prepare('SELECT * FROM nights ORDER BY started_at, rowid').all() as unknown as NightRow[];
const openNightId = (table: Table) => table.room.nightId!;
/** Player index to stack, from `night_results`. */
const results = (db: DatabaseSync, nightId: string) => Object.fromEntries(
  (db.prepare('SELECT player_id, stack FROM night_results WHERE night_id = ? ORDER BY player_id').all(nightId) as { player_id: string; stack: number }[])
    .map((row) => [row.player_id, row.stack]));
const buyIns = (db: DatabaseSync, nightId: string) => Object.fromEntries(
  (db.prepare('SELECT player_id, SUM(amount) AS amount, COUNT(*) AS times FROM buy_ins WHERE night_id = ? GROUP BY player_id').all(nightId) as { player_id: string; amount: number; times: number }[])
    .map((row) => [row.player_id, { amount: row.amount, times: row.times }]));
const sum = (values: Record<string, number>) => Object.values(values).reduce((total, value) => total + value, 0);
/** Player id to stack, as the table shows it. */
const stacks = (table: Table) => Object.fromEntries(
  view(table).seats.flatMap((seat) => (seat.player ? [[seat.player.id, seat.player.stack]] : [])));

/** Plays the hand in progress to its end with checks and calls. */
function finish(table: Table): void {
  for (let now = view(table); now.handStatus === 'playing'; now = view(table)) {
    (views(table)[actor(now)!]!.legalActions!.canCheck ? check : call)(table);
  }
}
function playHand(table: Table): void {
  deal(table);
  finish(table);
}
/** The player to act moves all in, the next calls, and anyone else folds. */
function allInHand(table: Table): void {
  deal(table);
  const first = views(table)[actor(view(table))!]!.legalActions!;
  turn({ kind: 'raise', to: first.maxRaiseTo! })(table);
  call(table);
  for (let now = view(table); now.handStatus === 'playing'; now = view(table)) turn({ kind: 'fold' })(table);
}
/** Plays all-in hands until some seated player has no chips; returns that player's index. */
function bustSomeone(table: Table): number {
  for (let hand = 0; hand < 20; hand++) {
    allInHand(table);
    const busted = view(table).seats.find((seat) => seat.player?.stack === 0);
    if (busted) return Number(busted.player!.id.split('-')[1]);
  }
  throw new Error('Nobody lost all their chips.');
}

describe('a night opens', () => {
  test('nothing is recorded, saved or scheduled until someone sits down', () => {
    const table = startTable(0);
    expect(nights(table.db)).toEqual([]);
    expect(table.room.nightId).toBeNull();
    expect(readTableState(table.db)).toBeNull();
    expect(table.time.nightChecks()).toEqual([]);
  });

  test('the first sit-down opens a night with a copy of the settings, and every first sit-down is a buy-in', () => {
    const table = startTable(1, { settings: { maxSeats: 3 } });
    const [night] = nights(table.db);
    expect(nights(table.db)).toHaveLength(1);
    expect(night).toMatchObject({ started_at: table.time.wallNow(), ended_at: null, last_hand_ended_at: null, hands_played: 0 });
    expect(JSON.parse(night!.settings_json)).toEqual(table.settings);
    expect(table.room.nightId).toBe(night!.id);

    table.time.advance(5 * MINUTE);
    for (const step of [join(1), join(2)]) step(table);
    expect(nights(table.db)).toHaveLength(1);
    const expected = { amount: 1000, times: 1 };
    expect(buyIns(table.db, night!.id)).toEqual({ [playerId(0)]: expected, [playerId(1)]: expected, [playerId(2)]: expected });
    expect(results(table.db, night!.id)).toEqual({ [playerId(0)]: 1000, [playerId(1)]: 1000, [playerId(2)]: 1000 });
    const { created_at: boughtInAt } = table.db.prepare('SELECT created_at FROM buy_ins WHERE player_id = ?').get(playerId(2)) as { created_at: number };
    expect(boughtInAt).toBe(table.time.wallNow());

    // Coming back to a seat you hold is not a buy-in.
    for (const step of [leave(1), join(1)]) step(table);
    expect(buyIns(table.db, night!.id)[playerId(1)]).toEqual(expected);
  });

  test('the saved table names its night', () => {
    const table = startTable(2);
    expect(JSON.parse(readTableState(table.db)!).nightId).toBe(openNightId(table));
  });
});

describe('results as the night goes', () => {
  test('after every hand the results are the stacks on the table, and they add up to the buy-ins', () => {
    const table = startTable(4, { stacks: [400, 1000, 700, 1300], seed: 11 });
    const night = openNightId(table);
    for (let hand = 1; hand <= 12; hand++) {
      deal(table);
      // Mid-hand the results still hold the stacks from before it.
      expect(sum(results(table.db, night))).toBe(3400);
      for (let now = view(table); now.handStatus === 'playing'; now = view(table)) {
        const legal = views(table)[actor(now)!]!.legalActions!;
        const raise = legal.minRaiseTo !== null && (hand + now.seq) % 3 === 0;
        (raise ? turn({ kind: 'raise', to: legal.minRaiseTo! }) : legal.canCheck ? check : call)(table);
      }
      // Every seat's stack is its result; a player whose seat was emptied earlier keeps their 0.
      expect(results(table.db, night)).toMatchObject(stacks(table));
      expect(sum(results(table.db, night))).toBe(3400);
      expect(sum(results(table.db, night))).toBe(Object.values(buyIns(table.db, night)).reduce((total, row) => total + row.amount, 0));
      expect(nights(table.db)[0]).toMatchObject({ hands_played: hand, last_hand_ended_at: table.time.wallNow(), ended_at: null });
      table.time.advance(90_000);
    }
    expect(Object.values(results(table.db, night))).not.toEqual([400, 1000, 700, 1300]);
  });

  test('a hand that ends by a timeout is recorded like any other', () => {
    const table = startTable(2);
    deal(table);
    table.time.advance(10 * MINUTE);
    expect(view(table).handStatus).toBe('complete');
    expect(nights(table.db)[0]).toMatchObject({ hands_played: 1 });
    expect(results(table.db, openNightId(table))).toEqual(stacks(table));
  });
});

describe('a night ends after three hours with no hand', () => {
  test('the idle window is three hours', () => {
    expect(NIGHT_IDLE_MS).toBe(3 * HOUR);
  });

  test('it closes at three hours but not at 2:59, counted from the end of the last hand', () => {
    const table = startTable(2);
    table.time.advance(2 * HOUR);
    playHand(table);
    const endedAt = table.time.wallNow();
    table.time.skip(2 * HOUR + 59 * MINUTE);
    expect(table.room.checkNight()).toBe(false);
    table.time.skip(MINUTE - 1);
    expect(table.room.checkNight()).toBe(false);
    expect(table.closes).toEqual([]);
    table.time.skip(1);
    expect(table.room.checkNight()).toBe(true);
    expect(nights(table.db)).toMatchObject([{ ended_at: endedAt, last_hand_ended_at: endedAt, hands_played: 1 }]);
  });

  test('closing sets the end to the last hand, clears the saved table, empties the table and sends everyone the night-over close', () => {
    const table = startTable(3);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const final = results(table.db, night);
    leave(2)(table);
    // Nobody asks: the repeating check finds it.
    table.time.advance(3 * HOUR - MINUTE);
    expect(table.closes).toEqual([]);
    table.time.advance(MINUTE + NIGHT_CHECK_INTERVAL_MS);

    expect(table.closes).toEqual([{ index: 0, code: CLOSE_CODES.nightOver }, { index: 1, code: CLOSE_CODES.nightOver }]);
    expect(nights(table.db)).toMatchObject([{ id: night, ended_at: endedAt, hands_played: 1 }]);
    expect(results(table.db, night)).toEqual(final);
    expect(readTableState(table.db)).toBeNull();
    expect(table.room.nightId).toBeNull();
    expect(table.room.tableState).toMatchObject({ seq: 0, chips: 0, nightId: null, seatModes: {}, timeBanks: {} });
    expect(table.room.tableState.engine.engine.players.every((player) => player === null)).toBe(true);
    expect(vi.mocked(console.log).mock.calls.map(([line]) => line)).toEqual([
      `Night ${night} is over: no deal or move in a hand for 180 minutes. Closed 2 connections.`,
    ]);
    // Nothing is left scheduled, and an empty table writes nothing.
    expect([...table.time.live(), ...table.time.nightChecks()]).toEqual([]);
    table.room.save();
    expect(readTableState(table.db)).toBeNull();
  });

  test('seated players do not hold a night open, connected or not', () => {
    const table = startTable(3);
    playHand(table);
    table.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);
    expect(table.room.nightId).toBeNull();
    expect(table.closes).toHaveLength(3);
  });

  test('a night with no hands is counted from its start, and deleted instead of recorded', () => {
    const table = startTable(2);
    deal(table);
    table.time.skip(3 * HOUR - 1);
    expect(table.room.checkNight()).toBe(false);
    table.time.skip(1);
    expect(table.room.checkNight()).toBe(true);
    expect(nights(table.db)).toEqual([]);
    for (const name of ['night_results', 'buy_ins', 'table_state']) {
      expect(table.db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get(), name).toEqual({ count: 0 });
    }
    expect(table.closes.map((close) => close.code)).toEqual([CLOSE_CODES.nightOver, CLOSE_CODES.nightOver]);
  });

  test('the next sit-down opens a new night with fresh stacks, full time banks and revision 0', () => {
    const table = startTable(2, { stacks: [1000, 1000] });
    deal(table);
    // The first to act uses 20 seconds of their time bank.
    const slow = view(table).turn!.seat;
    table.time.advance(50_000);
    finish(table);
    const first = openNightId(table);
    playHand(table);
    expect(table.room.turnClockState.timeBanks).toEqual({ [playerId(slow)]: 40_000 });
    expect(Object.values(stacks(table))).not.toEqual([1000, 1000]);
    table.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);

    for (const step of [join(0), join(1)]) step(table);
    const second = openNightId(table);
    expect(second).not.toBe(first);
    expect(nights(table.db).map((night) => [night.id, night.ended_at !== null])).toEqual([[first, true], [second, false]]);
    expect(view(table)).toMatchObject({ seq: 0, handStatus: 'waiting' });
    expect(stacks(table)).toEqual({ [playerId(0)]: 1000, [playerId(1)]: 1000 });
    expect(buyIns(table.db, second)).toEqual({ [playerId(0)]: { amount: 1000, times: 1 }, [playerId(1)]: { amount: 1000, times: 1 } });
    expect(table.room.turnClockState.timeBanks).toEqual({});
    // The night that ended keeps its own results.
    expect(sum(results(table.db, first))).toBe(2000);
    expect(Object.values(results(table.db, first))).not.toEqual([1000, 1000]);
    // The new night is timed from its own start.
    table.time.advance(3 * HOUR - 2 * MINUTE);
    expect(table.room.nightId).toBe(second);
  });

  test('a time bank does not refill within a night, across hands or a restart', () => {
    const table = startTable(2);
    deal(table);
    const slow = view(table).turn!.seat;
    table.time.advance(50_000);
    finish(table);
    for (let hand = 0; hand < 3; hand++) playHand(table);
    expect(table.room.turnClockState.timeBanks).toEqual({ [playerId(slow)]: 40_000 });
    const restarted = restartTable(table, table.settings, 2 * HOUR);
    expect(restarted.room.turnClockState.timeBanks).toEqual({ [playerId(slow)]: 40_000 });
  });

  test('someone sitting down ends an expired night that no check has caught yet', () => {
    const table = startTable(3);
    const first = openNightId(table);
    playHand(table);
    leave(2)(table);
    table.time.skip(3 * HOUR);
    join(2)(table);
    expect(table.closes).toEqual([{ index: 0, code: CLOSE_CODES.nightOver }, { index: 1, code: CLOSE_CODES.nightOver }]);
    expect(openNightId(table)).not.toBe(first);
    // Only the newcomer is at the new table, in the first seat.
    expect(view(table).seats.map((seat) => seat.player?.id ?? null)).toEqual([playerId(2), null, null]);
    expect(view(table).mySeat).toBe(0);
  });

  test('a hand still in progress when the window runs out is abandoned: results stand as of the last finished hand', () => {
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const afterFirstHand = results(table.db, night);
    table.time.advance(MINUTE);
    deal(table);
    table.time.skip(3 * HOUR);
    expect(view(table).handStatus).toBe('playing');
    expect(table.room.checkNight()).toBe(true);
    expect(nights(table.db)).toMatchObject([{ ended_at: endedAt, hands_played: 1 }]);
    expect(results(table.db, night)).toEqual(afterFirstHand);
    // The turn clock went with the hand.
    expect([...table.time.live(), ...table.time.nightChecks()]).toEqual([]);
  });

  /** Plays the hand in progress to its end, `pauseMs` before every action. */
  function playSlowly(table: Table, pauseMs: number): void {
    for (let now = view(table); now.handStatus === 'playing'; now = view(table)) {
      table.time.advance(pauseMs);
      (views(table)[actor(view(table))!]!.legalActions!.canCheck ? check : call)(table);
    }
  }

  test('a deal just inside the window keeps the night open: it does not close under people who are playing', () => {
    const table = startTable(3);
    const night = openNightId(table);
    playHand(table);
    table.time.advance(3 * HOUR - 30_000);
    deal(table);
    // The three-hour mark since the last finished hand passes during this hand, with the minute check running.
    playSlowly(table, 20_000);
    expect(table.closes).toEqual([]);
    expect(openNightId(table)).toBe(night);
    expect(nights(table.db)).toMatchObject([{ ended_at: null, hands_played: 2, last_hand_ended_at: table.time.wallNow() }]);
    expect(sum(results(table.db, night))).toBe(3000);
    // From here the window is counted from the end of that hand.
    table.time.advance(3 * HOUR - MINUTE);
    expect(table.closes).toEqual([]);
    table.time.advance(MINUTE + NIGHT_CHECK_INTERVAL_MS);
    expect(table.closes.length).toBe(3);
  });

  test('the first hand of a night, dealt just before three hours after the first sit-down, is played and recorded', () => {
    const table = startTable(2);
    const night = openNightId(table);
    table.time.advance(3 * HOUR - 10_000);
    deal(table);
    playSlowly(table, 20_000);
    expect(table.closes).toEqual([]);
    expect(nights(table.db)).toMatchObject([{ id: night, ended_at: null, hands_played: 1 }]);
    expect(buyIns(table.db, night)).toEqual({ [playerId(0)]: { amount: 1000, times: 1 }, [playerId(1)]: { amount: 1000, times: 1 } });
  });

  test('a restart does not forget that a hand was dealt', () => {
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    table.time.advance(3 * HOUR - 30_000);
    deal(table);
    const restarted = restartTable(table, table.settings, MINUTE);
    expect(openNightId(restarted)).toBe(night);
    expect(view(restarted).handStatus).toBe('playing');
    playSlowly(restarted, 20_000);
    expect(nights(restarted.db)).toMatchObject([{ ended_at: null, hands_played: 2 }]);
  });

  test('when a night closes on a hand nobody could advance, the books stand as of the start of that hand', () => {
    const table = startTable(3);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const atStart = stacks(table);
    table.time.advance(MINUTE);
    deal(table);
    call(table);
    expect(view(table).pots.length + view(table).seats.filter((seat) => (seat.player?.bet ?? 0) > 0).length).toBeGreaterThan(0);
    // Three hours pass in which the hand does not move: the turn clock cannot act (#51), the time is skipped.
    table.time.skip(3 * HOUR);
    expect(table.room.checkNight()).toBe(true);
    expect(nights(table.db)).toMatchObject([{ ended_at: endedAt, hands_played: 1 }]);
    expect(results(table.db, night)).toEqual(atStart);
    expect(sum(results(table.db, night))).toBe(3000);
    expect(Object.values(buyIns(table.db, night)).reduce((total, row) => total + row.amount, 0)).toBe(3000);
  });

  test('an overdue turn timeout cannot finish a hand in an expired night and keep it open', () => {
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const afterFirstHand = results(table.db, night);
    table.time.advance(MINUTE);
    deal(table);
    // The process was suspended for three hours: the turn timeout is overdue, and runs before the night check.
    table.time.skip(3 * HOUR);
    table.time.fireEarly();
    expect(table.closes.map((close) => close.code)).toEqual([CLOSE_CODES.nightOver, CLOSE_CODES.nightOver]);
    expect(table.room.nightId).toBeNull();
    expect(nights(table.db)).toMatchObject([{ ended_at: endedAt, hands_played: 1 }]);
    expect(results(table.db, night)).toEqual(afterFirstHand);
    expect([...table.time.live(), ...table.time.nightChecks()]).toEqual([]);
  });

  test('a player action cannot finish a hand in an expired night either', () => {
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const afterFirstHand = results(table.db, night);
    table.time.advance(MINUTE);
    deal(table);
    table.time.skip(3 * HOUR);
    turn({ kind: 'fold' })(table);
    expect(table.closes.map((close) => close.code)).toEqual([CLOSE_CODES.nightOver, CLOSE_CODES.nightOver]);
    expect(table.room.nightId).toBeNull();
    expect(nights(table.db)).toMatchObject([{ ended_at: endedAt, hands_played: 1 }]);
    expect(results(table.db, night)).toEqual(afterFirstHand);
  });

  test('a night that cannot be closed stays open, and the next check tries again', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    playHand(table);
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    table.time.skip(3 * HOUR);
    expect(table.room.checkNight()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(table.closes).toEqual([]);
    expect(nights(table.db)).toMatchObject([{ ended_at: null }]);
    table.db.exec('ALTER TABLE table_state_gone RENAME TO table_state');
    table.time.advance(NIGHT_CHECK_INTERVAL_MS);
    expect(table.closes).toHaveLength(2);
    expect(nights(table.db)[0]!.ended_at).not.toBeNull();
  });
});

describe('stopping and starting the server', () => {
  test('stopping does not end the night: a restart within the window resumes it, results and all', () => {
    const table = startTable(3);
    const night = openNightId(table);
    for (let hand = 0; hand < 3; hand++) playHand(table);
    deal(table);
    call(table);
    table.room.close();
    const before = { nights: nights(table.db), results: results(table.db, night), buyIns: buyIns(table.db, night), views: views(table) };

    const restarted = restartTable(table, table.settings, 3 * HOUR - 2 * MINUTE);
    expect(restarted.room.nightId).toBe(night);
    expect(nights(restarted.db)).toEqual(before.nights);
    expect(results(restarted.db, night)).toEqual(before.results);
    expect(buyIns(restarted.db, night)).toEqual(before.buyIns);
    expect(view(restarted)).toMatchObject({ handStatus: 'playing', seq: view(table).seq });
    expect(restarted.closes).toEqual([]);

    // The hand finishes after the restart and is counted once.
    finish(restarted);
    expect(nights(restarted.db)[0]).toMatchObject({ hands_played: 4 });
    expect(results(restarted.db, night)).toEqual(stacks(restarted));
    // And the restarted server goes on checking.
    restarted.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);
    expect(restarted.room.nightId).toBeNull();
  });

  test('the night closes at startup when the window ran out during downtime', () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    const endedAt = table.time.wallNow();
    const final = results(table.db, night);
    table.room.close();

    // Two days later. Nobody is connected to be told; the players who come back sit down at a new night.
    const restarted = restartTable(table, table.settings, 48 * HOUR);
    expect(nights(restarted.db)[0]).toMatchObject({ id: night, ended_at: endedAt, hands_played: 1 });
    expect(results(restarted.db, night)).toEqual(final);
    expect(restarted.room.nightId).not.toBe(night);
    expect(stacks(restarted)).toEqual({ [playerId(0)]: 1000, [playerId(1)]: 1000 });
    expect(view(restarted)).toMatchObject({ seq: 0, handStatus: 'waiting' });
    expect(logs.mock.calls.map(([line]) => line)).toEqual([expect.stringMatching(/ended while the server was stopped, after 1 hands/)]);
  });

  test('at startup a night with no hands is deleted, and a hand left in progress is abandoned', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const empty = startTable(2);
    deal(empty);
    const db = copyDb(empty.db);
    const later = { now: () => empty.time.wallNow() + 3 * HOUR, every: () => () => {} };
    const room = openTable({ db, settings: empty.settings, nightClock: later });
    expect(nights(db)).toEqual([]);
    expect(readTableState(db)).toBeNull();
    expect(room.nightId).toBeNull();

    const played = startTable(2);
    const night = openNightId(played);
    playHand(played);
    const final = results(played.db, night);
    deal(played);
    const restarted = restartTable(played, played.settings, 3 * HOUR);
    expect(nights(restarted.db)[0]).toMatchObject({ id: night, hands_played: 1 });
    expect(nights(restarted.db)[0]!.ended_at).not.toBeNull();
    expect(results(restarted.db, night)).toEqual(final);
    expect(view(restarted).handStatus).toBe('waiting');
  });

  test('an open night keeps the settings it opened with; changed defaults are for the next night', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(3);
    for (const step of [deal, call]) step(table);
    const changed = { ...table.settings, smallBlind: 25, bigBlind: 50, startingStack: 5000, maxSeats: 6, turnTimeMs: 45_000, timeBankMs: 20_000 };
    const restarted = restartTable(table, changed);
    expect(view(restarted)).toMatchObject({
      seq: 2, handStatus: 'playing', maxSeats: 3, blinds: { small: 5, big: 10 },
      turn: { clock: { turnTimeMs: 30_000, timeBankFullMs: 60_000 } },
    });
    expect(restarted.room.tableState.settings).toEqual(table.settings);

    const next = restartTable(restarted, changed, 4 * HOUR);
    expect(view(next)).toMatchObject({ seq: 0, maxSeats: 6, blinds: { small: 25, big: 50 } });
    expect(Object.values(stacks(next))).toEqual([5000, 5000, 5000]);
    expect(JSON.parse(nights(next.db).at(-1)!.settings_json)).toEqual(changed);
  });

  test('a table saved for another night, or for none, is set aside', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const nightId of [null, 'another-night']) {
      const table = startTable(2);
      playHand(table);
      const saved = JSON.parse(readTableState(table.db)!);
      table.db.prepare('UPDATE table_state SET state_json = ?').run(JSON.stringify({ ...saved, nightId }));
      const restarted = restartTable(table);
      expect(restarted.db.prepare('SELECT reason FROM table_state_rejected').all()).toEqual([
        { reason: expect.stringMatching(nightId === null ? /belongs to no night/ : /another-night, which is not the open night/) },
      ]);
      // The night goes on: the players sit back down with what they had.
      expect(restarted.room.nightId).toBe(openNightId(table));
      expect(stacks(restarted)).toEqual(stacks(table));
    }
    expect(errors).toHaveBeenCalledTimes(2);
  });

  test('a night whose settings cannot be read is ended at startup, not played on', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    table.db.prepare('UPDATE nights SET settings_json = ?').run('{"bigBlind":0}');
    const restarted = restartTable(table);
    expect(errors.mock.calls[0]![0]).toMatch(/settings that cannot be read/);
    expect(nights(restarted.db)[0]!.ended_at).not.toBeNull();
    expect(restarted.room.nightId).not.toBe(night);
  });
});

describe('sitting back down in the same night', () => {
  test('restores your stack by player id instead of buying in again', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(3, { seed: 5 });
    const night = openNightId(table);
    bustSomeone(table);
    const held = results(table.db, night);
    expect(Object.values(held).sort()).not.toEqual([1000, 1000, 1000]);
    // A hand is in progress when the saved table is lost: everyone has to sit down again.
    deal(table);
    expect(view(table).handStatus).toBe('playing');
    table.db.prepare('UPDATE table_state SET state_json = ?').run('garbage');
    const restarted = restartTable(table, table.settings, HOUR);

    expect(restarted.room.nightId).toBe(night);
    expect(stacks(restarted)).toEqual(Object.fromEntries(Object.entries(held).filter(([, stack]) => stack > 0)));
    expect(Object.values(buyIns(restarted.db, night)).map((row) => row.times)).toEqual([1, 1, 1]);
    expect(results(restarted.db, night)).toEqual(held);
    expect(sum(held)).toBe(3000);
  });
});

describe("when you're out, you're out", () => {
  function busted() {
    const table = startTable(3, { seed: 3 });
    const loser = bustSomeone(table);
    return { table, loser, night: openNightId(table) };
  }

  test('a player who loses everything is recorded with 0 at the end of the hand and keeps their seat through the showdown', () => {
    const { table, loser, night } = busted();
    expect(results(table.db, night)[playerId(loser)]).toBe(0);
    // Everyone, the loser included, sees the seat as out for the night, not as sitting out.
    for (const seen of views(table)) expect(seen!.seats[loser]!.player).toMatchObject({ id: playerId(loser), stack: 0, status: 'out' });
    expect(views(table)[loser]).toMatchObject({ mySeat: loser, handStatus: 'complete' });
    expect(sum(results(table.db, night))).toBe(3000);
  });

  test('from the end of that hand they can ask for the table and nothing else, seated or not, online or not, also after a restart', () => {
    const first = busted();
    const { loser } = first;
    for (const table of [first.table, restartTable(first.table, first.table.settings, MINUTE)]) {
      const who = table.clients[loser]!;
      const seq = view(table).seq;
      for (const message of [
        { kind: 'deal', expectedSeq: seq, requestId: 91 } as const,
        { kind: 'sit-out', requestId: 93 } as const,
        { kind: 'sit-in', requestId: 94 } as const,
      ]) {
        table.room.receive(who.connection, message);
        expect(who.messages.at(-1)).toEqual({
          kind: 'error', code: 'illegal-action', message: 'You are out of chips for tonight. You can keep watching.', replyTo: message.requestId,
        });
      }
      expect(view(table)).toMatchObject({ seq, handStatus: 'complete' });
      expect(views(table)[loser]!.seats[loser]!.player).toMatchObject({ status: 'out', seatMode: 'playing' });
      // Out wins over offline: the seat is not waiting for anyone to come back.
      leave(loser)(table);
      expect(view(table).seats[loser]!.player).toMatchObject({ status: 'out' });
      join(loser)(table);
      expect(views(table)[loser]).toMatchObject({ mySeat: loser });
    }
  });

  test('heads-up, the loser stays in the seat as out for the night: no deal is possible, and they are told all the same', () => {
    const table = startTable(2, { seed: 3 });
    const loser = bustSomeone(table);
    const winner = 1 - loser;
    expect(views(table)[loser]!.seats[loser]!.player).toMatchObject({ status: 'out', stack: 0 });
    expect(views(table)[winner]!.seats[loser]!.player).toMatchObject({ status: 'out' });
    expect(views(table)[winner]!.seats[winner]!.player).toMatchObject({ status: 'active', stack: 2000 });
    const who = table.clients[winner]!;
    table.room.receive(who.connection, { kind: 'deal', expectedSeq: view(table).seq, requestId: 8 });
    expect(who.messages.at(-1)).toMatchObject({ kind: 'error', code: 'cannot-deal', replyTo: 8 });
    // The seat stays, with the hand that lost, until a deal can empty it or the night ends.
    expect(views(table)[loser]).toMatchObject({ mySeat: loser, handStatus: 'complete' });
  });

  test('a seat with no chips during a hand is all in, not out', () => {
    const table = startTable(2, { seed: 3 });
    deal(table);
    turn({ kind: 'raise', to: views(table)[actor(view(table))!]!.legalActions!.maxRaiseTo! })(table);
    expect(view(table).seats.map((seat) => seat.player!.status)).not.toContain('out');
  });

  test('their seat is emptied when the next hand is dealt, and they keep watching without a seat', () => {
    const { table, loser } = busted();
    deal(table);
    const watching = views(table)[loser]!;
    expect(watching).toMatchObject({ mySeat: null, handStatus: 'playing', legalActions: null });
    expect(watching.seats[loser]!.player).toBeNull();
    expect(watching.seats.every((seat) => seat.player?.cards.kind !== 'shown')).toBe(true);
    expect(table.clients[loser]!.messages.at(-1)).toMatchObject({
      kind: 'snapshot', watching: { id: playerId(loser), name: `Player ${loser}`, avatar: '🦊' },
    });
    // Seated players are not told they are watching.
    const seated = [0, 1, 2].find((index) => index !== loser)!;
    expect(table.clients[seated]!.messages.at(-1)).not.toHaveProperty('watching');
    expect(table.closes).toEqual([]);
    // The watcher sees the hand go on.
    finish(table);
    expect(views(table)[loser]).toMatchObject({ mySeat: null, handStatus: 'complete' });
  });

  test('a refused deal empties no seat', () => {
    const table = startTable(2, { seed: 3 });
    const loser = bustSomeone(table);
    deal(table);
    expect(table.clients[0]!.messages.at(-1)).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    expect(view(table).seats[loser]!.player).toMatchObject({ stack: 0 });
  });

  test('they cannot sit back down that night, by reconnecting or by name', () => {
    const { table, loser, night } = busted();
    deal(table);
    finish(table);
    for (const hello of [
      { kind: 'hello', playerId: playerId(loser), avatar: '🐼' } as const,
      { kind: 'hello', name: `player ${loser}`, avatar: '🐼' } as const,
    ]) {
      leave(loser)(table);
      const messages: unknown[] = [];
      const connection = { send: (message: unknown) => messages.push(message), close: () => {} };
      table.room.receive(connection, hello);
      expect(messages.at(-1)).toMatchObject({ kind: 'snapshot', snapshot: { mySeat: null }, watching: { id: playerId(loser), avatar: '🐼' } });
      table.room.disconnect(connection);
      join(loser)(table);
    }
    expect(views(table)[loser]!.seats[loser]!.player).toBeNull();
    expect(buyIns(table.db, night)[playerId(loser)]).toEqual({ amount: 1000, times: 1 });
    expect(results(table.db, night)[playerId(loser)]).toBe(0);
    // Not after a restart either.
    const restarted = restartTable(table, table.settings, HOUR);
    expect(views(restarted)[loser]).toMatchObject({ mySeat: null });
    expect(results(restarted.db, night)[playerId(loser)]).toBe(0);
  });

  test('a watcher can ask for the table and nothing else', () => {
    const { table, loser } = busted();
    deal(table);
    finish(table);
    const who = table.clients[loser]!;
    const seq = view(table).seq;
    for (const message of [
      { kind: 'deal', expectedSeq: seq, requestId: 91 } as const,
      { kind: 'act', action: { kind: 'fold' }, expectedSeq: seq, requestId: 92 } as const,
      { kind: 'sit-out', requestId: 93 } as const,
      { kind: 'sit-in', requestId: 94 } as const,
    ]) {
      table.room.receive(who.connection, message);
      expect(who.messages.at(-1)).toEqual({
        kind: 'error', code: 'illegal-action', message: 'You are out of chips for tonight. You can keep watching.', replyTo: message.requestId,
      });
    }
    expect(view(table).seq).toBe(seq);
  });

  test("a watcher never sees anyone's hole cards before the showdown, and is never put on the turn clock", () => {
    const { table, loser } = busted();
    deal(table);
    let steps = 0;
    for (let now = view(table); now.handStatus === 'playing'; now = view(table), steps++) {
      // What the server last pushed to the watcher, and what a sync returns: neither shows a card in anyone's hand.
      const pushed = table.clients[loser]!.messages.at(-1) as { kind: string; snapshot: typeof now };
      for (const seen of [pushed.snapshot, views(table)[loser]!]) {
        expect(seen.mySeat).toBeNull();
        expect(seen.legalActions).toBeNull();
        expect(seen.seats.flatMap((seat) => (seat.player ? [seat.player.cards.kind] : []))).not.toContain('shown');
      }
      expect(table.room.turnClockState.running?.playerId).not.toBe(playerId(loser));
      expect(now.turn?.seat).not.toBe(loser);
      (views(table)[actor(now)!]!.legalActions!.canCheck ? check : call)(table);
    }
    expect(steps).toBeGreaterThan(3);
    // Checked down to a showdown: the watcher sees each hand exactly as the other player at the table does.
    const end = views(table);
    const [a, b] = [0, 1, 2].filter((index) => index !== loser) as [number, number];
    for (const [owner, other] of [[a, b], [b, a]] as const) {
      const seat = end[owner]!.mySeat!;
      expect(end[loser]!.seats[seat]!.player!.cards).toEqual(end[other]!.seats[seat]!.player!.cards);
    }
    expect(end[loser]!.seats.some((seat) => seat.player?.cards.kind === 'shown')).toBe(true);
  });

  test('a sync answers a watcher alone, with who is watching, and changes nothing', () => {
    const { table, loser } = busted();
    deal(table);
    const who = table.clients[loser]!;
    const others = [0, 1, 2].filter((index) => index !== loser).map((index) => table.clients[index]!.messages.length);
    const seq = view(table).seq;
    table.room.receive(who.connection, { kind: 'sync', requestId: 77 });
    expect(who.messages.at(-1)).toMatchObject({
      kind: 'snapshot', replyTo: 77, snapshot: { mySeat: null, seq }, watching: { id: playerId(loser) },
    });
    expect([0, 1, 2].filter((index) => index !== loser).map((index) => table.clients[index]!.messages.length)).toEqual(others);
  });

  test('a connected watcher does not count towards a deal', () => {
    const { table, loser } = busted();
    deal(table);
    finish(table);
    const [stays, goes] = [0, 1, 2].filter((index) => index !== loser) as [number, number];
    leave(goes)(table);
    // Two connections, one of them the watcher: one player with chips is not enough.
    const who = table.clients[stays]!;
    table.room.receive(who.connection, { kind: 'deal', expectedSeq: views(table)[stays]!.seq, requestId: 5 });
    expect(who.messages.at(-1)).toMatchObject({ kind: 'error', code: 'cannot-deal', replyTo: 5 });
    expect(views(table)[stays]!.handStatus).toBe('complete');
  });

  test('between the bust and the next deal the seat is not dealt in or charged a blind, also across a restart', () => {
    for (const restart of [false, true]) {
      const first = busted();
      const { loser, night } = first;
      const table = restart ? restartTable(first.table, first.table.settings, MINUTE) : first.table;
      const before = stacks(table);
      expect(before[playerId(loser)]).toBe(0);
      expect(views(table)[loser]).toMatchObject({ mySeat: loser, legalActions: null });
      // Someone with chips deals; that empties the busted seat.
      const who = table.clients[[0, 1, 2].find((index) => index !== loser)!]!;
      table.room.receive(who.connection, { kind: 'deal', expectedSeq: view(table).seq, requestId: 6 });
      const dealt = views(table)[loser]!;
      expect(dealt).toMatchObject({ mySeat: null, handStatus: 'playing' });
      expect(dealt.seats[loser]!.player).toBeNull();
      expect(dealt.seats.filter((seat) => seat.player).length).toBe(2);
      // Every chip is still with the two who play: in a stack, a bet or the pot.
      expect(chips(dealt)).toBe(3000);
      finish(table);
      expect(results(table.db, night)[playerId(loser)]).toBe(0);
      expect(sum(results(table.db, night))).toBe(3000);
      expect(sum(stacks(table))).toBe(3000);
    }
  });

  test('the emptied seat is free for someone new, and a full table still turns a new player away', () => {
    const { table, loser } = busted();
    deal(table);
    finish(table);
    table.db.prepare('INSERT INTO players (id, name, name_key, avatar, created_at, last_seen_at) VALUES (?, ?, ?, ?, 1, 1)')
      .run('late', 'Late', 'late', '🦊');
    const messages: unknown[] = [];
    const late = { send: (message: unknown) => messages.push(message), close: () => {} };
    table.room.receive(late, { kind: 'hello', playerId: 'late', avatar: '🦊' });
    expect(messages.at(-1)).toMatchObject({ kind: 'snapshot', snapshot: { mySeat: loser } });
    const turnedAway: unknown[] = [];
    table.room.receive({ send: (message: unknown) => turnedAway.push(message), close: () => {} }, { kind: 'hello', name: 'Fifth', avatar: '🦊' });
    expect(turnedAway).toEqual([{ kind: 'error', code: 'table-full', message: 'The table is full.' }]);
  });

  test('a watcher is sent the night-over close with everyone else, and sits down again the next night', () => {
    const { table, loser } = busted();
    deal(table);
    finish(table);
    table.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);
    expect(table.closes.map((close) => close.index).sort()).toEqual([0, 1, 2]);
    join(loser)(table);
    expect(view(table)).toMatchObject({ mySeat: 0 });
    expect(stacks(table)).toEqual({ [playerId(loser)]: 1000 });
  });

  test('a player who is out stays out while the write that says so is failing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(3, { seed: 3 });
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    const loser = bustSomeone(table);
    deal(table);
    for (const step of [leave(loser), join(loser)]) step(table);
    expect(views(table)[loser]).toMatchObject({ mySeat: null });
    expect(view(table).seats[loser]!.player).toBeNull();
  });
});

describe('writes that belong together', () => {
  test('a hand whose last write failed is not half recorded, and is counted once after a restart replays it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(2);
    const night = openNightId(table);
    playHand(table);
    const before = { night: nights(table.db)[0], results: results(table.db, night) };
    deal(table);
    while (view(table).street !== 'river') (views(table)[actor(view(table))!]!.legalActions!.canCheck ? check : call)(table);
    check(table);
    // The write that ends the hand fails at its last statement: the table row. The results must not be kept without it.
    table.db.exec("CREATE TRIGGER no_writes BEFORE UPDATE ON table_state BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    check(table);
    expect(view(table).handStatus).toBe('complete');
    expect(nights(table.db)[0]).toEqual(before.night);
    expect(results(table.db, night)).toEqual(before.results);

    // A crash here brings back the table as last saved: the same hand, one action from its end.
    const crashed = restartTable(table);
    expect(view(crashed)).toMatchObject({ handStatus: 'playing', street: 'river' });
    check(crashed);
    expect(nights(crashed.db)[0]).toMatchObject({ hands_played: 2 });
    expect(results(crashed.db, night)).toEqual(stacks(crashed));
    expect(stacks(crashed)).toEqual(stacks(table));

    // Without a crash, the next write that works records the hand, once, with the stacks it ended on.
    const ended = stacks(table);
    table.db.exec('DROP TRIGGER no_writes');
    deal(table);
    expect(nights(table.db)[0]).toMatchObject({ hands_played: 2 });
    expect(results(table.db, night)).toEqual(ended);
    finish(table);
    expect(nights(table.db)[0]).toMatchObject({ hands_played: 3 });
    expect(sum(results(table.db, night))).toBe(2000);
  });

  test('a night that ends while writes were failing still records the hands that finished', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    const night = openNightId(table);
    table.db.exec("CREATE TRIGGER no_writes BEFORE UPDATE ON table_state BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    playHand(table);
    const ended = stacks(table);
    const endedAt = table.time.wallNow();
    expect(nights(table.db)[0]).toMatchObject({ hands_played: 0 });
    table.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);
    expect(nights(table.db)).toMatchObject([{ id: night, hands_played: 1, ended_at: endedAt }]);
    expect(results(table.db, night)).toEqual(ended);
    expect(table.room.unsaved).toBeNull();
  });

  test('a sit-down that cannot be recorded seats nobody and opens no night', () => {
    const table = startTable(0);
    table.db.exec("CREATE TRIGGER no_buy_ins BEFORE INSERT ON buy_ins BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    expect(() => join(0)(table)).toThrow(/disk is full/);
    expect(nights(table.db)).toEqual([]);
    expect(table.room.nightId).toBeNull();
    table.db.exec('DROP TRIGGER no_buy_ins');
    join(0)(table);
    expect(view(table)).toMatchObject({ mySeat: 0 });
    expect(nights(table.db)).toHaveLength(1);
  });
});

describe('the repeating check', () => {
  test('runs only while a night is open and stops for good when the room closes', () => {
    const table = startTable(2);
    playHand(table);
    expect(table.time.nightChecks()).toHaveLength(1);
    table.room.close();
    expect(table.time.nightChecks()).toEqual([]);
    // Even a scheduler that ignored the cancel cannot end the night of a closed room.
    table.time.skip(4 * HOUR);
    table.time.fireEverything();
    expect(table.room.checkNight()).toBe(false);
    expect(nights(table.db)).toMatchObject([{ ended_at: null }]);
    expect(table.closes).toEqual([]);
    expect(readTableState(table.db)).not.toBeNull();
  });

  test('a restored room checks too, and a stale tick from an ended night does nothing', () => {
    const table = startTable(2);
    playHand(table);
    const restarted = restartTable(table);
    expect(restarted.time.nightChecks()).toHaveLength(1);
    restarted.time.advance(3 * HOUR + NIGHT_CHECK_INTERVAL_MS);
    expect(restarted.room.nightId).toBeNull();
    restarted.time.fireEverything();
    expect(nights(restarted.db)).toHaveLength(1);
  });

  test('the system clock checks on an interval that does not keep the process alive', () => {
    vi.useFakeTimers();
    try {
      const intervals = vi.spyOn(globalThis, 'setInterval');
      const tick = vi.fn();
      const stop = systemNightClock.every(tick, NIGHT_CHECK_INTERVAL_MS);
      expect((intervals.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
      vi.advanceTimersByTime(3 * NIGHT_CHECK_INTERVAL_MS);
      expect(tick).toHaveBeenCalledTimes(3);
      stop();
      vi.advanceTimersByTime(3 * NIGHT_CHECK_INTERVAL_MS);
      expect(tick).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('wait is a step like any other', () => {
  // Keeps the shared step in use here: a night is not shortened by time that passes during a hand.
  const table = startTable(2);
  deal(table);
  wait(2 * MINUTE)(table);
  expect(table.room.nightId).not.toBeNull();
});

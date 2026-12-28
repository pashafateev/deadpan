import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ServerMessage } from '@deadpan/shared';
import {
  admin, chips, deal, join, leave, playerId, restartTable, sitIn, sitOut, startTable, turn, view, views, wait,
  withoutClock, type Step, type Table,
} from './persistence.test-support';
import { parseTableState, readTableState } from './tableState';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

const { turnTimeMs, timeBankMs } = DEFAULT_TABLE_SETTINGS;
const call = turn({ kind: 'call' });
const check = turn({ kind: 'check' });
const fold = turn({ kind: 'fold' });
const raise = (to: number) => turn({ kind: 'raise', to });

afterEach(() => vi.restoreAllMocks());

/**
 * The claim of #9, checked after every step: stop the table there, start it
 * again from the database, and every player sees what they saw; then play the
 * rest of the steps on both tables and they never differ.
 */
function expectRestartAnywhere(start: () => Table, steps: readonly Step[]): void {
  for (let stopAfter = 0; stopAfter <= steps.length; stopAfter++) {
    const control = start();
    for (const step of steps.slice(0, stopAfter)) step(control);
    const restarted = restartTable(control);
    const context = `restart after step ${stopAfter} of ${steps.length}`;
    expect(withoutClock(views(restarted)), context).toEqual(withoutClock(views(control)));
    expectFreshClock(restarted, context);
    // The restart gave the player to act a new clock; give the control the same so the two stay in step.
    control.room.rearmTurnClock();
    expect(views(restarted), context).toEqual(views(control));
    steps.slice(stopAfter).forEach((step, index) => {
      step(control);
      step(restarted);
      expect(views(restarted), `${context}, then step ${stopAfter + index + 1}`).toEqual(views(control));
      expect(chips(view(restarted))).toBe(chips(view(control)));
    });
  }
}

function expectFreshClock(table: Table, context = ''): void {
  const now = view(table);
  if (now.handStatus !== 'playing' || !now.turn) return;
  expect(now.turn.clock, context).toMatchObject({ turnRemainingMs: turnTimeMs });
}

describe('a table restarted from its database', () => {
  test('is the same heads-up at every point of two hands, from sitting down to the second showdown', () => {
    expectRestartAnywhere(() => startTable(2), [
      deal, call, check, check, raise(40), call, check, check, check, check,
      deal, raise(60), call, check, raise(100), fold,
    ]);
  });

  test('is the same at every point of a three-way all-in with side pots', () => {
    // Two players bust, so the next hand is heads-up.
    const steps = [deal, raise(200), call, raise(500), call, call, raise(500), call, deal, fold];
    const start = () => startTable(4, { stacks: [200, 500, 1000, 1000] });
    // The hand this test is about: stopped on the flop with a main pot, a side pot and two players all in.
    const flop = start();
    for (const step of steps.slice(0, 6)) step(flop);
    expect(view(flop)).toMatchObject({ street: 'flop', pots: [{ amount: 800 }, { amount: 900 }] });
    expect(view(flop).seats.map((seat) => seat.player!.status)).toEqual(['all-in', 'all-in', 'active', 'active']);
    expectRestartAnywhere(start, steps);
  });

  test('keeps an away player on the bench, and the button moving past them, across three hands', () => {
    expectRestartAnywhere(() => startTable(4), [
      sitOut(2), deal, call, call, check, check, check, fold, check, check, check, check,
      deal, fold, fold,
      sitIn(2), sitOut(0), deal, fold, fold,
    ]);
  });

  test('the button is where it was, with an away seat between it and the blinds', () => {
    const table = startTable(4);
    for (const step of [sitOut(1), deal, fold, fold, deal]) step(table);
    const before = view(table);
    expect(before.seats[1]!.player).toMatchObject({ status: 'sitting-out', seatMode: 'away', stack: 1000 });
    const after = view(restartTable(table));
    expect(after).toMatchObject({
      buttonSeat: before.buttonSeat, smallBlindSeat: before.smallBlindSeat, bigBlindSeat: before.bigBlindSeat,
    });
    expect(after.seats[1]!.player).toMatchObject({ status: 'sitting-out', seatMode: 'away', stack: 1000 });
  });

  test('keeps an auto-fold seat folding when the action reaches it', () => {
    expectRestartAnywhere(() => startTable(3), [
      admin(1, 'auto-fold'), deal, call, check, check, check, check, check, check, check,
      deal, call, admin(1, 'playing'), check, check, check, check, check, check, check,
      deal, call, call, check,
    ]);
  });

  test('keeps a player whose time ran out in the hand they checked, and away after it', () => {
    const everything = turnTimeMs + timeBankMs;
    const steps = [deal, call, call, check, wait(everything), check, check, check, check, check, check, check, check, deal, fold];
    const table = startTable(3);
    for (const step of steps.slice(0, 5)) step(table);
    expect(view(table).seats.find((seat) => seat.player!.seatModeReason === 'timeout')?.player)
      .toMatchObject({ status: 'active', seatMode: 'away' });
    expectRestartAnywhere(() => startTable(3), steps);
  });

  test('keeps a disconnected player in the hand, and they come back to their own cards', () => {
    expectRestartAnywhere(() => startTable(3), [
      deal, leave(1), call, wait(turnTimeMs + timeBankMs), check, join(1), check, check, check, check, check, check,
    ]);
    const table = startTable(3);
    for (const step of [deal, leave(2)]) step(table);
    const restarted = restartTable(table);
    for (const each of [table, restarted]) join(2)(each);
    expect(views(restarted)[2]!.seats[2]!.player!.cards).toEqual(views(table)[2]!.seats[2]!.player!.cards);
    expect(views(restarted)[2]!.seats[2]!.player!.cards.kind).toBe('shown');
  });

  test('keeps players who sat down before any hand was dealt, including one who then left', () => {
    expectRestartAnywhere(() => startTable(2, { settings: { maxSeats: 4 } }), [join(2), leave(1), join(3), join(1), deal, fold, fold, fold]);
  });

  test('a seat mode changed without a new revision survives', () => {
    const table = startTable(3);
    for (const step of [deal, sitOut(0)]) step(table);
    const { seq } = view(table);
    const restarted = restartTable(table);
    expect(view(restarted).seq).toBe(seq);
    expect(view(restarted).seats[0]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'self' });
    sitIn(0)(restarted);
    expect(view(restartTable(restarted)).seats[0]!.player).toMatchObject({ seatMode: 'playing', seatModeReason: null });
  });

  test('an admin seat mode survives with its reason, and still cannot be cleared by the player', () => {
    const table = startTable(3);
    admin(2, 'away')(table);
    const restarted = restartTable(table);
    expect(view(restarted).seats[2]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'admin' });
    sitIn(2)(restarted);
    expect(restarted.clients[2]!.messages.at(-1)).toMatchObject({ kind: 'error', code: 'illegal-action' });
  });

  test('continues the revision count, so the next action is the next revision', () => {
    const table = startTable(2);
    for (const step of [deal, call, check]) step(table);
    const restarted = restartTable(table);
    expect(view(restarted).seq).toBe(3);
    check(restarted);
    expect(view(restarted).seq).toBe(4);
  });
});

describe('time banks across a restart', () => {
  const slow = turnTimeMs + 10_000;

  test('a time bank spent on finished turns stays spent', () => {
    const table = startTable(2);
    for (const step of [deal, wait(slow), call]) step(table);
    const restarted = restartTable(table);
    // Seat 0 used 10 seconds of bank calling; seat 1 is on a fresh clock with a full bank.
    expect(view(restarted).turn).toEqual({
      seat: 1, clock: { turnTimeMs, timeBankFullMs: timeBankMs, turnRemainingMs: turnTimeMs, timeBankRemainingMs: timeBankMs },
    });
    for (const step of [check, check]) step(restarted);
    expect(view(restarted).turn).toMatchObject({ seat: 0, clock: { timeBankRemainingMs: timeBankMs - 10_000 } });
  });

  test('the turn that was interrupted starts again: full turn time, and the time bank as it was when that turn began', () => {
    const table = startTable(2);
    for (const step of [deal, wait(slow), call, check, check, wait(turnTimeMs + 25_000)]) step(table);
    expect(view(table).turn).toMatchObject({ seat: 0, clock: { turnRemainingMs: 0, timeBankRemainingMs: timeBankMs - 35_000 } });
    // The same whether the process died there or something was published, and so saved, during the turn.
    expect(view(restartTable(table)).turn).toMatchObject({ seat: 0, clock: { timeBankRemainingMs: timeBankMs - 10_000 } });
    for (const step of [leave(1), join(1), sitOut(1)]) step(table);
    const restarted = restartTable(table);
    expect(view(restarted).turn).toMatchObject({
      seat: 0, clock: { turnRemainingMs: turnTimeMs, timeBankRemainingMs: timeBankMs - 10_000 },
    });
    // The fresh clock is a real one: it runs out after the turn time and what is left of the bank.
    wait(turnTimeMs + timeBankMs - 10_000 - 1)(restarted);
    expect(view(restarted).turn?.seat).toBe(0);
    wait(1)(restarted);
    expect(view(restarted).seats[0]!.player).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout' });
  });

  test('an empty time bank stays empty', () => {
    const table = startTable(2);
    for (const step of [deal, wait(turnTimeMs + timeBankMs - 1), call]) step(table);
    const restarted = restartTable(table);
    for (const step of [check, check]) step(restarted);
    expect(view(restarted).turn).toMatchObject({ seat: 0, clock: { timeBankRemainingMs: 1 } });
  });
});

describe('saving', () => {
  /** What the database holds at the moment each snapshot reaches a player. */
  function savedAtEachSnapshot(table: Table, index: number) {
    const seen: { sent: ServerMessage; saved: ReturnType<typeof parseTableState> }[] = [];
    const who = table.clients[index]!;
    const send = who.connection.send;
    who.connection.send = (message) => {
      if (message.kind === 'snapshot') seen.push({ sent: message, saved: parseTableState(readTableState(table.db)!) });
      send(message);
    };
    return seen;
  }

  test('every snapshot a player receives is already in the database', () => {
    const table = startTable(3);
    const seen = savedAtEachSnapshot(table, 0);
    const everything = turnTimeMs + timeBankMs;
    for (const step of [deal, call, sitOut(1), call, wait(everything), admin(2, 'auto-fold'), leave(2), join(2)]) step(table);
    expect(seen.length).toBeGreaterThanOrEqual(8);
    for (const { sent, saved } of seen) {
      if (sent.kind !== 'snapshot') continue;
      expect(saved.seq).toBe(sent.snapshot.seq);
      for (const seat of sent.snapshot.seats) {
        const mode = saved.seatModes[seat.player!.id];
        expect({ mode: mode?.mode ?? 'playing', reason: mode?.reason ?? null })
          .toEqual({ mode: seat.player!.seatMode, reason: seat.player!.seatModeReason });
      }
    }
  });

  test('the saved document is small, plain JSON, and names the seams for nights and pre-actions', () => {
    const table = startTable(9);
    for (const step of [deal, call, call, call]) step(table);
    const text = readTableState(table.db)!;
    expect(text.length).toBeLessThan(20_000);
    const saved = parseTableState(text);
    expect(saved).toMatchObject({ version: 1, seq: 4, settings: table.settings, nightId: null, preActions: {} });
    expect(saved).toEqual(JSON.parse(JSON.stringify(table.room.tableState)));
    // Undo history holds earlier states of the hand; it is not saved.
    expect(saved.engine.engine.previousStates).toEqual([]);
  });

  test('a time bank spent on a turn is saved when that turn ends', () => {
    const table = startTable(2);
    for (const step of [deal, wait(turnTimeMs + 7_000), call]) step(table);
    expect(parseTableState(readTableState(table.db)!).timeBanks).toEqual({ [playerId(0)]: timeBankMs - 7_000 });
  });

  test('a time bank emptied by a turn the room could not act on is saved, though nothing is published', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    vi.spyOn(table.room, 'missedTurn').mockImplementation(() => { throw new Error('engine fault'); });
    wait(turnTimeMs + timeBankMs)(table);
    expect(parseTableState(readTableState(table.db)!).timeBanks).toEqual({ [playerId(0)]: 0 });
  });

  test('a connection coming or going writes nothing when the table itself is unchanged', () => {
    const table = startTable(3);
    for (const step of [deal, call]) step(table);
    const writes = vi.spyOn(table.db, 'prepare');
    const count = () => writes.mock.calls.filter(([sql]) => sql.includes('INSERT INTO table_state')).length;
    for (const step of [leave(2), join(2), wait(5_000), leave(1), join(1)]) step(table);
    expect(count()).toBe(0);
    call(table);
    expect(count()).toBe(1);
  });

  test('a write that fails is logged and play goes on; the next change is saved', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    call(table);
    expect(view(table)).toMatchObject({ seq: 2, street: 'preflop' });
    expect(errors).toHaveBeenCalledWith('Could not save the table:', expect.anything());
    table.db.exec('ALTER TABLE table_state_gone RENAME TO table_state');
    check(table);
    expect(parseTableState(readTableState(table.db)!).seq).toBe(3);
  });

  test('closing the room saves once more, so a write that failed earlier is not lost', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    call(table);
    table.db.exec('ALTER TABLE table_state_gone RENAME TO table_state');
    expect(parseTableState(readTableState(table.db)!).seq).toBe(1);
    table.room.close();
    expect(parseTableState(readTableState(table.db)!).seq).toBe(2);
  });

  test('a closed room writes nothing more, even as its connections drop', () => {
    const table = startTable(2);
    deal(table);
    table.room.close();
    const writes = vi.spyOn(table.db, 'prepare');
    const sent = table.clients[0]!.messages.length;
    for (const step of [sitOut(1), leave(1)]) step(table);
    expect(writes.mock.calls.filter(([sql]) => sql.includes('table_state'))).toEqual([]);
    // Nor does it read the database to tell anyone: at shutdown the sockets close after the database has.
    expect(writes).not.toHaveBeenCalled();
    expect(table.clients[0]!.messages).toHaveLength(sent);
  });
});

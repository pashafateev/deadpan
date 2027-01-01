import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ServerMessage } from '@deadpan/shared';
import {
  admin, chips, copyDb, deal, join, leave, playerId, restartTable, sitIn, sitOut, startTable, turn, view, views, wait,
  withoutClock, type Step, type Table,
} from './persistence.test-support';
import { openTable } from './restoreTable';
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
    const steps = [deal, call, call, check, wait(everything), check, check, check, check, check, check, deal, fold];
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

  test('the saved document is small, plain JSON, and names its night and the seam for pre-actions', () => {
    const table = startTable(9);
    for (const step of [deal, call, call, call]) step(table);
    const text = readTableState(table.db)!;
    expect(text.length).toBeLessThan(20_000);
    const saved = parseTableState(text);
    expect(saved).toMatchObject({ version: 1, seq: 4, settings: table.settings, nightId: table.room.nightId, preActions: {} });
    expect(saved.nightId).toMatch(/^[0-9a-f-]{36}$/);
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

  test('while writes fail play goes on from memory, and the room says how long the table has been unsaved', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    expect(table.room.unsaved).toBeNull();
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    const before = Date.now();
    for (const step of [call, check, check, check]) step(table);
    // Every action was applied and acknowledged; the database still holds the deal.
    expect(view(table)).toMatchObject({ seq: 5, street: 'turn' });
    expect(table.room.unsaved).toEqual({ since: expect.any(Number), failedWrites: 4, savedSeq: 1 });
    expect(table.room.unsaved!.since).toBeGreaterThanOrEqual(before);
    expect(table.room.unsaved!.since).toBeLessThanOrEqual(Date.now());
    // One error when it starts, not one per action; it says what a restart would bring back.
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![0]).toMatch(/not being saved.*revision 1/);
    expect(logs).not.toHaveBeenCalled();

    table.db.exec('ALTER TABLE table_state_gone RENAME TO table_state');
    check(table);
    expect(parseTableState(readTableState(table.db)!).seq).toBe(6);
    expect(table.room.unsaved).toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(logs.mock.calls[0]![0]).toMatch(/saved again.*4 failed writes/);
  });

  test('a change that failed to save and was then undone leaves nothing unsaved', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    sitOut(1)(table);
    expect(table.room.unsaved).toMatchObject({ failedWrites: 1 });
    table.db.exec('ALTER TABLE table_state_gone RENAME TO table_state');
    // Back to the mode the database already holds: there is nothing to write, and nothing unsaved.
    sitIn(1)(table);
    expect(table.room.unsaved).toBeNull();
    expect(logs).toHaveBeenCalledTimes(1);
    expect(views(restartTable(table))).toEqual(views(table));
  });

  test('a restored table whose first write fails still knows which revision the database holds', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    for (const step of [deal, call]) step(table);
    const db = copyDb(table.db);
    db.exec("CREATE TRIGGER no_writes BEFORE UPDATE ON table_state BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const room = openTable({ db, settings: table.settings, turnTimer: table.time.timer, nightClock: table.time.clock });
    const who = { send: () => {}, close: () => {} };
    room.receive(who, { kind: 'hello', playerId: playerId(1), avatar: '🦊' });
    room.receive(who, { kind: 'act', action: { kind: 'check' }, expectedSeq: 2, requestId: 1 });
    expect(room.unsaved).toMatchObject({ savedSeq: 2 });
    expect(errors.mock.calls[0]![0]).toMatch(/would bring back revision 2/);
  });

  test('closing a room that is still unsaved puts the loss on record: the revision on disk and the one in memory', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(2);
    deal(table);
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    for (const step of [call, check]) step(table);
    errors.mockClear();
    table.room.close();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![0]).toMatch(/stopped unsaved.*revision 1.*revision 3/);
    // Said once, and not at all when the last save worked.
    table.room.close();
    expect(errors).toHaveBeenCalledTimes(1);
    const saved = startTable(2);
    deal(saved);
    saved.room.close();
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('a table that was never saved reports revision null as what a restart would bring back', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(0, { settings: { maxSeats: 2 } });
    table.db.exec('ALTER TABLE table_state RENAME TO table_state_gone');
    join(0)(table);
    expect(table.room.unsaved).toMatchObject({ failedWrites: 1, savedSeq: null });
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

describe('an action that was applied is always saved, published and acknowledged', () => {
  // Seats 2 and 3 are all in for 20; seats 0 and 1 have a side pot between them. Once seat 1 folds,
  // seat 0 is the last player with chips and has nothing to decide: the rules library runs the hand
  // out without asking them (since 2.1.2, #47). Under 2.1.0 it waited on seat 0 and refused their fold;
  // a table saved there is covered in room.engineSaves.test.ts.
  const start = () => {
    const table = startTable(4, { stacks: [1000, 1000, 20, 20] });
    for (const step of [deal, raise(20), raise(40), call, call]) step(table);
    expect(view(table)).toMatchObject({ street: 'flop', turn: { seat: 1 } });
    return table;
  };

  test('an auto-fold seat left as the last player with chips is not folded: the hand runs out and the player who acted is answered', () => {
    const table = start();
    admin(0, 'auto-fold')(table);
    const { seq } = view(table);
    fold(table);
    const reply = table.clients[1]!.messages.at(-1)!;
    expect(reply.kind).toBe('snapshot');
    const now = view(table);
    expect(now.seq).toBe(seq + 1);
    expect(now.seats[1]!.player!.status).toBe('folded');
    // Seat 0 was never asked: nobody is left waiting on a seat that will never act, and its side pot is not forfeited.
    expect(now).toMatchObject({ handStatus: 'complete', turn: null });
    expect(now.seats[0]!.player!.status).not.toBe('folded');
    expect(now.winners.some((winner) => winner.seat === 0)).toBe(true);
    expect(parseTableState(readTableState(table.db)!).seq).toBe(now.seq);
    expect(views(restartTable(table))).toEqual(views(table));
  });

  test('the last player with chips beside all-in players is not put on the clock: the fold before them ends the hand', () => {
    const table = start();
    const { seq } = view(table);
    fold(table);
    const now = view(table);
    expect(now).toMatchObject({ seq: seq + 1, handStatus: 'complete', turn: null });
    expect(now.board).toHaveLength(5);
    expect(now.seats[0]!.player).toMatchObject({ seatMode: 'playing', status: 'active' });
    // Seat 0 takes the side pot back; one of the all-in players, or seat 0, takes the main pot.
    expect(now.winners.find((winner) => winner.seat === 0)!.amount).toBeGreaterThanOrEqual(40);
    expect(table.time.live()).toHaveLength(0);
    expect(table.room.turnClockState.running).toBeNull();
    // No clock means no missed turn later: time passing changes nothing.
    wait(turnTimeMs + timeBankMs)(table);
    expect(view(table)).toEqual(now);
    expect(view(table).seats[0]!.player).toMatchObject({ seatMode: 'playing' });
    expect(views(restartTable(table))).toEqual(views(table));
  });

  test('if the follow-up for an auto-fold seat fails outright, the action that caused it is still saved and answered', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(3);
    for (const step of [admin(1, 'auto-fold'), deal]) step(table);
    const engine = (table.room as unknown as { engine: { act: (seat: number, action: { kind: string }) => void } }).engine;
    const act = engine.act.bind(engine);
    vi.spyOn(engine, 'act').mockImplementation((seat, action) => {
      if (seat === 1) throw new Error('engine fault');
      act(seat, action);
    });
    call(table);
    expect(table.clients[0]!.messages.at(-1)!.kind).toBe('snapshot');
    expect(view(table)).toMatchObject({ seq: 2, turn: { seat: 1 } });
    expect(parseTableState(readTableState(table.db)!).seq).toBe(2);
    expect(errors).toHaveBeenCalledWith('Could not act for a seat the room plays for:', expect.any(Error));
  });
});

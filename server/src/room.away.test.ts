import { describe, expect, test, vi } from 'vitest';
import type { PlayerAction, TableSnapshot } from '@deadpan/shared';
import {
  admin, chips, deal, playerId, restartTable, sitIn, sitOut, startTable, turn, view, views, wait,
  type Step, type Table,
} from './persistence.test-support';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { parseTableState, readTableState, saveTableState } from './tableState';

const { turnTimeMs: TURN, timeBankMs: BANK } = DEFAULT_TABLE_SETTINGS;
/** Long enough for a full turn time and a full time bank to run out. */
const expire = wait(TURN + BANK);

const fold = turn({ kind: 'fold' });
const check = turn({ kind: 'check' });
const call = turn({ kind: 'call' });
const raise = (to: number) => turn({ kind: 'raise', to });

const actor = (table: Table) => view(table).turn!.seat;
const player = (table: Table, index: number) => view(table).seats[index]!.player!;
const run = (table: Table, ...steps: Step[]) => { for (const step of steps) step(table); };

/** A table of `count` on the flop with nobody folded: everyone called and the big blind checked. */
function onTheFlop(count: number, options: Parameters<typeof startTable>[1] = {}): Table {
  const table = startTable(count, options);
  deal(table);
  while (view(table).street === 'preflop') {
    const legal = views(table)[actor(table)]!.legalActions!;
    (legal.canCheck ? check : call)(table);
  }
  expect(view(table)).toMatchObject({ street: 'flop', handStatus: 'playing' });
  return table;
}

/**
 * What one step did: how many deadlines it scheduled, how many revisions it
 * advanced, and how many snapshots each player was pushed (answers to the
 * test's own `sync` questions are not counted).
 */
function during(table: Table, step: Step) {
  const before = view(table).seq;
  const scheduled = vi.spyOn(table.time.timer, 'schedule');
  let asking = false;
  const receive = table.room.receive.bind(table.room);
  const received = vi.spyOn(table.room, 'receive').mockImplementation((connection, message) => {
    asking = message.kind === 'sync';
    try { receive(connection, message); } finally { asking = false; }
  });
  const sent = table.clients.map(() => 0);
  const sends = table.clients.map((who, index) => {
    const send = who!.connection.send.bind(who!.connection);
    return vi.spyOn(who!.connection, 'send').mockImplementation((message) => {
      if (!asking) sent[index]!++;
      send(message);
    });
  });
  step(table);
  const result = { scheduled: scheduled.mock.calls.length, sent };
  for (const spy of [scheduled, received, ...sends]) spy.mockRestore();
  return { ...result, seqs: view(table).seq - before };
}

/** No clock is running for, or shown on, a seat the room acts for. */
function expectNoClockFor(table: Table, index: number): void {
  const now = view(table);
  expect(now.turn?.seat).not.toBe(index);
  expect(table.room.turnClockState.running?.playerId).not.toBe(playerId(index));
  expect(table.time.live()).toHaveLength(now.turn ? 1 : 0);
}

const saved = (table: Table) => parseTableState(readTableState(table.db)!);
/** The database holds the table exactly as the room has it. */
const expectSaved = (table: Table) => expect(readTableState(table.db)).toBe(JSON.stringify(table.room.tableState));

describe('a player who timed out and is still in the hand', () => {
  /** Three on the flop; the first to act lets the clock run out and is checked. */
  function timedOutOnTheFlop() {
    const table = onTheFlop(3);
    const away = actor(table);
    expire(table);
    expect(player(table, away)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    expect(view(table)).toMatchObject({ street: 'flop' });
    return { table, away };
  }

  test('is checked on the turn and the river with no wait, and no deadline is scheduled for those turns', () => {
    const { table, away } = timedOutOnTheFlop();
    check(table);
    // The last check of the flop reaches the away seat first on the turn: it is checked in the same step.
    const toTurn = during(table, check);
    expect(view(table).street).toBe('turn');
    expectNoClockFor(table, away);
    // One deadline, for the player who really is to act; one revision; one snapshot each.
    expect(toTurn).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });

    check(table);
    const toRiver = during(table, check);
    expect(view(table).street).toBe('river');
    expectNoClockFor(table, away);
    expect(toRiver).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });

    run(table, check, check);
    expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
    expect(player(table, away)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    expect(table.time.live()).toHaveLength(0);
  });

  test('is folded at once when the action reaches them facing a bet', () => {
    const { table, away } = timedOutOnTheFlop();
    const stack = player(table, away).stack;
    raise(20)(table);
    const closing = during(table, call);
    expect(player(table, away)).toMatchObject({ status: 'folded', stack });
    expect(view(table).street).toBe('turn');
    expectNoClockFor(table, away);
    expect(closing).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });
  });

  test('checked on the flop, then a bet on the turn folds them at once: a bet is a new decision and is never called for them', () => {
    const { table, away } = timedOutOnTheFlop();
    const stack = player(table, away).stack;
    run(table, check, check);
    // Checked for free on the turn, still in the hand.
    expect(view(table).street).toBe('turn');
    expect(player(table, away)).toMatchObject({ status: 'active', stack });
    raise(20)(table);
    const closing = during(table, call);
    expect(closing).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });
    expect(player(table, away)).toMatchObject({ status: 'folded', stack, bet: 0 });
    expect(view(table).street).toBe('river');
    expectNoClockFor(table, away);
  });

  test('never has chips put in for them', () => {
    const { table, away } = timedOutOnTheFlop();
    const stack = player(table, away).stack;
    run(table, check, check, raise(20), call);
    expect(player(table, away)).toMatchObject({ status: 'folded', stack, bet: 0 });
  });

  test('gets a normal turn clock from their next turn after tapping "I\'m back"', () => {
    const { table, away } = timedOutOnTheFlop();
    run(table, check, check, check);
    // The player just before them is to act on the turn when they come back.
    expect(view(table)).toMatchObject({ street: 'turn' });
    const back = during(table, sitIn(away));
    expect(back).toEqual({ scheduled: 0, seqs: 0, sent: [1, 1, 1] });
    expect(player(table, away)).toMatchObject({ seatMode: 'playing', seatModeReason: null });
    check(table);
    expect(view(table)).toMatchObject({ street: 'river', turn: { seat: away } });
    // The time bank went on the turn they missed; the turn time is whole again.
    expect(view(table).turn!.clock).toMatchObject({ turnRemainingMs: TURN, timeBankRemainingMs: 0 });
    expect(views(table)[away]!.legalActions).not.toBeNull();
    expect(table.room.turnClockState.running).toEqual({ playerId: playerId(away), seat: away });
  });

  test('is not charged time for the turns taken for them', () => {
    const table = onTheFlop(3);
    const away = actor(table);
    admin(away, 'away')(table);
    wait(5_000)(table);
    run(table, check, check, check, check, check, check);
    expect(view(table).handStatus).toBe('complete');
    expect(table.room.turnClockState.timeBanks).toEqual({});
    expect(saved(table).timeBanks).toEqual({});
  });

  test('is still acted for at once after a restart', () => {
    const { table, away } = timedOutOnTheFlop();
    const restarted = restartTable(table);
    expect(views(restarted)).toEqual(views(table));
    for (const step of [check, check, check, raise(20), call]) {
      step(table);
      step(restarted);
      expect(views(restarted)).toEqual(views(table));
      expectNoClockFor(restarted, away);
      expectSaved(restarted);
    }
    expect(player(restarted, away).status).toBe('folded');
  });

  test('a table saved with an away player on the clock acts for them as soon as it is restored', () => {
    // What a server from before this rule could have saved: the seat is away by timeout and it is their turn.
    const table = onTheFlop(3);
    const away = actor(table);
    saveTableState(table.db, { ...table.room.tableState, seatModes: { [playerId(away)]: { mode: 'away', reason: 'timeout' } } });
    const restarted = restartTable(table);
    expect(view(restarted)).toMatchObject({ street: 'flop', seq: view(table).seq + 1 });
    expectNoClockFor(restarted, away);
    expect(player(restarted, away)).toMatchObject({ status: 'active', seatMode: 'away' });
    expectSaved(restarted);
  });
});

describe('several seats the room acts for', () => {
  test('two away players in a row are both acted for in one step', () => {
    const table = onTheFlop(4);
    const first = actor(table);
    check(table);
    const [second, third] = [actor(table), (actor(table) + 1) % 4];
    check(table);
    check(table);
    expect(actor(table)).not.toBe(first);
    // Back round to `first` on the turn; the two after them go away while `first` thinks.
    check(table);
    expect(view(table)).toMatchObject({ street: 'turn', turn: { seat: first } });
    run(table, admin(second, 'away'), admin(third, 'away'));
    const step = during(table, check);
    expect(step).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1, 1] });
    expect(actor(table)).not.toBe(second);
    expect(actor(table)).not.toBe(third);
    expectNoClockFor(table, second);
    expectNoClockFor(table, third);
    expect(player(table, second).status).toBe('active');
    expect(player(table, third).status).toBe('active');
  });

  test('an away seat next to an auto-fold seat: one is checked and the other folded in the same step', () => {
    const table = onTheFlop(4);
    const first = actor(table);
    const [second, third] = [(first + 1) % 4, (first + 2) % 4];
    run(table, admin(second, 'away'));
    // Set while it is not their turn, so neither acts yet.
    run(table, admin(third, 'auto-fold'));
    expect(actor(table)).toBe(first);
    const step = during(table, check);
    expect(step).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1, 1] });
    expect(player(table, second).status).toBe('active');
    expect(player(table, third).status).toBe('folded');
    expect(actor(table)).toBe((first + 3) % 4);
  });

  test('heads-up, the other player is never kept waiting and a bet wins the pot at once', () => {
    const table = onTheFlop(2);
    const away = actor(table);
    const other = 1 - away;
    expire(table);
    expect(view(table)).toMatchObject({ street: 'flop', turn: { seat: other } });
    check(table);
    expect(view(table)).toMatchObject({ street: 'turn', turn: { seat: other } });
    expectNoClockFor(table, away);
    const total = chips(view(table));
    const bet = during(table, raise(10));
    expect(bet).toEqual({ scheduled: 0, seqs: 1, sent: [1, 1] });
    expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null, winners: [{ seat: other }] });
    expect(player(table, away).status).toBe('folded');
    expect(chips(view(table))).toBe(total);
    expect(table.time.live()).toHaveLength(0);
  });

  test('heads-up and checked down, the hand reaches showdown with one action per street from the player still there', () => {
    const table = onTheFlop(2);
    const away = actor(table);
    expire(table);
    run(table, check, check, check);
    expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
    expect(player(table, away).status).toBe('active');
  });

  test('when everyone left in the hand is away, it runs to showdown in one step', () => {
    const table = onTheFlop(3);
    const total = chips(view(table));
    const first = actor(table);
    run(table, admin((first + 1) % 3, 'away'), admin((first + 2) % 3, 'away'));
    expect(view(table)).toMatchObject({ street: 'flop', turn: { seat: first } });
    const last = during(table, admin(first, 'away'));
    expect(last).toEqual({ scheduled: 0, seqs: 1, sent: [1, 1, 1] });
    const now = view(table);
    expect(now).toMatchObject({ handStatus: 'complete', turn: null });
    expect(now.board).toHaveLength(5);
    expect(now.winners.length).toBeGreaterThan(0);
    expect(chips(now)).toBe(total);
    expect(table.time.live()).toHaveLength(0);
    expectSaved(table);
  });

  test('when every player times out in turn, the last timeout ends the hand', () => {
    const table = onTheFlop(3);
    run(table, expire, expire);
    expect(view(table)).toMatchObject({ street: 'flop', handStatus: 'playing' });
    const last = during(table, expire);
    expect(last.seqs).toBe(1);
    expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
    expect(view(table).seats.map((seat) => seat.player!.seatModeReason)).toEqual(['timeout', 'timeout', 'timeout']);
    expect(table.time.live()).toHaveLength(0);
  });

  test('players who are all in are left alone, and so is an away player who is the last with chips beside them', () => {
    // Seats 2 and 3 are all in for 20; seats 0 and 1 have a side pot between them.
    const table = startTable(4, { stacks: [1000, 1000, 20, 20] });
    run(table, deal, raise(20), raise(40), call, call);
    expect(view(table)).toMatchObject({ street: 'flop', turn: { seat: 1 } });
    const total = chips(view(table));
    admin(0, 'away')(table);
    // Once seat 1 folds, seat 0 is the last player with chips: the rules library runs the hand out without asking them.
    const step = during(table, fold);
    expect(step).toEqual({ scheduled: 0, seqs: 1, sent: [1, 1, 1, 1] });
    const now = view(table);
    expect(now).toMatchObject({ handStatus: 'complete', turn: null });
    expect(now.seats[0]!.player!.status).not.toBe('folded');
    expect(now.winners.some((winner) => winner.seat === 0)).toBe(true);
    expect(chips(now)).toBe(total);
    expect(views(restartTable(table))).toEqual(views(table));
  });

  test('an away player facing an all-in is folded, not called', () => {
    const table = onTheFlop(3, { stacks: [1000, 1000, 1000] });
    const away = actor(table);
    expire(table);
    const stack = player(table, away).stack;
    const all = views(table)[actor(table)]!.legalActions!.maxRaiseTo!;
    run(table, raise(all), fold);
    expect(player(table, away)).toMatchObject({ status: 'folded', stack });
    expect(view(table).handStatus).toBe('complete');
  });
});

describe('who is acted for at once', () => {
  test('a player who taps "Sit out" during a hand still plays it, on a normal clock', () => {
    const table = onTheFlop(3);
    const out = actor(table);
    wait(4_000)(table);
    // On their own turn: nothing is done for them and the clock they had keeps running.
    const tap = during(table, sitOut(out));
    expect(tap).toEqual({ scheduled: 0, seqs: 0, sent: [1, 1, 1] });
    expect(view(table)).toMatchObject({ turn: { seat: out, clock: { turnRemainingMs: TURN - 4_000 } } });
    expect(player(table, out)).toMatchObject({ seatMode: 'away', seatModeReason: 'self' });
    run(table, check, check, check);
    expect(view(table)).toMatchObject({ street: 'turn', turn: { seat: out, clock: { turnRemainingMs: TURN, timeBankRemainingMs: BANK } } });
    expect(views(table)[out]!.legalActions).not.toBeNull();
    raise(20)(table);
    expect(player(table, out).bet).toBe(20);
  });

  test('a player who tapped "Sit out" and then faces a raise gets a full clock to decide, and can call it themselves', () => {
    const table = onTheFlop(3);
    const out = (actor(table) + 1) % 3;
    sitOut(out)(table);
    const bet = during(table, raise(20));
    // Nothing is done for them: the turn is theirs, with the whole turn time and time bank.
    expect(bet).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });
    expect(view(table).turn).toEqual({
      seat: out, clock: { turnTimeMs: TURN, timeBankFullMs: BANK, turnRemainingMs: TURN, timeBankRemainingMs: BANK },
    });
    expect(views(table)[out]!.legalActions).toMatchObject({ canCheck: false, callAmount: 20 });
    expect(table.room.turnClockState.running).toEqual({ playerId: playerId(out), seat: out });
    wait(TURN + BANK - 1)(table);
    expect(view(table).turn!.seat).toBe(out);
    call(table);
    expect(player(table, out)).toMatchObject({ status: 'active', bet: 20, seatMode: 'away', seatModeReason: 'self' });
  });

  test('a player who tapped "Sit out", faces a raise and lets the clock run out is folded and is away by timeout', () => {
    const table = onTheFlop(3);
    const out = (actor(table) + 1) % 3;
    sitOut(out)(table);
    raise(20)(table);
    const stack = player(table, out).stack;
    wait(TURN + BANK - 1)(table);
    expect(player(table, out)).toMatchObject({ status: 'active', seatModeReason: 'self' });
    wait(1)(table);
    expect(player(table, out)).toMatchObject({ status: 'folded', stack, bet: 0, seatMode: 'away', seatModeReason: 'timeout' });
  });

  test('a player who sat out and then misses a turn is away by timeout from that expiry, and is not waited for again', () => {
    const table = onTheFlop(3);
    const out = actor(table);
    sitOut(out)(table);
    const missed = during(table, expire);
    expect(missed.seqs).toBe(1);
    // The same expiry that checked them changed the reason; it does not take a second missed turn.
    expect(player(table, out)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    expect(saved(table).seatModes).toEqual({ [playerId(out)]: { mode: 'away', reason: 'timeout' } });
    check(table);
    const toTurn = during(table, check);
    expect(view(table).street).toBe('turn');
    expect(toTurn).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });
    expectNoClockFor(table, out);
  });

  test('a player an admin sets away on their own turn is acted for right then', () => {
    const table = onTheFlop(3);
    const away = actor(table);
    const set = during(table, admin(away, 'away'));
    expect(set).toEqual({ scheduled: 1, seqs: 1, sent: [1, 1, 1] });
    expect(player(table, away)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'admin' });
    expectNoClockFor(table, away);
    run(table, raise(20), call);
    expect(player(table, away).status).toBe('folded');
  });

  test('a player an admin sets away while it is someone else\'s turn changes nothing until the action reaches them', () => {
    const table = onTheFlop(3);
    const first = actor(table);
    const away = (first + 1) % 3;
    const set = during(table, admin(away, 'away'));
    expect(set).toEqual({ scheduled: 0, seqs: 0, sent: [1, 1, 1] });
    expect(actor(table)).toBe(first);
    check(table);
    expect(actor(table)).toBe((first + 2) % 3);
  });

  test('"I\'m back" just before the action reaches them means the room does not act for them', () => {
    const table = onTheFlop(3);
    const first = actor(table);
    const next = (first + 1) % 3;
    wait(TURN - 1)(table);
    check(table);
    // `next` is on the clock and lets it run out.
    expire(table);
    expect(player(table, next)).toMatchObject({ seatModeReason: 'timeout' });
    check(table);
    expect(view(table)).toMatchObject({ street: 'turn', turn: { seat: first } });
    // The tap arrives before the action of the player ahead of them.
    sitIn(next)(table);
    check(table);
    const now: TableSnapshot = view(table);
    expect(now.turn).toMatchObject({ seat: next, clock: { turnRemainingMs: TURN } });
    const mine: PlayerAction = { kind: 'raise', to: 20 };
    turn(mine)(table);
    expect(player(table, next).bet).toBe(20);
  });
});

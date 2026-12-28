import { describe, expect, test, vi } from 'vitest';
import type { PlayerAction, ServerMessage, TurnClock } from '@deadpan/shared';
import { openDb } from './db';
import { riggedRandom, seededRandom, THREE_HANDS, ACES_BOARD } from './engine/test-fixtures';
import { TableRoom, type Connection } from './room';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { MAX_TIMER_DELAY_MS } from './turnClock';
import { fakeTurnTimer } from './turnClock.test-support';

const TURN = DEFAULT_TABLE_SETTINGS.turnTimeMs;
const BANK = DEFAULT_TABLE_SETTINGS.timeBankMs;
const FULL: TurnClock = { turnTimeMs: TURN, timeBankFullMs: BANK, turnRemainingMs: TURN, timeBankRemainingMs: BANK };

function client() {
  const messages: ServerMessage[] = [];
  const connection: Connection = { send: (message) => messages.push(JSON.parse(JSON.stringify(message))), close: vi.fn() };
  const snapshot = () => messages.filter((message) => message.kind === 'snapshot').at(-1)!.snapshot;
  return { connection, messages, snapshot };
}

const NAMES = ['Alex', 'Sam', 'Casey', 'Drew'] as const;

/** `count` players at a table with that many seats, on fake time. */
function table(count = 3, options: ConstructorParameters<typeof TableRoom>[0] = {}) {
  const time = fakeTurnTimer();
  const room = new TableRoom({
    settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: count }, randomProvider: seededRandom(), turnTimer: time.timer, ...options,
  });
  let requestId = 0;
  const players = NAMES.slice(0, count).map((name) => {
    const who = client();
    room.receive(who.connection, { kind: 'hello', name, avatar: '🦊' });
    return who;
  });
  const ids = players.map((who, seat) => who.snapshot().seats[seat]!.player!.id);
  const view = (seat = 0) => players[seat]!.snapshot();
  const deal = () => room.receive(players[0]!.connection, { kind: 'deal', expectedSeq: view().seq, requestId: ++requestId });
  const act = (seat: number, action: PlayerAction) =>
    room.receive(players[seat]!.connection, { kind: 'act', action, expectedSeq: view(seat).seq, requestId: ++requestId });
  const request = (seat: number, kind: 'sit-out' | 'sit-in') =>
    room.receive(players[seat]!.connection, { kind, requestId: ++requestId });
  /** Rebuilds every snapshot at the same revision: a player who is not to act sits out and comes straight back. */
  const republish = () => {
    const idle = (view().turn!.seat + 1) % count;
    request(idle, 'sit-out');
    request(idle, 'sit-in');
  };
  const clock = (seat = 0) => view(seat).turn?.clock ?? null;
  const actor = () => view().turn!.seat;
  const player = (seat: number) => view().seats[seat]!.player!;
  return { room, time, players, ids, view, deal, act, request, republish, clock, actor, player };
}

describe('TableRoom turn clock', () => {
  test('nothing is timed before a hand is dealt', () => {
    const t = table();
    expect(t.view().turn).toBeNull();
    expect(t.time.live()).toHaveLength(0);
    expect(t.room.turnClockState).toEqual({ timeBanks: {}, running: null });
  });

  test('a deal starts one clock, for the player to act, with a full turn and a full time bank', () => {
    const t = table();
    t.deal();
    expect(t.clock()).toEqual(FULL);
    expect(t.time.live()).toHaveLength(1);
    expect(t.room.turnClockState).toEqual({ timeBanks: {}, running: { playerId: t.ids[t.actor()], seat: t.actor() } });
  });

  test('every viewer is sent the same clock, and a later snapshot of the same turn has less time left', () => {
    const t = table();
    t.deal();
    t.time.advance(12_000);
    t.republish();
    for (const seat of [0, 1, 2]) {
      expect(t.clock(seat)).toEqual({ ...FULL, turnRemainingMs: TURN - 12_000 });
    }
    expect(t.time.live()).toHaveLength(1);
  });

  test('a player who reconnects mid-turn is sent the time actually left, not a full clock', () => {
    const t = table();
    t.deal();
    const seat = t.actor();
    t.room.disconnect(t.players[seat]!.connection);
    t.time.advance(TURN + 5_000);
    const back = client();
    t.room.receive(back.connection, { kind: 'hello', playerId: t.ids[seat]!, avatar: '🦊' });
    expect(back.snapshot().turn).toEqual({ seat, clock: { ...FULL, turnRemainingMs: 0, timeBankRemainingMs: BANK - 5_000 } });
    expect(back.snapshot().legalActions).not.toBeNull();
  });

  test('an action stops the clock and starts a fresh one for the next player', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(10_000);
    t.act(first, { kind: 'call' });
    expect(t.actor()).not.toBe(first);
    expect(t.clock()).toEqual(FULL);
    expect(t.time.live()).toHaveLength(1);
    expect(t.room.turnClockState.timeBanks).toEqual({});
  });

  test('a stale timer from an earlier turn never fires, even if the scheduler ignores the cancel', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.act(first, { kind: 'call' });
    const before = t.view();
    t.time.fireEverything();
    expect(t.view()).toEqual(before);
    expect(t.player(first).seatMode).toBe('playing');
    expect(t.time.live()).toHaveLength(1);
  });

  test('an action one millisecond before the deadline wins', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(TURN + BANK - 1);
    t.act(first, { kind: 'call' });
    expect(t.player(first)).toMatchObject({ status: 'active', seatMode: 'playing' });
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: 1 });
    t.time.advance(1);
    expect(t.player(first)).toMatchObject({ status: 'active', seatMode: 'playing' });
  });

  test('an action that arrives after the deadline but before a late timer still wins', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.skip(TURN + BANK + 250);
    t.act(first, { kind: 'call' });
    expect(t.player(first)).toMatchObject({ status: 'active', seatMode: 'playing' });
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: 0 });
  });

  test('when the turn time runs out the time bank drains, and acting keeps what is left of it', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(TURN + 20_000);
    t.republish();
    expect(t.clock()).toEqual({ ...FULL, turnRemainingMs: 0, timeBankRemainingMs: BANK - 20_000 });
    expect(t.view().seq).toBe(1);
    t.act(first, { kind: 'call' });
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: BANK - 20_000 });
    expect(t.clock()).toEqual(FULL);
  });

  test('when both run out the player is folded and sat out, once, and the hand goes on for the others', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    const seq = t.view().seq;
    t.time.advance(TURN + BANK - 1);
    expect(t.view().seq).toBe(seq);
    t.time.advance(1);
    expect(t.view().seq).toBe(seq + 1);
    expect(t.player(first)).toMatchObject({ status: 'folded', seatMode: 'away', seatModeReason: 'timeout' });
    expect(t.view().handStatus).toBe('playing');
    expect(t.actor()).not.toBe(first);
    expect(t.clock()).toEqual(FULL);
    expect(t.time.live()).toHaveLength(1);
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: 0 });
    // Nothing else happens until the next player's own deadline.
    t.time.advance(TURN + BANK - 1);
    expect(t.view().seq).toBe(seq + 1);
  });

  test('a timeout advances the revision, so a request made against the old view is stale', () => {
    const t = table();
    t.deal();
    const stale = t.view().seq;
    t.time.advance(TURN + BANK);
    const next = t.actor();
    t.room.receive(t.players[next]!.connection, { kind: 'act', action: { kind: 'fold' }, expectedSeq: stale, requestId: 99 });
    expect(t.players[next]!.messages.at(-1)).toMatchObject({ kind: 'error', code: 'stale-state', replyTo: 99 });
  });

  test('a timer that fires early waits out the rest of the turn instead of acting', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(40_000);
    t.time.fireEarly();
    expect(t.player(first)).toMatchObject({ status: 'active', seatMode: 'playing' });
    expect(t.time.live()).toHaveLength(1);
    t.time.advance(TURN + BANK - 40_000);
    expect(t.player(first)).toMatchObject({ status: 'folded', seatMode: 'away' });
  });

  test('a timed-out player who could check stays in the hand with an empty bank and is never timed again in it', () => {
    const t = table();
    t.deal();
    // Everyone calls; the big blind is left with a free check.
    while (!viewOf(t, t.actor()).legalActions!.canCheck) t.act(t.actor(), { kind: 'call' });
    const checker = t.actor();
    const seq = t.view().seq;
    t.time.advance(TURN + BANK);
    expect(t.view().seq).toBe(seq + 1);
    expect(t.player(checker)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    expect(t.view().street).toBe('flop');
    // The others check the hand down: the room checks for the absent player at once, so the clock is only ever theirs.
    while (t.view().handStatus === 'playing') {
      expect(t.actor()).not.toBe(checker);
      expect(t.clock()).toEqual(FULL);
      expect(t.time.live()).toHaveLength(1);
      t.act(t.actor(), { kind: 'check' });
    }
    expect(t.view().street).toBe('showdown');
    expect(t.player(checker)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[checker]!]: 0 });
    expect(t.time.live()).toHaveLength(0);
  });

  test('the same player acting twice in a row gets a fresh turn clock each time', () => {
    const t = table(2);
    t.deal();
    // Heads-up: the big blind checks the option before the flop, then acts first after it.
    t.act(t.actor(), { kind: 'call' });
    const bigBlind = t.actor();
    t.time.advance(TURN + 10_000);
    t.act(bigBlind, { kind: 'check' });
    expect(t.view().street).toBe('flop');
    expect(t.actor()).toBe(bigBlind);
    expect(t.clock()).toEqual({ ...FULL, timeBankRemainingMs: BANK - 10_000 });
    expect(t.time.live()).toHaveLength(1);
    t.time.advance(TURN + 5_000);
    t.act(bigBlind, { kind: 'check' });
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[bigBlind]!]: BANK - 15_000 });
  });

  test('a hand that ends by folds leaves no clock and no timer', () => {
    const t = table();
    t.deal();
    t.act(t.actor(), { kind: 'fold' });
    t.act(t.actor(), { kind: 'fold' });
    expect(t.view().handStatus).toBe('complete');
    expect(t.view().turn).toBeNull();
    expect(t.time.live()).toHaveLength(0);
    expect(t.room.turnClockState.running).toBeNull();
    const seq = t.view().seq;
    t.time.advance(10 * (TURN + BANK));
    expect(t.view().seq).toBe(seq);
  });

  test('an all-in run-out and its showdown have no clock', () => {
    const t = table(3, { randomProvider: riggedRandom(THREE_HANDS, ACES_BOARD) });
    t.deal();
    while (t.view().handStatus === 'playing') {
      const seat = t.actor();
      const legal = viewOf(t, seat).legalActions!;
      t.act(seat, legal.maxRaiseTo !== null ? { kind: 'raise', to: legal.maxRaiseTo } : { kind: 'call' });
    }
    expect(t.view().street).toBe('showdown');
    expect(t.view().turn).toBeNull();
    expect(t.time.live()).toHaveLength(0);
    expect(t.room.turnClockState.running).toBeNull();
  });

  test('a rejected action leaves the running clock alone', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(7_000);
    const other = (first + 1) % 3;
    t.act(other, { kind: 'fold' });
    expect(t.players[other]!.messages.at(-1)).toMatchObject({ kind: 'error', code: 'not-your-turn' });
    t.republish();
    expect(t.clock()).toEqual({ ...FULL, turnRemainingMs: TURN - 7_000 });
    expect(t.time.live()).toHaveLength(1);
  });

  test('sitting out or coming back does not restart the clock of the player to act', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(9_000);
    t.request(first, 'sit-out');
    expect(t.clock()).toEqual({ ...FULL, turnRemainingMs: TURN - 9_000 });
    t.request(first, 'sit-in');
    expect(t.clock()).toEqual({ ...FULL, turnRemainingMs: TURN - 9_000 });
    expect(t.time.live()).toHaveLength(1);
  });

  test('a disconnected player\'s clock keeps running and times them out like anyone else', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    const watcher = (first + 1) % 3;
    t.room.disconnect(t.players[first]!.connection);
    t.time.advance(TURN + BANK);
    const seat = t.view(watcher).seats[first]!.player!;
    expect(seat).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout' });
    expect(t.view(watcher).turn!.seat).not.toBe(first);
    expect(t.view(watcher).handStatus).toBe('playing');
  });

  test('the clock skips an auto-fold seat and runs for the next player who has a decision', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    const second = (first + 1) % 3;
    t.room.setSeatMode(t.ids[second]!, 'auto-fold');
    t.time.advance(4_000);
    t.act(first, { kind: 'call' });
    expect(t.player(second).status).toBe('folded');
    expect(t.room.turnClockState.running).toEqual({ playerId: t.ids[t.actor()], seat: t.actor() });
    expect(t.actor()).not.toBe(second);
    expect(t.clock()).toEqual(FULL);
    expect(t.time.live()).toHaveLength(1);
  });

  test('setting the acting seat to auto-fold folds it and moves the clock on', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(4_000);
    t.room.setSeatMode(t.ids[first]!, 'auto-fold');
    expect(t.actor()).not.toBe(first);
    expect(t.clock()).toEqual(FULL);
    expect(t.time.live()).toHaveLength(1);
  });

  test('the time bank does not refill for the next hand, and the next deal starts a clock again', () => {
    const t = table();
    t.deal();
    const slow = t.actor();
    t.time.advance(TURN + 25_000);
    t.act(slow, { kind: 'fold' });
    t.act(t.actor(), { kind: 'fold' });
    expect(t.view().handStatus).toBe('complete');
    t.deal();
    while (t.actor() !== slow) t.act(t.actor(), { kind: 'call' });
    expect(t.clock()).toEqual({ ...FULL, timeBankRemainingMs: BANK - 25_000 });
    expect(t.time.live()).toHaveLength(1);
  });

  test('a player timed out of one hand comes back with an empty time bank', () => {
    const t = table();
    t.deal();
    const slow = t.actor();
    t.time.advance(TURN + BANK);
    while (t.view().handStatus === 'playing') t.act(t.actor(), { kind: 'fold' });
    t.request(slow, 'sit-in');
    t.deal();
    while (t.actor() !== slow) t.act(t.actor(), { kind: 'call' });
    expect(t.clock()).toEqual({ ...FULL, timeBankRemainingMs: 0 });
  });
});

describe('TableRoom turn clock: saving, restoring and shutting down', () => {
  test('the saved state is plain JSON, charged up to now, and a copy', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(TURN + 15_000);
    const saved = t.room.turnClockState;
    expect(saved).toEqual({
      timeBanks: { [t.ids[first]!]: BANK - 15_000 },
      running: { playerId: t.ids[first], seat: first },
    });
    expect(JSON.parse(JSON.stringify(saved))).toEqual(saved);
    saved.timeBanks[t.ids[first]!] = 1;
    saved.running!.seat = 7;
    expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: BANK - 15_000 });
    expect(t.room.turnClockState.running!.seat).toBe(first);
  });

  test('a room restored from saved time banks uses them, and does not keep the object it was given', () => {
    // Player ids come from the database, so the restored room shares it.
    const db = openDb(':memory:');
    const first = table(3, { db });
    first.deal();
    const slow = first.actor();
    const saved = { timeBanks: { [first.ids[slow]!]: 20_000 }, running: null };
    const time = fakeTurnTimer();
    const room = new TableRoom({
      db, settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: 3 }, randomProvider: seededRandom(), turnTimer: time.timer, turnClock: saved,
    });
    saved.timeBanks[first.ids[slow]!] = 1;
    expect(room.turnClockState).toEqual({ timeBanks: { [first.ids[slow]!]: 20_000 }, running: null });
    expect(time.live()).toHaveLength(0);
  });

  test('re-arming gives the player to act a fresh turn clock without charging their time bank', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    t.time.advance(TURN + 15_000);
    t.room.rearmTurnClock();
    expect(t.clock()).toEqual(FULL);
    expect(t.room.turnClockState).toEqual({ timeBanks: {}, running: { playerId: t.ids[first], seat: first } });
    expect(t.time.live()).toHaveLength(1);
    t.time.advance(TURN + BANK - 1);
    expect(t.player(first).seatMode).toBe('playing');
    t.time.advance(1);
    expect(t.player(first).seatMode).toBe('away');
  });

  test('re-arming between hands starts nothing', () => {
    const t = table();
    t.room.rearmTurnClock();
    expect(t.time.live()).toHaveLength(0);
    expect(t.room.turnClockState.running).toBeNull();
  });

  test('closing the room cancels the timer, and nothing fires or re-arms afterwards', () => {
    const t = table();
    t.deal();
    const first = t.actor();
    const seq = t.view().seq;
    t.room.close();
    expect(t.time.live()).toHaveLength(0);
    t.time.fireEverything();
    t.time.advance(10 * (TURN + BANK));
    expect(t.view().seq).toBe(seq);
    t.room.rearmTurnClock();
    t.act(first, { kind: 'call' });
    expect(t.time.live()).toHaveLength(0);
    t.room.close();
  });

  test('a turn longer than a timer can hold is waited out in pieces, never in a burst of re-arms', () => {
    const asked: number[] = [];
    const time = fakeTurnTimer();
    const t = table(3, {
      turnTimer: { now: time.timer.now, schedule: (fire, delayMs) => { asked.push(delayMs); return time.timer.schedule(fire, delayMs); } },
    });
    // Settings this large are refused by validation; reach past it as a corrupted saved table would.
    (t.room as unknown as { settings: object }).settings = { ...DEFAULT_TABLE_SETTINGS, maxSeats: 3, turnTimeMs: 3_000_000_000, timeBankMs: 0 };
    t.deal();
    const first = t.actor();
    expect(asked).toEqual([MAX_TIMER_DELAY_MS]);
    time.advance(MAX_TIMER_DELAY_MS);
    expect(asked).toEqual([MAX_TIMER_DELAY_MS, 3_000_000_000 - MAX_TIMER_DELAY_MS]);
    expect(t.player(first).seatMode).toBe('playing');
    expect(time.live()).toHaveLength(1);
    time.advance(3_000_000_000 - MAX_TIMER_DELAY_MS);
    expect(t.player(first).seatMode).toBe('away');
    expect(asked).toHaveLength(3);
  });

  test('a failure while acting for a timed-out player is logged, not thrown into the scheduler', () => {
    const t = table();
    t.deal();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(t.room, 'missedTurn').mockImplementation(() => { throw new Error('engine refused'); });
    expect(() => t.time.advance(TURN + BANK)).not.toThrow();
    expect(errors).toHaveBeenCalled();
    expect(t.time.live()).toHaveLength(0);
    errors.mockRestore();
  });

  describe('sync: a page asking for the table as it is now', () => {
    test('only the asker is answered, at the same revision, with the time left now', () => {
      const t = table();
      t.deal();
      const seq = t.view().seq;
      t.time.advance(20_000);
      const sent = t.players.map((who) => who.messages.length);
      const asker = (t.actor() + 1) % 3;
      t.room.receive(t.players[asker]!.connection, { kind: 'sync', requestId: 77 });
      expect(t.players.map((who) => who.messages.length)).toEqual(sent.map((count, seat) => count + (seat === asker ? 1 : 0)));
      expect(t.players[asker]!.messages.at(-1)).toMatchObject({
        kind: 'snapshot', replyTo: 77, snapshot: { seq, mySeat: asker, turn: { seat: t.actor(), clock: { ...FULL, turnRemainingMs: TURN - 20_000 } } },
      });
      expect(t.time.live()).toHaveLength(1);
      expect(t.room.turnClockState.timeBanks).toEqual({});
    });

    test('asking does not give the player to act any more time', () => {
      const t = table();
      t.deal();
      const first = t.actor();
      t.time.advance(TURN + BANK - 1);
      t.room.receive(t.players[first]!.connection, { kind: 'sync', requestId: 1 });
      expect(t.players[first]!.messages.at(-1)).toMatchObject({ snapshot: { turn: { clock: { turnRemainingMs: 0, timeBankRemainingMs: 1 } } } });
      t.time.advance(1);
      expect(t.player(first)).toMatchObject({ status: 'folded', seatMode: 'away', seatModeReason: 'timeout' });
    });

    test('a connection that has not joined is refused', () => {
      const t = table();
      const stranger = client();
      t.room.receive(stranger.connection, { kind: 'sync', requestId: 5 });
      expect(stranger.messages).toEqual([expect.objectContaining({ kind: 'error', code: 'not-identified', replyTo: 5 })]);
    });
  });

  describe('with a player held out of the hand (#43)', () => {
    /** Plays the hand out by checking or calling, and returns every player the clock ran for. */
    function timedPlayers(t: ReturnType<typeof table>): string[] {
      const timed: string[] = [];
      for (let turns = 0; t.view().handStatus === 'playing' && t.view().turn && turns < 50; turns++) {
        const seat = t.actor();
        expect(t.room.turnClockState.running).toEqual({ playerId: t.ids[seat], seat });
        expect(t.time.live()).toHaveLength(1);
        timed.push(t.ids[seat]!);
        t.act(seat, { kind: viewOf(t, seat).legalActions!.canCheck ? 'check' : 'call' });
      }
      return timed;
    }

    test('no clock ever starts for a player who sat out before the deal', () => {
      const t = table(4);
      t.request(2, 'sit-out');
      t.deal();
      const timed = timedPlayers(t);
      expect(timed.length).toBeGreaterThan(0);
      expect(timed).not.toContain(t.ids[2]);
      expect(new Set(timed)).toEqual(new Set([t.ids[0], t.ids[1], t.ids[3]]));
      expect(t.view().handStatus).not.toBe('playing');
      expect(t.time.live()).toHaveLength(0);
      expect(t.room.turnClockState.timeBanks).toEqual({});
    });

    test('a player sat out by a timeout is not timed in the next hand, and a second timeout there still sits that player out', () => {
      const t = table(4);
      t.deal();
      const first = t.actor();
      t.time.advance(TURN + BANK);
      expect(t.player(first)).toMatchObject({ status: 'folded', seatMode: 'away', seatModeReason: 'timeout' });
      timedPlayers(t);
      expect(t.view().handStatus).not.toBe('playing');

      const dealer = (first + 1) % 4;
      t.room.receive(t.players[dealer]!.connection, { kind: 'deal', expectedSeq: t.view().seq, requestId: 1000 });
      expect(t.view().handStatus).toBe('playing');
      expect(t.player(first)).toMatchObject({ status: 'sitting-out', seatMode: 'away', seatModeReason: 'timeout' });
      const second = t.actor();
      expect(second).not.toBe(first);
      t.time.advance(TURN + BANK);
      expect(t.player(second)).toMatchObject({ status: 'folded', seatMode: 'away', seatModeReason: 'timeout' });
      expect(t.room.turnClockState.timeBanks).toEqual({ [t.ids[first]!]: 0, [t.ids[second]!]: 0 });
      const timed = timedPlayers(t);
      expect(timed).not.toContain(t.ids[first]);
      expect(timed).not.toContain(t.ids[second]);
      expect(t.time.live()).toHaveLength(0);
    });
  });
});

function viewOf(t: ReturnType<typeof table>, seat: number) {
  return t.view(seat);
}

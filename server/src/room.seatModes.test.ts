import { describe, expect, test, vi } from 'vitest';
import { SEAT_MODE_REASONS } from '@deadpan/shared';
import type { PlayerAction, SeatMode, SeatModeReason, ServerMessage } from '@deadpan/shared';
import { openDb } from './db';
import { seededRandom } from './engine/test-fixtures';
import { TableRoom, type Connection } from './room';
import type { SeatModes } from './seatModes';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import { fakeTurnTimer } from './turnClock.test-support';

type Kind = 'deal' | 'sit-out' | 'sit-in';

function client() {
  const messages: ServerMessage[] = [];
  const connection: Connection = { send: (message) => messages.push(JSON.parse(JSON.stringify(message))), close: vi.fn() };
  const snapshot = () => messages.filter((message) => message.kind === 'snapshot').at(-1)!.snapshot;
  return { connection, messages, snapshot, last: () => messages.at(-1)!, connected: true };
}
type Client = ReturnType<typeof client>;

const NAMES = ['Alex', 'Sam', 'Casey', 'Drew'] as const;

/** `count` players in seats 0.. of a table with exactly that many seats, 1,000 chips each, blinds 5/10. */
function table(count = 3, options: ConstructorParameters<typeof TableRoom>[0] = {}) {
  const room = new TableRoom({
    settings: { ...DEFAULT_TABLE_SETTINGS, maxSeats: count }, randomProvider: seededRandom(), turnTimer: fakeTurnTimer().timer, ...options,
  });
  let requestId = 0;
  const join = (name: string) => {
    const who = client();
    room.receive(who.connection, { kind: 'hello', name, avatar: '🦊' });
    return who;
  };
  const players = NAMES.slice(0, count).map(join);
  const ids = players.map((who, seat) => who.snapshot().seats[seat]!.player!.id);
  /** The view of whoever is still connected, so tests can keep reading after a player leaves. */
  const view = () => players.find((who) => who.connected)!.snapshot();
  const send = (who: Client, kind: Kind) => room.receive(who.connection, kind === 'deal'
    ? { kind, expectedSeq: view().seq, requestId: ++requestId } : { kind, requestId: ++requestId });
  const act = (seat: number, action: PlayerAction) =>
    room.receive(players[seat]!.connection, { kind: 'act', action, expectedSeq: view().seq, requestId: ++requestId });
  const seat = (index: number, viewer: Client = players.find((who) => who.connected)!) =>
    viewer.snapshot().seats[index]!.player!;
  const leave = (index: number) => {
    room.disconnect(players[index]!.connection);
    players[index]!.connected = false;
  };
  const rejoin = (index: number) => {
    const who = client();
    room.receive(who.connection, { kind: 'hello', playerId: ids[index]!, avatar: '🦊' });
    players[index] = who;
    return who;
  };
  const stacks = () => view().seats.map((entry) => entry.player!.stack);
  const chips = () => {
    const now = view();
    return now.seats.reduce((sum, entry) => sum + entry.player!.stack + entry.player!.bet, 0)
      + now.pots.reduce((sum, pot) => sum + pot.amount, 0);
  };
  /** Everyone folds to the last player, whoever the action reaches. */
  const foldOut = () => {
    while (view().handStatus === 'playing') act(view().turn!.seat, { kind: 'fold' });
  };
  return { room, players, ids, view, send, act, seat, leave, rejoin, stacks, chips, foldOut };
}
type Table = ReturnType<typeof table>;
const positions = (t: Table) => {
  const { buttonSeat, smallBlindSeat, bigBlindSeat } = t.view();
  return { buttonSeat, smallBlindSeat, bigBlindSeat };
};

describe('TableRoom seat modes', () => {
  test('every seat starts playing with no reason, and the saved state is empty', () => {
    const t = table();
    expect(t.view().seats.map((entry) => [entry.player!.seatMode, entry.player!.seatModeReason]))
      .toEqual([['playing', null], ['playing', null], ['playing', null]]);
    expect(t.room.seatModes).toEqual({});
  });

  test('sitting out is acknowledged and shown to every viewer, without advancing the table revision', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    expect(t.players[1]!.last()).toMatchObject({ kind: 'snapshot', replyTo: 1 });
    expect(t.players[0]!.last()).not.toHaveProperty('replyTo');
    for (const who of t.players) {
      expect(who.snapshot().seq).toBe(0);
      expect(t.seat(1, who)).toMatchObject({ seatMode: 'away', seatModeReason: 'self', status: 'sitting-out', stack: 1000 });
      expect(t.seat(0, who)).toMatchObject({ seatMode: 'playing', seatModeReason: null, status: 'active' });
    }
    expect(t.room.seatModes).toEqual({ [t.ids[1]!]: { mode: 'away', reason: 'self' } });
  });

  test('a seat mode change does not make another player\'s in-flight action stale', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    const seenByActor = t.players[actor]!.snapshot().seq;
    const other = (actor + 1) % 3;
    // The other player sits out and comes back while the actor's request is on its way.
    t.send(t.players[other]!, 'sit-out');
    t.send(t.players[other]!, 'sit-in');
    t.send(t.players[other]!, 'sit-out');
    expect(t.view().seq).toBe(seenByActor);
    t.room.receive(t.players[actor]!.connection, { kind: 'act', action: { kind: 'call' }, expectedSeq: seenByActor, requestId: 77 });
    expect(t.players[actor]!.last()).toMatchObject({ kind: 'snapshot', replyTo: 77 });
    expect(t.view().seq).toBe(seenByActor + 1);
    expect(t.seat(other)).toMatchObject({ seatMode: 'away', seatModeReason: 'self' });
  });

  test('a seat that was dealt in keeps its real status once the hand is complete, even if it is now away', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    t.send(t.players[actor]!, 'sit-out');
    // The others fold to the player who is sitting out from the next hand: they win this one.
    t.act(actor, { kind: 'call' });
    while (t.view().handStatus === 'playing') t.act(t.view().turn!.seat, { kind: 'fold' });
    expect(t.view().winners.map((winner) => winner.seat)).toEqual([actor]);
    expect(t.seat(actor)).toMatchObject({ seatMode: 'away', status: 'active' });
    const folder = (actor + 1) % 3;
    t.send(t.players[folder]!, 'sit-out');
    expect(t.seat(folder)).toMatchObject({ seatMode: 'away', status: 'folded' });
  });

  test('an away seat gets no cards and never posts a blind while the others play on', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    const seen: ReturnType<typeof positions>[] = [];
    for (let hand = 0; hand < 6; hand++) {
      t.send(t.players[0]!, 'deal');
      expect(t.view().handStatus).toBe('playing');
      seen.push(positions(t));
      expect(t.seat(1)).toMatchObject({ cards: { kind: 'none' }, bet: 0, stack: 1000, status: 'sitting-out' });
      expect(t.seat(1, t.players[1]!).cards).toEqual({ kind: 'none' });
      expect(t.players[1]!.snapshot().legalActions).toBeNull();
      expect(t.view().turn!.seat).not.toBe(1);
      expect(t.seat(0, t.players[1]!).cards.kind).toBe('hidden');
      expect(t.seat(2, t.players[1]!).cards.kind).toBe('hidden');
      expect(t.chips()).toBe(3000);
      t.foldOut();
      expect(t.view().winners.map((winner) => winner.seat)).not.toContain(1);
      expect(t.seat(1).stack).toBe(1000);
      expect(t.chips()).toBe(3000);
    }
    // The away seat is skipped: the other two play heads-up, the button posting the small blind (#43).
    expect(seen).toEqual([
      { buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 2 },
      { buttonSeat: 2, smallBlindSeat: 2, bigBlindSeat: 0 },
      { buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 2 },
      { buttonSeat: 2, smallBlindSeat: 2, bigBlindSeat: 0 },
      { buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 2 },
      { buttonSeat: 2, smallBlindSeat: 2, bigBlindSeat: 0 },
    ]);
  });

  test('a full hand to showdown around an away seat keeps every chip', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    t.send(t.players[0]!, 'deal');
    // Seat 1 is skipped: seats 0 and 2 play heads-up, so the button posts the small blind.
    expect(positions(t)).toEqual({ buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 2 });
    expect(t.view().seats.map((entry) => entry.player!.bet)).toEqual([5, 0, 10]);
    t.act(0, { kind: 'call' });
    while (t.view().handStatus === 'playing') t.act(t.view().turn!.seat, { kind: 'check' });
    expect(t.view().street).toBe('showdown');
    expect(t.seat(1)).toMatchObject({ stack: 1000, cards: { kind: 'none' } });
    expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
    expect(t.view().winners.reduce((sum, winner) => sum + winner.amount, 0)).toBe(20);
  });

  test('"I\'m back" deals the player in from the next hand, with no missed blind to post', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    t.send(t.players[0]!, 'deal');
    t.send(t.players[1]!, 'sit-in');
    // Back, but the hand in progress is untouched.
    expect(t.seat(1)).toMatchObject({ seatMode: 'playing', seatModeReason: null, cards: { kind: 'none' }, status: 'sitting-out' });
    expect(t.view().handStatus).toBe('playing');
    t.foldOut();
    expect(t.room.seatModes).toEqual({});
    t.send(t.players[0]!, 'deal');
    expect(t.seat(1, t.players[1]!).cards.kind).toBe('shown');
    expect(t.seat(1).status).toBe('active');
    // Nothing beyond the ordinary blinds of this hand is taken.
    expect(t.view().seats.reduce((sum, entry) => sum + entry.player!.bet, 0)).toBe(15);
    expect(t.chips()).toBe(3000);
  });

  test('sitting out during a hand takes effect at the next deal; the player still plays the hand they hold', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    t.send(t.players[actor]!, 'sit-out');
    expect(t.seat(actor)).toMatchObject({ seatMode: 'away', seatModeReason: 'self', status: 'active' });
    expect(t.players[actor]!.snapshot().legalActions).not.toBeNull();
    t.act(actor, { kind: 'call' });
    expect(t.view().turn!.seat).not.toBe(actor);
    t.foldOut();
    expect(t.seat(actor)).toMatchObject({ seatMode: 'away', status: expect.stringMatching(/^(active|folded)$/) });
    t.send(t.players[(actor + 1) % 3]!, 'deal');
    expect(t.seat(actor, t.players[actor]!)).toMatchObject({ cards: { kind: 'none' }, status: 'sitting-out' });
    t.foldOut();
    expect(t.seat(actor).status).toBe('sitting-out');
  });

  test('a player who is disconnected when a hand is dealt becomes away by timeout and the others play', () => {
    const t = table();
    t.leave(2);
    expect(t.seat(2)).toMatchObject({ status: 'disconnected', seatMode: 'playing' });
    t.send(t.players[0]!, 'deal');
    expect(t.view().handStatus).toBe('playing');
    expect(t.seat(2)).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout', status: 'sitting-out', cards: { kind: 'none' }, bet: 0, stack: 1000 });
    expect(t.room.seatModes).toEqual({ [t.ids[2]!]: { mode: 'away', reason: 'timeout' } });
    t.foldOut();

    // Reconnecting alone changes nothing; the stack is still theirs.
    const back = t.rejoin(2);
    expect(t.seat(2, back)).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout', status: 'sitting-out', stack: 1000 });
    t.send(t.players[0]!, 'deal');
    expect(t.seat(2, back).cards).toEqual({ kind: 'none' });
    t.foldOut();

    t.send(back, 'sit-in');
    expect(t.seat(2, back)).toMatchObject({ seatMode: 'playing', seatModeReason: null, stack: 1000 });
    t.send(t.players[0]!, 'deal');
    expect(t.seat(2, back).cards.kind).toBe('shown');
    expect(t.chips()).toBe(3000);
  });

  test('a player who disconnects during a hand keeps their hand and is only sat out at the next deal', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    t.leave(2);
    expect(t.seat(2)).toMatchObject({ seatMode: 'playing', status: 'disconnected' });
    expect(t.seat(2).cards.kind).toBe('hidden');
  });

  test('a deal is refused, and nothing changes, when being away leaves fewer than two players', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    t.leave(2);
    const before = t.view().seq;
    t.send(t.players[0]!, 'deal');
    expect(t.players[0]!.last()).toMatchObject({
      kind: 'error', code: 'cannot-deal', message: expect.stringMatching(/at least two players/),
    });
    expect(t.view().seq).toBe(before);
    expect(t.view().handStatus).toBe('waiting');
    // The refused deal did not sit the disconnected player out.
    expect(t.seat(2)).toMatchObject({ seatMode: 'playing', status: 'disconnected' });
    expect(t.room.seatModes).toEqual({ [t.ids[1]!]: { mode: 'away', reason: 'self' } });
  });

  test('heads-up, one absent or away player stops the deal until they are back', () => {
    const t = table(2);
    t.send(t.players[1]!, 'sit-out');
    t.send(t.players[0]!, 'deal');
    expect(t.players[0]!.last()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    t.send(t.players[1]!, 'sit-in');
    t.send(t.players[0]!, 'deal');
    expect(t.view().handStatus).toBe('playing');
  });

  test('a deal during a hand is refused with its own message', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    t.send(t.players[0]!, 'deal');
    expect(t.players[0]!.last()).toMatchObject({ kind: 'error', code: 'cannot-deal', message: expect.stringMatching(/in progress/) });
  });

  test('a player cannot sit out twice or come back while playing', () => {
    const t = table();
    t.send(t.players[0]!, 'sit-in');
    expect(t.players[0]!.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
    t.send(t.players[0]!, 'sit-out');
    const seq = t.view().seq;
    t.send(t.players[0]!, 'sit-out');
    expect(t.players[0]!.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
    expect(t.view().seq).toBe(seq);
  });

  test('an auto-fold seat is dealt in and posts blinds, but folds on its turn even when a check is free', () => {
    const t = table();
    t.room.setSeatMode(t.ids[2]!, 'auto-fold');
    expect(t.seat(2)).toMatchObject({ seatMode: 'auto-fold', seatModeReason: 'admin', status: 'active' });
    expect(t.view().seq).toBe(0);

    // Hand 1: button 0, small blind 1, big blind 2 (the auto-fold seat).
    t.send(t.players[0]!, 'deal');
    expect(positions(t)).toEqual({ buttonSeat: 0, smallBlindSeat: 1, bigBlindSeat: 2 });
    expect(t.seat(2)).toMatchObject({ bet: 10, stack: 990, status: 'active' });
    expect(t.seat(2, t.players[2]!).cards.kind).toBe('shown');
    t.act(0, { kind: 'call' });
    // Seat 1 completes; the big blind could check for free and folds instead, in the same revision.
    const seq = t.view().seq;
    t.act(1, { kind: 'call' });
    expect(t.view().seq).toBe(seq + 1);
    expect(t.seat(2)).toMatchObject({ status: 'folded', stack: 990 });
    expect(t.view()).toMatchObject({ handStatus: 'playing', street: 'flop' });
    expect(t.view().turn!.seat).not.toBe(2);
    expect(t.chips()).toBe(3000);
    t.foldOut();
    expect(t.seat(2).stack).toBe(990);

    // Hand 2: button 1, small blind 2 (auto-fold) posts 5, big blind 0.
    t.send(t.players[0]!, 'deal');
    expect(positions(t)).toEqual({ buttonSeat: 1, smallBlindSeat: 2, bigBlindSeat: 0 });
    expect(t.seat(2).stack).toBe(985);
    t.act(1, { kind: 'call' });
    // The small blind folds at once and the action reaches the big blind.
    expect(t.seat(2)).toMatchObject({ status: 'folded', stack: 985, bet: 5 });
    expect(t.view().turn!.seat).toBe(0);
    t.foldOut();

    // Hand 3: button 2 (auto-fold) is first to act and folds within the deal itself.
    const beforeDeal = t.view().seq;
    t.send(t.players[0]!, 'deal');
    expect(t.view().seq).toBe(beforeDeal + 1);
    expect(positions(t)).toEqual({ buttonSeat: 2, smallBlindSeat: 0, bigBlindSeat: 1 });
    expect(t.seat(2)).toMatchObject({ status: 'folded', stack: 985 });
    expect(t.view().turn!.seat).toBe(0);
    t.foldOut();
    expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
    expect(t.seat(2).stack).toBe(985);
  });

  test('setting auto-fold on the seat whose turn it is folds it immediately', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    const seq = t.view().seq;
    t.room.setSeatMode(t.ids[actor]!, 'auto-fold');
    // The fold changes the hand, so this one does advance the revision.
    expect(t.view().seq).toBe(seq + 1);
    expect(t.seat(actor).status).toBe('folded');
    expect(t.view().turn!.seat).not.toBe(actor);
  });

  test('a hand where every remaining seat is auto-fold still ends', () => {
    const t = table();
    t.room.setSeatMode(t.ids[0]!, 'auto-fold');
    t.room.setSeatMode(t.ids[1]!, 'auto-fold');
    t.send(t.players[2]!, 'deal');
    expect(t.view().handStatus).toBe('complete');
    expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
  });

  test('a player cannot change a mode an admin set; an admin can', () => {
    const t = table();
    for (const mode of ['auto-fold', 'away'] as const) {
      t.room.setSeatMode(t.ids[1]!, mode);
      expect(t.seat(1)).toMatchObject({ seatMode: mode, seatModeReason: 'admin' });
      for (const kind of ['sit-in', 'sit-out'] as const) {
        t.send(t.players[1]!, kind);
        expect(t.players[1]!.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
      }
      expect(t.seat(1)).toMatchObject({ seatMode: mode, seatModeReason: 'admin' });
      t.room.setSeatMode(t.ids[1]!, 'playing');
      expect(t.seat(1)).toMatchObject({ seatMode: 'playing', seatModeReason: null });
    }
    expect(t.room.seatModes).toEqual({});
  });

  test('an admin can take over a seat the player set away, and the player can no longer clear it', () => {
    const t = table();
    t.send(t.players[1]!, 'sit-out');
    t.room.setSeatMode(t.ids[1]!, 'away');
    expect(t.seat(1)).toMatchObject({ seatMode: 'away', seatModeReason: 'admin' });
    t.send(t.players[1]!, 'sit-in');
    expect(t.players[1]!.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
  });

  test('a missed turn sets the seat away by timeout, which the player can clear', () => {
    const t = table();
    t.room.missedTurn(t.ids[0]!);
    expect(t.seat(0)).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout', status: 'sitting-out' });
    expect(t.view().seq).toBe(0);
    // A second missed turn, or one on a seat an admin set, changes nothing and publishes nothing.
    t.room.missedTurn(t.ids[0]!);
    t.room.setSeatMode(t.ids[1]!, 'auto-fold');
    t.room.missedTurn(t.ids[1]!);
    expect(t.view().seq).toBe(0);
    expect(t.seat(1)).toMatchObject({ seatMode: 'auto-fold', seatModeReason: 'admin' });
    t.send(t.players[0]!, 'sit-in');
    expect(t.seat(0)).toMatchObject({ seatMode: 'playing', seatModeReason: null });
  });

  test('a missed turn on the seat to act folds when there is a bet to call, then sits the seat out', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    const seq = t.view().seq;
    t.room.missedTurn(t.ids[actor]!);
    expect(t.view().seq).toBe(seq + 1);
    expect(t.seat(actor)).toMatchObject({ status: 'folded', seatMode: 'away', seatModeReason: 'timeout', stack: 1000 });
    expect(t.view().handStatus).toBe('playing');
    expect(t.view().turn!.seat).not.toBe(actor);
    expect(t.chips()).toBe(3000);
  });

  test('a missed turn checks when checking is free, and does so again on a later street', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    // Button 0 calls, small blind 1 completes; the big blind (seat 2) may check.
    t.act(0, { kind: 'call' });
    t.act(1, { kind: 'call' });
    expect(t.players[2]!.snapshot().legalActions).toMatchObject({ canCheck: true });
    t.room.missedTurn(t.ids[2]!);
    expect(t.view().street).toBe('flop');
    expect(t.seat(2)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout', stack: 990 });
    // Still in the hand: the next time the action reaches the seat, the timer calls again.
    t.act(1, { kind: 'check' });
    expect(t.view().turn!.seat).toBe(2);
    t.room.missedTurn(t.ids[2]!);
    expect(t.view().turn!.seat).toBe(0);
    expect(t.seat(2)).toMatchObject({ status: 'active', seatMode: 'away', seatModeReason: 'timeout' });
    t.act(0, { kind: 'raise', to: 20 });
    t.act(1, { kind: 'fold' });
    t.room.missedTurn(t.ids[2]!);
    expect(t.view().handStatus).toBe('complete');
    expect(t.seat(2).status).toBe('folded');
    expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
  });

  test('a missed turn reported for a seat that is not to act leaves the hand alone', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    const idle = (actor + 1) % 3;
    const before = t.view();
    t.room.missedTurn(t.ids[idle]!);
    expect(t.view()).toMatchObject({ seq: before.seq, turn: before.turn });
    expect(t.seat(idle)).toMatchObject({ seatMode: 'away', seatModeReason: 'timeout', bet: before.seats[idle]!.player!.bet });
  });

  test('a missed turn moves the action past an auto-fold seat that is next', () => {
    const t = table();
    t.send(t.players[0]!, 'deal');
    const actor = t.view().turn!.seat;
    const next = (actor + 1) % 3;
    t.room.setSeatMode(t.ids[next]!, 'auto-fold');
    t.room.missedTurn(t.ids[actor]!);
    expect(t.view().handStatus).toBe('complete');
    expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
  });

  test('admin and timer calls refuse a player who is not seated', () => {
    const t = table();
    expect(() => t.room.setSeatMode('nobody', 'away')).toThrow();
    expect(() => t.room.missedTurn('nobody')).toThrow();
  });

  describe('every mode and reason, restored from saved state', () => {
    const cases = (['away', 'auto-fold'] as const)
      .flatMap((mode) => SEAT_MODE_REASONS.map((reason) => ({ mode, reason })));

    test.each(cases)('$mode/$reason', ({ mode, reason }: { mode: SeatMode; reason: SeatModeReason }) => {
      const db = openDb(':memory:');
      try {
        // Names map to the same player ids in a second room on the same database.
        const first = table(3, { db });
        const saved: SeatModes = JSON.parse(JSON.stringify({ [first.ids[1]!]: { mode, reason } }));
        const t = table(3, { db, seatModes: saved });
        expect(t.ids).toEqual(first.ids);
        expect(t.seat(1)).toMatchObject({
          seatMode: mode, seatModeReason: reason, status: mode === 'away' ? 'sitting-out' : 'active',
        });
        expect(t.room.seatModes).toEqual(saved);

        t.send(t.players[0]!, 'deal');
        if (mode === 'away') {
          expect(t.seat(1, t.players[1]!)).toMatchObject({ cards: { kind: 'none' }, bet: 0, stack: 1000 });
        } else {
          // Dealt in as the small blind, then folded when the action reached it.
          expect(t.seat(1, t.players[1]!).cards.kind).toBe('shown');
          t.act(0, { kind: 'call' });
          expect(t.seat(1)).toMatchObject({ status: 'folded', stack: 995 });
        }
        // Dealing never rewrites a mode that is already set, whatever its reason.
        expect(t.seat(1)).toMatchObject({ seatMode: mode, seatModeReason: reason });
        t.foldOut();

        t.send(t.players[1]!, 'sit-in');
        if (reason === 'admin') {
          expect(t.players[1]!.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
          expect(t.seat(1)).toMatchObject({ seatMode: mode, seatModeReason: reason });
        } else {
          expect(t.seat(1)).toMatchObject({ seatMode: 'playing', seatModeReason: null });
          expect(t.room.seatModes).toEqual({});
        }
        expect(t.stacks().reduce((sum, stack) => sum + stack, 0)).toBe(3000);
      } finally {
        db.close();
      }
    });
  });

  test('the room copies the seat modes it is given and hands out copies', () => {
    const db = openDb(':memory:');
    try {
      const first = table(3, { db });
      const saved: SeatModes = { [first.ids[0]!]: { mode: 'away', reason: 'self' } };
      const t = table(3, { db, seatModes: saved });
      saved[first.ids[0]!]!.mode = 'auto-fold';
      t.room.seatModes[first.ids[0]!]!.reason = 'admin';
      expect(t.room.seatModes).toEqual({ [first.ids[0]!]: { mode: 'away', reason: 'self' } });
    } finally {
      db.close();
    }
  });
});

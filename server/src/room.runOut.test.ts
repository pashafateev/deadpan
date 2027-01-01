import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import {
  admin, chips, deal, playerId, restartTable, sitIn, sitOut, startTable, turn, view, views, wait, type Table,
} from './persistence.test-support';
import { parseTableState, readTableState } from './tableState';

/**
 * Since `@pokertools/engine` 2.1.2 (#47) a hand can be over the moment it is
 * dealt even though one player still has chips: heads-up, a blind that puts a
 * short stack all in is already covered by the other blind, so nobody has a
 * decision and the library runs the board out. (2.1.0 did this only when both
 * players were all in, and otherwise put the covering player on the clock.)
 * The room must treat such a deal as a whole hand: no turn, no clock, one
 * revision, the result recorded, and a player left with no chips out.
 */
const night = (db: DatabaseSync) => db.prepare('SELECT hands_played, last_hand_ended_at FROM nights').get() as { hands_played: number; last_hand_ended_at: number | null };
const results = (db: DatabaseSync) => Object.fromEntries(
  (db.prepare('SELECT player_id, stack FROM night_results').all() as { player_id: string; stack: number }[]).map((row) => [row.player_id, row.stack]));
const boughtIn = (db: DatabaseSync) => (db.prepare('SELECT SUM(amount) AS total FROM buy_ins').get() as { total: number }).total;
const lastMessages = (table: Table) => table.clients.map((who) => who!.messages.at(-1)!);

describe('a hand the blinds already settle is over when it is dealt', () => {
  const CASES = [
    { name: 'a short big blind all in, covered by the small blind', stacks: [1000, 3], pot: 6 },
    { name: 'a big blind all in for less than the small blind', stacks: [1000, 4], pot: 8 },
    { name: 'a short small blind all in', stacks: [3, 1000], pot: 6 },
    { name: 'a small blind all in for exactly the small blind', stacks: [5, 1000], pot: 10 },
    { name: 'both blinds all in (as under 2.1.0)', stacks: [4, 6], pot: 8 },
  ];

  test.each(CASES)('$name: $stacks', ({ stacks, pot }) => {
    const outcomes = new Set<string>();
    for (let seed = 1; seed <= 12; seed++) {
      const table = startTable(2, { stacks, seed });
      const total = stacks[0]! + stacks[1]!;
      const before = view(table);
      deal(table);
      const now = view(table);
      const context = `seed ${seed}`;

      // One request, one revision, answered to the player who asked and sent to the other.
      expect(now.seq, context).toBe(before.seq + 1);
      expect(lastMessages(table).map((message) => message.kind), context).toEqual(['snapshot', 'snapshot']);
      // A whole hand, start to finish: the board is out, the cards are shown, the pot is paid.
      expect(now, context).toMatchObject({ handStatus: 'complete', street: 'showdown', turn: null, pots: [], currentBet: 0 });
      expect(now, context).toMatchObject({ buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 1 });
      expect(now.board, context).toHaveLength(5);
      expect(now.seats.map((seat) => seat.player!.cards.kind), context).toEqual(['shown', 'shown']);
      expect(now.seats.map((seat) => seat.player!.bet), context).toEqual([0, 0]);
      // Only the matched chips were played for; the rest of the larger blind went back.
      expect(now.winners.reduce((sum, winner) => sum + winner.amount, 0), context).toBe(pot);
      expect(chips(now), context).toBe(total);
      expect(boughtIn(table.db), context).toBe(total);
      expect(views(table).map((snapshot) => snapshot!.legalActions), context).toEqual([null, null]);

      // Nobody is on the clock, then or later.
      expect(table.time.live(), context).toHaveLength(0);
      expect(table.room.turnClockState.running, context).toBeNull();
      wait(table.settings.turnTimeMs + table.settings.timeBankMs + 1)(table);
      expect(view(table), context).toEqual(now);
      expect(now.seats.map((seat) => seat.player!.seatMode), context).toEqual(['playing', 'playing']);

      // The night counts the hand and holds each stack as it ended.
      expect(night(table.db), context).toMatchObject({ hands_played: 1 });
      expect(night(table.db).last_hand_ended_at, context).not.toBeNull();
      expect(results(table.db), context).toEqual({ [playerId(0)]: now.seats[0]!.player!.stack, [playerId(1)]: now.seats[1]!.player!.stack });

      // A player left with nothing is out for the night; nobody else is.
      expect(now.seats.map((seat) => seat.player!.status === 'out'), context).toEqual(now.seats.map((seat) => seat.player!.stack === 0));
      outcomes.add(now.seats.some((seat) => seat.player!.stack === 0) ? 'short stack out' : 'short stack survives');

      // The saved table is the finished hand, and a restart shows everyone the same.
      expect(parseTableState(readTableState(table.db)!).seq, context).toBe(now.seq);
      expect(views(restartTable(table)), context).toEqual(views(table));
    }
    expect([...outcomes].sort()).toEqual(['short stack out', 'short stack survives']);
  });

  test('with a third player away it is the same heads-up hand, and the next deal is an ordinary one', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 12; seed++) {
      const table = startTable(3, { stacks: [1000, 3, 1000], seed });
      for (const step of [sitOut(2), deal]) step(table);
      const ended = view(table);
      expect(ended).toMatchObject({ handStatus: 'complete', turn: null, buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 1 });
      expect(ended.seats[2]!.player).toMatchObject({ stack: 1000, status: 'sitting-out' });
      expect(chips(ended)).toBe(2003);
      expect(table.time.live()).toHaveLength(0);

      const bust = ended.seats[1]!.player!.stack === 0;
      seen.add(bust ? 'bust' : 'survived');
      for (const step of [sitIn(2), deal]) step(table);
      const next = view(table);
      // The player with no chips gave up the seat as the hand was dealt; everyone else plays on, with a clock.
      expect(next.handStatus).toBe('playing');
      expect(next.seats[1]!.player === null).toBe(bust);
      expect(next.turn?.clock).not.toBeNull();
      expect(table.time.live()).toHaveLength(1);
      expect(chips(next)).toBe(2003);
      expect(night(table.db)).toMatchObject({ hands_played: 1 });
      expect(views(restartTable(table))).toEqual(views(table));
    }
    expect([...seen].sort()).toEqual(['bust', 'survived']);
  });

  test('an auto-fold seat has no turn to fold on, so it plays the hand out like anyone else', () => {
    const table = startTable(2, { stacks: [1000, 3] });
    for (const step of [admin(0, 'auto-fold'), deal]) step(table);
    const now = view(table);
    expect(now).toMatchObject({ handStatus: 'complete', street: 'showdown', turn: null });
    expect(now.seats[0]!.player).toMatchObject({ seatMode: 'auto-fold' });
    expect(now.seats[0]!.player!.status).not.toBe('folded');
    expect(chips(now)).toBe(1003);
  });

  test('a blind that leaves the other player something to decide still waits for them', () => {
    // The big blind is all in for 7, more than the 5 the small blind posted: the small blind must call or fold.
    const table = startTable(2, { stacks: [1000, 7] });
    deal(table);
    expect(view(table)).toMatchObject({ handStatus: 'playing', turn: { seat: 0 } });
    // The library prices the call at the full big blind (5 more) and hands back the 3 nobody matched, in both versions.
    expect(views(table)[0]!.legalActions).toMatchObject({ canFold: true, canCheck: false, callAmount: 5 });
    expect(table.time.live()).toHaveLength(1);
    turn({ kind: 'call' })(table);
    expect(view(table)).toMatchObject({ handStatus: 'complete', turn: null });
    expect(view(table).winners.reduce((sum, winner) => sum + winner.amount, 0)).toBe(14);
    expect(chips(view(table))).toBe(1007);
    // Three-handed, the button has posted nothing against two all-in blinds.
    const three = startTable(3, { stacks: [1000, 3, 7] });
    deal(three);
    expect(view(three)).toMatchObject({ handStatus: 'playing', turn: { seat: 0 } });
    expect(views(three)[0]!.legalActions).toMatchObject({ canFold: true, canCheck: false });
  });
});

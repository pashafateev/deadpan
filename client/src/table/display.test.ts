import { actsAtOnce, PLAYER_STATUSES, SEAT_MODE_REASONS } from '@deadpan/shared';
import type { PlayerStatus, SeatMode, SeatModeReason, TableSnapshot, TableTurn } from '@deadpan/shared';
import { describe, expect, test } from 'vitest';
import { makeSnapshot, SCENARIOS } from '../playground/mocks';
import { seatLabel, seatStatusLabel, tableControls, turnForSeat } from './display';

const myTurn = () => makeSnapshot('my-turn', 6, 1);

describe('seat status labels', () => {
  test('an offline acting seat shows its connection status without losing the turn highlight', () => {
    expect(seatStatusLabel('disconnected', true)).toBe('Offline');
  });

  test.each([
    ['active', true, 'To act'],
    ['active', false, null],
    ['folded', false, null],
    ['all-in', false, 'All in'],
    ['sitting-out', false, 'Sitting out'],
    ['disconnected', false, 'Offline'],
  ] as const)('labels %s (acting=%s) as %s', (status, acting, label) => {
    expect(seatStatusLabel(status, acting)).toBe(label);
  });
});

describe('the label under a seat (#55)', () => {
  type Mode = readonly [SeatMode, SeatModeReason | null];
  const PLAYING: Mode = ['playing', null];
  const SELF: Mode = ['away', 'self'];
  const TIMEOUT: Mode = ['away', 'timeout'];
  const ADMIN: Mode = ['away', 'admin'];
  const FOLDS_SELF: Mode = ['auto-fold', 'self'];
  const FOLDS_ADMIN: Mode = ['auto-fold', 'admin'];
  const MODES = [PLAYING, SELF, TIMEOUT, ADMIN, FOLDS_SELF, FOLDS_ADMIN];

  // One row per status, one column per entry of MODES, for a seat that is not on the clock.
  const TABLE: Record<PlayerStatus, (string | null)[]> = {
    active: [null, 'Out next hand', 'Away', 'Away', 'Auto-fold', 'Auto-fold'],
    folded: [null, 'Out next hand', 'Away', 'Away', 'Auto-fold', 'Auto-fold'],
    // The table may still wait on an offline player's clock, but never on a seat the server plays.
    disconnected: ['Offline', 'Offline', 'Away', 'Away', 'Auto-fold', 'Auto-fold'],
    'all-in': ['All in', 'All in', 'All in', 'All in', 'All in', 'All in'],
    'sitting-out': ['In next hand', 'Sitting out', 'Sitting out', 'Sitting out', 'Sitting out', 'Sitting out'],
    out: ['Out tonight', 'Out tonight', 'Out tonight', 'Out tonight', 'Out tonight', 'Out tonight'],
  };
  const label = (status: PlayerStatus, [seatMode, seatModeReason]: Mode, acting = false, stack = 1000) =>
    seatLabel({ status, seatMode, seatModeReason, stack }, acting);

  const rows = PLAYER_STATUSES.flatMap((status) => MODES.map((mode, i) => [status, mode, TABLE[status][i]] as const));
  test.each(rows)('a %s seat in mode %j reads %s', (status, mode, expected) => {
    expect(label(status, mode)).toBe(expected);
  });

  test('a timed-out seat still in the hand reads differently from a player who tapped "Sit out"', () => {
    expect(label('active', TIMEOUT)).toBe('Away');
    expect(label('active', SELF)).toBe('Out next hand');
  });

  test('a seat with no chips left cannot come back next hand', () => {
    expect(label('sitting-out', PLAYING, false, 0)).toBe('Sitting out');
  });

  test.each([
    ['active', PLAYING, 'To act'],
    // A player who tapped "Sit out" still takes their own turn, on a clock.
    ['active', SELF, 'To act'],
    ['disconnected', PLAYING, 'Offline'],
    ['disconnected', SELF, 'Offline'],
    // A seat the server plays is never waited on, so it never reads "To act".
    ['active', TIMEOUT, 'Away'],
    ['active', ADMIN, 'Away'],
    ['disconnected', TIMEOUT, 'Away'],
    ['active', FOLDS_ADMIN, 'Auto-fold'],
    ['all-in', TIMEOUT, 'All in'],
  ] as const)('with the action on it, a %s seat in mode %j reads %s', (status, mode, expected) => {
    expect(label(status, mode, true)).toBe(expected);
  });

  test('the label agrees with the server rule for every reason: "Out next hand" only where the player takes their own turn', () => {
    for (const reason of SEAT_MODE_REASONS) {
      const own = actsAtOnce({ mode: 'away', reason }) === null;
      expect(label('active', ['away', reason]) === 'Out next hand').toBe(own);
      expect(label('active', ['away', reason]) === 'Away').toBe(!own);
    }
  });
});

describe('the seat-modes playground table', () => {
  test.each([3, 6, 9])('with %i players shows an away seat, a sit-out and an auto-fold seat, all still holding cards', (count) => {
    const labels = (deal: number) => makeSnapshot('seat-modes', count, deal).seats
      .flatMap((seat) => (seat.player && seat.index !== 4 ? [seatLabel(seat.player, false)] : []));
    expect(labels(0)).toEqual(expect.arrayContaining(['Away', 'Out next hand']));
    if (count >= 6) expect(new Set(labels(0))).toEqual(new Set(['Away', 'Out next hand', 'Auto-fold']));
    const snapshot = makeSnapshot('seat-modes', count, 0);
    for (const { player } of snapshot.seats) {
      if (!player) continue;
      expect((player.seatMode === 'playing') === (player.seatModeReason === null)).toBe(true);
      expect(player.cards.kind).not.toBe('none');
    }
  });

  test.each([2, 3, 9])('the playground starts at deal 0, where all %i-player opponents already have a mode', (count) => {
    const opponents = makeSnapshot('seat-modes', count, 0).seats.flatMap((seat) => (seat.player && seat.index !== 4 ? [seat.player] : []));
    expect(opponents.map((player) => player.seatMode)).not.toContain('playing');
    expect(seatLabel(opponents[0]!, false)).not.toBeNull();
  });

  test('each new deal moves the labels round one seat, so every label can be seen in every seat', () => {
    const at = (deal: number) => makeSnapshot('seat-modes', 9, deal).seats.map((seat) => (seat.player ? seatLabel(seat.player, false) : null));
    const seen = at(0).map(() => new Set<string | null>());
    for (let deal = 0; deal < 3; deal++) at(deal).forEach((text, seat) => seen[seat]!.add(text));
    seen.forEach((set, seat) => {
      if (seat !== 4) expect(set).toEqual(new Set(['Away', 'Out next hand', 'Auto-fold']));
    });
  });
});

describe('turnForSeat', () => {
  test('identifies an untimed acting seat without inventing a clock', () => {
    const snapshot = myTurn();
    snapshot.turn = { seat: snapshot.mySeat!, clock: null };
    expect(turnForSeat(snapshot, snapshot.mySeat!)).toEqual({ seat: snapshot.mySeat, clock: null });
    expect(turnForSeat(snapshot, 0)).toBeNull();
  });

  test('keeps the playground countdown attached to the acting seat', () => {
    const snapshot = myTurn();
    expect(turnForSeat(snapshot, snapshot.mySeat!)).toEqual({
      seat: snapshot.mySeat,
      clock: { turnTimeMs: 20_000, timeBankFullMs: 30_000, turnRemainingMs: 20_000, timeBankRemainingMs: 30_000 },
    });
  });

  test.each(['waiting', 'complete'] as const)('does not highlight a turn in a %s hand', (handStatus) => {
    const snapshot = { ...myTurn(), handStatus };
    expect(turnForSeat(snapshot, snapshot.mySeat!)).toBeNull();
  });
});

describe('tableControls', () => {
  test('offers actions only for the acting viewer in an active hand, timed or untimed', () => {
    const snapshot = myTurn();
    expect(tableControls(snapshot)).toBe('actions');
    snapshot.turn = { seat: snapshot.mySeat!, clock: null };
    expect(tableControls(snapshot)).toBe('actions');
    snapshot.turn = { seat: 0, clock: null };
    expect(tableControls(snapshot)).toBe('pre-actions');
    snapshot.turn = null;
    expect(tableControls(snapshot)).toBeNull();
  });

  test.each(['waiting', 'complete'] as const)('never offers betting or pre-actions in a %s hand', (handStatus) => {
    const snapshot: TableSnapshot = { ...myTurn(), handStatus };
    expect(tableControls(snapshot)).toBeNull();
    snapshot.legalActions = null;
    expect(tableControls(snapshot)).toBeNull();
  });

  test('keeps pre-actions in timed playground waiting views, but not live waiting views', () => {
    const snapshot = makeSnapshot('waiting', 2, 1);
    expect(tableControls(snapshot)).toBe('pre-actions');
    snapshot.preActionsEnabled = false;
    expect(tableControls(snapshot)).toBeNull();
  });

  test('does not offer pre-actions to the actor when legal actions are absent', () => {
    const snapshot = { ...myTurn(), legalActions: null };
    expect(tableControls(snapshot)).toBeNull();
  });

  test('does not offer controls to spectators, folded players, or all-in players', () => {
    const snapshot = myTurn();
    expect(tableControls({ ...snapshot, mySeat: null })).toBeNull();
    for (const status of ['folded', 'all-in', 'sitting-out', 'disconnected'] as const) {
      snapshot.seats[snapshot.mySeat!]!.player!.status = status;
      expect(tableControls(snapshot)).toBeNull();
    }
    snapshot.seats[snapshot.mySeat!]!.player = null;
    expect(tableControls(snapshot)).toBeNull();
  });

  test('pre-actions are absent outside betting streets', () => {
    const snapshot = makeSnapshot('waiting', 2, 1);
    expect(tableControls({ ...snapshot, street: null })).toBeNull();
    expect(tableControls({ ...snapshot, street: 'showdown' })).toBeNull();
  });
});

describe('playground snapshot migration', () => {
  test.each([2, 6, 9])('preserves all scenarios with %i players', (count) => {
    for (const scenario of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]) {
      const snapshot = makeSnapshot(scenario, count, 7);
      expect(snapshot.handStatus).toBe(scenario === 'showdown' ? 'complete' : 'playing');
      expect(snapshot.preActionsEnabled).toBe(true);
      expect(snapshot.seq).toBe(7);
      if (snapshot.turn) {
        expect(snapshot.turn).toEqual({
          seat: expect.any(Number),
          clock: scenario === 'time-bank'
            ? { turnTimeMs: 20_000, timeBankFullMs: 30_000, turnRemainingMs: 0, timeBankRemainingMs: 15_000 }
            : { turnTimeMs: 20_000, timeBankFullMs: 30_000, turnRemainingMs: 20_000, timeBankRemainingMs: 30_000 },
        } satisfies TableTurn);
      }
      const mine = scenario === 'my-turn' || scenario === 'time-bank' || scenario === 'seat-modes';
      const expected = mine ? 'actions' : scenario === 'waiting' ? 'pre-actions' : null;
      expect(tableControls(snapshot)).toBe(expected);
    }
  });
});

import { describe, expect, test } from 'vitest';
import { SEAT_MODE_REASONS } from '@deadpan/shared';
import type { SeatMode, SeatModeReason } from '@deadpan/shared';
import {
  actsAtOnce, adminSetMode, isDealtIn, modeAtDeal, modeAfterMissedTurn, modeAfterReconnect, PLAYING, seatModeOf, sitIn, sitOut,
  type SeatModeState,
} from './seatModes';

const state = (mode: SeatMode, reason: SeatModeReason | null): SeatModeState => ({ mode, reason });
const NOT_PLAYING = (['away', 'auto-fold'] as const)
  .flatMap((mode) => SEAT_MODE_REASONS.map((reason) => state(mode, reason)));

describe('seat modes', () => {
  test('a player without an entry is playing, with no reason', () => {
    expect(seatModeOf({}, 'p1')).toEqual({ mode: 'playing', reason: null });
    expect(seatModeOf({ p1: state('away', 'self') }, 'p1')).toEqual({ mode: 'away', reason: 'self' });
    expect(PLAYING).toEqual({ mode: 'playing', reason: null });
  });

  test('only away seats are dealt out', () => {
    expect(isDealtIn(PLAYING)).toBe(true);
    for (const reason of SEAT_MODE_REASONS) {
      expect(isDealtIn(state('auto-fold', reason))).toBe(true);
      expect(isDealtIn(state('away', reason))).toBe(false);
    }
  });

  test('a playing player can sit out, which is away by their own choice', () => {
    expect(sitOut(PLAYING)).toEqual({ ok: true, state: { mode: 'away', reason: 'self' } });
  });

  test.each(NOT_PLAYING)('sitting out is refused from $mode/$reason', (current) => {
    expect(sitOut(current)).toMatchObject({ ok: false, message: expect.any(String) });
  });

  test.each(NOT_PLAYING.filter((entry) => entry.reason !== 'admin'))(
    'a player can come back from $mode/$reason', (current) => {
      expect(sitIn(current)).toEqual({ ok: true, state: PLAYING });
    });

  test.each(NOT_PLAYING.filter((entry) => entry.reason === 'admin'))(
    'a player cannot clear $mode set by an admin', (current) => {
      expect(sitIn(current)).toMatchObject({ ok: false, message: expect.stringMatching(/admin/i) });
    });

  test('coming back is refused when already playing', () => {
    expect(sitIn(PLAYING)).toMatchObject({ ok: false });
  });

  test('an admin can set any mode over any other; playing carries no reason', () => {
    expect(adminSetMode('away')).toEqual({ mode: 'away', reason: 'admin' });
    expect(adminSetMode('auto-fold')).toEqual({ mode: 'auto-fold', reason: 'admin' });
    expect(adminSetMode('playing')).toEqual(PLAYING);
  });

  test('a missed turn sets a playing seat away with reason timeout', () => {
    expect(modeAfterMissedTurn(PLAYING)).toEqual({ mode: 'away', reason: 'timeout' });
  });

  test('a player who sat out themselves and then misses a turn is away by timeout', () => {
    expect(modeAfterMissedTurn(state('away', 'self'))).toEqual({ mode: 'away', reason: 'timeout' });
  });

  test.each(NOT_PLAYING.filter((entry) => !(entry.mode === 'away' && entry.reason === 'self')))(
    'a missed turn leaves $mode/$reason alone', (current) => {
      expect(modeAfterMissedTurn(current)).toEqual(current);
    });

  test('the room acts at once for auto-fold seats and for seats away by timeout or admin, and for nobody else', () => {
    expect(actsAtOnce(PLAYING)).toBeNull();
    // "Sit out" tapped during a hand: the player still plays the hand they hold.
    expect(actsAtOnce(state('away', 'self'))).toBeNull();
    expect(actsAtOnce(state('away', 'timeout'))).toBe('check-or-fold');
    expect(actsAtOnce(state('away', 'admin'))).toBe('check-or-fold');
    for (const reason of SEAT_MODE_REASONS) expect(actsAtOnce(state('auto-fold', reason))).toBe('fold');
  });

  test('at deal time a disconnected playing seat becomes away with reason timeout', () => {
    expect(modeAtDeal(PLAYING, false)).toEqual({ mode: 'away', reason: 'timeout' });
    expect(modeAtDeal(PLAYING, true)).toEqual(PLAYING);
  });

  test.each(NOT_PLAYING)('at deal time $mode/$reason is kept, connected or not', (current) => {
    expect(modeAtDeal(current, true)).toEqual(current);
    expect(modeAtDeal(current, false)).toEqual(current);
  });

  test('reconnecting alone changes nothing: the player taps "I\'m back"', () => {
    expect(modeAfterReconnect(PLAYING)).toEqual(PLAYING);
    for (const current of NOT_PLAYING) expect(modeAfterReconnect(current)).toEqual(current);
  });
});

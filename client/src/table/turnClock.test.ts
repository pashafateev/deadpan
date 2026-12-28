import type { TurnClock } from '@deadpan/shared';
import { describe, expect, test } from 'vitest';
import {
  clockReceivedAt, clockStamp, elapsedSince, pageVisibilityChanged, readClock, secondsLeft, sleepGapMs,
} from './turnClock';

const clock = (patch: Partial<TurnClock> = {}): TurnClock => ({
  turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000, ...patch,
});

describe('readClock', () => {
  test('a fresh clock is a full turn ring with the time bank untouched', () => {
    expect(readClock(clock(), 0)).toEqual({ phase: 'turn', fraction: 1, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000 });
  });

  test('turn time drains first', () => {
    expect(readClock(clock(), 7_500)).toEqual({ phase: 'turn', fraction: 0.75, turnRemainingMs: 22_500, timeBankRemainingMs: 60_000 });
  });

  test('a snapshot that arrives mid-turn starts from the time that was left, not from full', () => {
    expect(readClock(clock({ turnRemainingMs: 12_000 }), 3_000)).toMatchObject({ phase: 'turn', fraction: 0.3, turnRemainingMs: 9_000 });
  });

  test('when the turn time is gone the time bank takes over and drains', () => {
    expect(readClock(clock(), 30_000)).toEqual({ phase: 'bank', fraction: 1, turnRemainingMs: 0, timeBankRemainingMs: 60_000 });
    expect(readClock(clock(), 45_000)).toEqual({ phase: 'bank', fraction: 0.75, turnRemainingMs: 0, timeBankRemainingMs: 45_000 });
  });

  test('a time bank already partly used drains from where it is, as a share of a full one', () => {
    expect(readClock(clock({ turnRemainingMs: 0, timeBankRemainingMs: 20_000 }), 5_000))
      .toEqual({ phase: 'bank', fraction: 0.25, turnRemainingMs: 0, timeBankRemainingMs: 15_000 });
  });

  test('with both gone the clock is out, and stays at zero however long the server takes', () => {
    const out = { phase: 'out', fraction: 0, turnRemainingMs: 0, timeBankRemainingMs: 0 };
    expect(readClock(clock(), 90_000)).toEqual(out);
    expect(readClock(clock(), 500_000)).toEqual(out);
    expect(readClock(clock({ timeBankRemainingMs: 0 }), 30_000)).toEqual(out);
  });

  test('a table with no time bank never divides by zero', () => {
    expect(readClock(clock({ timeBankFullMs: 0, timeBankRemainingMs: 0 }), 31_000).fraction).toBe(0);
  });

  test('time that appears to run backwards is read as no time passed', () => {
    expect(readClock(clock(), -4_000)).toMatchObject({ phase: 'turn', fraction: 1 });
  });
});

describe('secondsLeft', () => {
  test.each([[60_000, 60], [59_001, 60], [59_000, 59], [1, 1], [0, 0]])('%i ms reads as %i seconds', (ms, seconds) => {
    expect(secondsLeft(ms)).toBe(seconds);
  });
});

describe('clockReceivedAt', () => {
  const at = (monotonic: number) => ({ monotonic, sleptMs: 0 });

  test('remembers when a clock was first seen, so a redraw or remount does not restart it', () => {
    const first = clock();
    expect(clockReceivedAt(first, at(1_000))).toEqual(at(1_000));
    expect(clockReceivedAt(first, at(9_000))).toEqual(at(1_000));
  });

  test('a new snapshot carries a new clock with its own arrival time, even when the values are equal', () => {
    const first = clock();
    const second = clock();
    clockReceivedAt(first, at(1_000));
    expect(clockReceivedAt(second, at(4_000))).toEqual(at(4_000));
  });
});

describe('elapsedSince', () => {
  test('is the time passed on the monotonic clock', () => {
    expect(elapsedSince({ monotonic: 5_000, sleptMs: 0 }, { monotonic: 12_000, sleptMs: 0 })).toBe(7_000);
  });

  test('adds time the device slept since the clock arrived, and only that', () => {
    expect(elapsedSince({ monotonic: 5_000, sleptMs: 20_000 }, { monotonic: 12_000, sleptMs: 50_000 })).toBe(37_000);
  });

  test('is never negative', () => {
    expect(elapsedSince({ monotonic: 5_000, sleptMs: 9_000 }, { monotonic: 4_000, sleptMs: 0 })).toBe(0);
  });
});

describe('sleepGapMs', () => {
  const hidden = { monotonic: 10_000, wall: 1_000_000 };

  test('a page hidden while the device stayed awake slept for no time', () => {
    expect(sleepGapMs(hidden, { monotonic: 40_000, wall: 1_030_000 })).toBe(0);
    expect(sleepGapMs(hidden, { monotonic: 40_000, wall: 1_030_400 })).toBe(0);
  });

  test('a phone that slept shows as time of day that the monotonic clock did not count', () => {
    expect(sleepGapMs(hidden, { monotonic: 10_500, wall: 1_040_500 })).toBe(40_000);
  });

  test('the time of day stepping back while hidden is not sleep', () => {
    expect(sleepGapMs(hidden, { monotonic: 40_000, wall: 500_000 })).toBe(0);
  });
});

describe('sleep while the page is hidden', () => {
  const TURN: TurnClock = { turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000 };
  /** Both device clocks, `awake` ms of running time and `asleep` ms of sleep after the start of the test. */
  const at = (awake: number, asleep = 0) => ({ monotonic: 5_000 + awake, wall: 1_000_000 + awake + asleep });
  const reading = (arrived: ReturnType<typeof clockStamp>, now: ReturnType<typeof at>) =>
    readClock(TURN, elapsedSince(arrived, clockStamp(now)));

  test('a snapshot that arrives after the sleep, while the page is still hidden, is not charged for that sleep', () => {
    pageVisibilityChanged(false, at(0));
    const arrived = clockStamp(at(200, 40_000));
    pageVisibilityChanged(true, at(2_200, 40_000));
    expect(reading(arrived, at(2_200, 40_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 28_000, timeBankRemainingMs: 60_000 });
  });

  test('read while still hidden, that snapshot shows only the time since it arrived', () => {
    pageVisibilityChanged(false, at(0));
    const arrived = clockStamp(at(200, 40_000));
    expect(reading(arrived, at(1_200, 40_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 29_000 });
    pageVisibilityChanged(true, at(2_200, 40_000));
    expect(reading(arrived, at(2_200, 40_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 28_000 });
  });

  test('a snapshot that arrives while hidden is charged for a later sleep in the same hidden spell', () => {
    pageVisibilityChanged(false, at(0));
    const arrived = clockStamp(at(200, 40_000));
    pageVisibilityChanged(true, at(1_200, 50_000));
    expect(reading(arrived, at(1_200, 50_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 19_000 });
  });

  test('a snapshot that arrived before the sleep is charged for all of it', () => {
    const arrived = clockStamp(at(0));
    pageVisibilityChanged(false, at(1_000));
    pageVisibilityChanged(true, at(1_500, 40_000));
    expect(reading(arrived, at(1_500, 40_000))).toMatchObject({ phase: 'bank', turnRemainingMs: 0, timeBankRemainingMs: 48_500 });
  });

  test('two sleeps within one turn are both charged', () => {
    const arrived = clockStamp(at(0));
    pageVisibilityChanged(false, at(1_000));
    pageVisibilityChanged(true, at(1_500, 8_000));
    expect(reading(arrived, at(2_000, 8_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 20_000 });
    pageVisibilityChanged(false, at(3_000, 8_000));
    pageVisibilityChanged(true, at(3_500, 20_000));
    expect(reading(arrived, at(4_000, 20_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 6_000 });
  });

  test('a visible page that never sleeps counts running time only, whatever the time of day does', () => {
    const arrived = clockStamp(at(0));
    expect(reading(arrived, at(4_000, 600_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 26_000 });
    expect(reading(arrived, at(9_000, -600_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 21_000 });
  });

  test('a hidden page that stays awake counts running time only', () => {
    const arrived = clockStamp(at(0));
    pageVisibilityChanged(false, at(1_000));
    expect(reading(arrived, at(6_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 24_000 });
    pageVisibilityChanged(true, at(12_000));
    expect(reading(arrived, at(12_000))).toMatchObject({ phase: 'turn', turnRemainingMs: 18_000 });
  });
});

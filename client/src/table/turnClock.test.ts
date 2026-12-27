import type { TurnClock } from '@deadpan/shared';
import { describe, expect, test } from 'vitest';
import { clockReceivedAt, readClock, secondsLeft } from './turnClock';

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
  test('remembers when a clock was first seen, so a redraw or remount does not restart it', () => {
    const first = clock();
    expect(clockReceivedAt(first, 1_000)).toBe(1_000);
    expect(clockReceivedAt(first, 9_000)).toBe(1_000);
  });

  test('a new snapshot carries a new clock with its own arrival time, even when the values are equal', () => {
    const first = clock();
    const second = clock();
    clockReceivedAt(first, 1_000);
    expect(clockReceivedAt(second, 4_000)).toBe(4_000);
  });
});

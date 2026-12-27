import { describe, expect, test } from 'vitest';
import {
  chargedTimeBanks, timeBankAfterTurn, timeBankAtDeal, timeBankOf, timeBankOnTurn, turnBudgetMs, turnClockView,
} from './turnClock';

const TIMES = { turnTimeMs: 30_000, timeBankMs: 60_000 };

describe('time bank per player', () => {
  test('a player nobody has charged yet has a full time bank', () => {
    expect(timeBankOf({}, 'a', TIMES)).toBe(60_000);
    expect(timeBankOf({ a: 12_000 }, 'a', TIMES)).toBe(12_000);
    expect(timeBankOf({ a: 0 }, 'a', TIMES)).toBe(0);
  });

  test.each([
    [-5, 0], [61_000, 60_000], [Number.NaN, 60_000], [Number.POSITIVE_INFINITY, 60_000], ['12' as unknown as number, 60_000],
  ])('a saved value of %s is read as %i', (saved, expected) => {
    expect(timeBankOf({ a: saved }, 'a', TIMES)).toBe(expected);
  });

  test('provisional rules: the whole bank is available on a turn, and a deal does not refill it', () => {
    expect(timeBankOnTurn(42_000)).toBe(42_000);
    expect(timeBankAtDeal(42_000, TIMES)).toBe(42_000);
  });
});

describe('one turn', () => {
  test('the room waits for the turn time plus what is left of the time bank', () => {
    expect(turnBudgetMs(60_000, TIMES)).toBe(90_000);
    expect(turnBudgetMs(0, TIMES)).toBe(30_000);
  });

  test.each([
    [0, 60_000], [29_999, 60_000], [30_000, 60_000], [30_001, 59_999], [45_000, 45_000], [90_000, 0], [500_000, 0], [-10, 60_000],
  ])('acting after %i ms leaves a full bank with %i ms', (elapsed, left) => {
    expect(timeBankAfterTurn(60_000, elapsed, TIMES)).toBe(left);
  });

  test('a bank already partly used drains from where it was, never below zero', () => {
    expect(timeBankAfterTurn(10_000, 34_000, TIMES)).toBe(6_000);
    expect(timeBankAfterTurn(10_000, 41_000, TIMES)).toBe(0);
    expect(timeBankAfterTurn(0, 31_000, TIMES)).toBe(0);
  });

  test.each([
    [0, 30_000, 60_000], [12_500, 17_500, 60_000], [30_000, 0, 60_000], [50_000, 0, 40_000], [90_000, 0, 0], [95_000, 0, 0], [-1, 30_000, 60_000],
  ])('the view %i ms into a turn shows %i ms of turn time and %i ms of bank', (elapsed, turn, bank) => {
    expect(turnClockView(60_000, elapsed, TIMES)).toEqual({
      turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: turn, timeBankRemainingMs: bank,
    });
  });
});

describe('charging a finished turn', () => {
  test('returns a new map with only the acting player charged', () => {
    const banks = { b: 20_000 };
    const charged = chargedTimeBanks(banks, 'a', 40_000, TIMES);
    expect(charged).toEqual({ a: 50_000, b: 20_000 });
    expect(banks).toEqual({ b: 20_000 });
  });

  test('a turn that used no bank adds no entry', () => {
    const banks = {};
    expect(chargedTimeBanks(banks, 'a', 10_000, TIMES)).toBe(banks);
  });
});

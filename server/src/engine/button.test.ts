import { describe, expect, test } from 'vitest';
import { nextButtonSeat } from './button';

describe('nextButtonSeat', () => {
  test('the first hand starts on the lowest dealt-in seat', () => {
    expect(nextButtonSeat(null, [4, 2, 7])).toBe(2);
  });

  test('advances to the next dealt-in seat, skipping empty and away seats', () => {
    expect(nextButtonSeat(0, [0, 1, 2])).toBe(1);
    expect(nextButtonSeat(1, [0, 1, 5])).toBe(5);
    expect(nextButtonSeat(3, [0, 6, 8])).toBe(6);
  });

  test('wraps past the last seat to the lowest dealt-in seat', () => {
    expect(nextButtonSeat(2, [0, 1, 2])).toBe(0);
    expect(nextButtonSeat(8, [3, 5])).toBe(3);
  });

  test('moves on from a holder who is no longer dealt in', () => {
    // Seat 4 held the button and then busted or went away.
    expect(nextButtonSeat(4, [1, 6, 7])).toBe(6);
    expect(nextButtonSeat(7, [1, 6])).toBe(1);
  });

  test('a new player between the button and the next seat gets it first', () => {
    expect(nextButtonSeat(2, [0, 2, 3, 5])).toBe(3);
  });

  test('does not depend on the order the seats are listed in', () => {
    expect(nextButtonSeat(5, [8, 0, 6, 5])).toBe(6);
  });

  test('a lone dealt-in seat keeps the button and no seats means no button', () => {
    expect(nextButtonSeat(3, [3])).toBe(3);
    expect(nextButtonSeat(3, [])).toBeNull();
    expect(nextButtonSeat(null, [])).toBeNull();
  });
});

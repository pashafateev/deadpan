import { describe, expect, test } from 'vitest';
import {
  MAX_TIME_BANK_MS, MAX_TURN_TIME_MS, MIN_STARTING_STACK_BIG_BLINDS, validateTableSettings, type TableSettings,
} from '@deadpan/shared';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

const valid: TableSettings = {
  smallBlind: 25, bigBlind: 50, startingStack: 5000, maxSeats: 6, turnTimeMs: 20_000, timeBankMs: 0,
};
const problems = (patch: Record<string, unknown>) => validateTableSettings({ ...valid, ...patch });

describe('DEFAULT_TABLE_SETTINGS', () => {
  test('are the launch rules: 5/10 blinds, 1,000 chips, nine seats', () => {
    expect(DEFAULT_TABLE_SETTINGS).toMatchObject({ smallBlind: 5, bigBlind: 10, startingStack: 1000, maxSeats: 9 });
  });

  test('pass validation and cannot be changed at runtime', () => {
    expect(validateTableSettings(DEFAULT_TABLE_SETTINGS)).toEqual([]);
    expect(Object.isFrozen(DEFAULT_TABLE_SETTINGS)).toBe(true);
  });
});

describe('validateTableSettings', () => {
  test('accepts valid settings, including a JSON round trip', () => {
    expect(validateTableSettings(valid)).toEqual([]);
    expect(validateTableSettings(JSON.parse(JSON.stringify(valid)))).toEqual([]);
  });

  test.each([null, undefined, 'settings', 7, []])('rejects a non-object: %j', (value) => {
    expect(validateTableSettings(value)).toEqual(['Table settings must be an object.']);
  });

  test.each(['smallBlind', 'bigBlind', 'startingStack', 'maxSeats', 'turnTimeMs', 'timeBankMs'])(
    'requires %s to be a whole number',
    (field) => {
      for (const bad of [undefined, null, '10', 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(problems({ [field]: bad }).some((problem) => problem.startsWith(field))).toBe(true);
      }
    },
  );

  test('blinds are positive and the big blind is above the small blind', () => {
    expect(problems({ smallBlind: 0 })).toEqual(['smallBlind must be at least 1.']);
    expect(problems({ smallBlind: 50 })).toEqual(['bigBlind must be above smallBlind.']);
    expect(problems({ smallBlind: 60 })).toEqual(['bigBlind must be above smallBlind.']);
    expect(problems({ smallBlind: 49 })).toEqual([]);
  });

  test('the starting stack covers a minimum number of big blinds', () => {
    const minimum = valid.bigBlind * MIN_STARTING_STACK_BIG_BLINDS;
    expect(problems({ startingStack: minimum })).toEqual([]);
    expect(problems({ startingStack: minimum - 1 })).toEqual([
      `startingStack must be at least ${MIN_STARTING_STACK_BIG_BLINDS} big blinds (${minimum}).`,
    ]);
  });

  test('the table seats two to nine players', () => {
    expect(problems({ maxSeats: 2 })).toEqual([]);
    expect(problems({ maxSeats: 9 })).toEqual([]);
    expect(problems({ maxSeats: 1 })).toEqual(['maxSeats must be between 2 and 9.']);
    expect(problems({ maxSeats: 10 })).toEqual(['maxSeats must be between 2 and 9.']);
  });

  test('a turn needs some time; the time bank may be empty', () => {
    expect(problems({ turnTimeMs: 0 })).toEqual(['turnTimeMs must be at least 1.']);
    expect(problems({ timeBankMs: 0 })).toEqual([]);
    expect(problems({ timeBankMs: -1 })).toEqual(['timeBankMs must be at least 0.']);
  });

  test('turn time and time bank have maximums, far below what a timer can hold', () => {
    expect(problems({ turnTimeMs: MAX_TURN_TIME_MS, timeBankMs: MAX_TIME_BANK_MS })).toEqual([]);
    expect(problems({ turnTimeMs: MAX_TURN_TIME_MS + 1 })).toEqual([`turnTimeMs must be at most ${MAX_TURN_TIME_MS}.`]);
    expect(problems({ timeBankMs: MAX_TIME_BANK_MS + 1 })).toEqual([`timeBankMs must be at most ${MAX_TIME_BANK_MS}.`]);
    expect(problems({ turnTimeMs: 3_000_000_000 })).toHaveLength(1);
    expect(MAX_TURN_TIME_MS + MAX_TIME_BANK_MS).toBeLessThan(2 ** 31 - 1);
  });

  test('reports every problem together', () => {
    expect(problems({ smallBlind: 50, bigBlind: 50, startingStack: 100 })).toEqual([
      'bigBlind must be above smallBlind.',
      `startingStack must be at least ${MIN_STARTING_STACK_BIG_BLINDS} big blinds (${50 * MIN_STARTING_STACK_BIG_BLINDS}).`,
    ]);
    expect(problems({ smallBlind: 0, maxSeats: 12, timeBankMs: -5 })).toHaveLength(3);
  });
});

import { describe, expect, it } from 'vitest';
import { blindLevelLabel } from './blindLevel';

describe('blindLevelLabel', () => {
  it('formats small and big blinds', () => {
    expect(blindLevelLabel({ small: 10, big: 20 })).toBe('10/20');
  });

  it('adds a positive ante', () => {
    expect(blindLevelLabel({ small: 10, big: 20, ante: 2 })).toBe('10/20 (ante 2)');
  });

  it('omits a zero ante', () => {
    expect(blindLevelLabel({ small: 10, big: 20, ante: 0 })).toBe('10/20');
  });

  it('rejects a big blind below the small blind', () => {
    expect(() => blindLevelLabel({ small: 20, big: 10 })).toThrow(RangeError);
  });
});

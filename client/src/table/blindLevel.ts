export interface BlindLevel {
  small: number;
  big: number;
  ante?: number;
}

/** Short label for a blind level, such as "10/20" or "10/20 (ante 2)". */
export function blindLevelLabel({ small, big, ante }: BlindLevel): string {
  if (!Number.isInteger(small) || !Number.isInteger(big) || small <= 0 || big < small) {
    throw new RangeError(`Invalid blind level ${small}/${big}`);
  }
  const base = `${small}/${big}`;
  return ante && ante > 0 ? `${base} (ante ${ante})` : base;
}

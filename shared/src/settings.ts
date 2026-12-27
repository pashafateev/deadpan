/**
 * The rules one night is played under. The table room only reads the settings
 * it is given; the defaults live in `server/src/tableSettings.ts`. Rebuy
 * settings arrive with #18.
 */
export interface TableSettings {
  smallBlind: number;
  bigBlind: number;
  /** Chips each player sits down with. */
  startingStack: number;
  /** Seats at the table, 2 to 9. */
  maxSeats: number;
  /** Time to act on one turn before the time bank starts. */
  turnTimeMs: number;
  /** Extra time each player can draw on across the night; it does not refill. */
  timeBankMs: number;
}

export const MIN_TABLE_SEATS = 2;
export const MAX_TABLE_SEATS = 9;
/** A starting stack below this many big blinds is all-in-or-fold from the first hand. */
export const MIN_STARTING_STACK_BIG_BLINDS = 10;

/** Ten minutes: longer than any turn should take, and far below the longest delay a timer can hold. */
export const MAX_TURN_TIME_MS = 10 * 60_000;
/** One hour of extra time per player for a night. */
export const MAX_TIME_BANK_MS = 60 * 60_000;

const MAXIMUMS: Partial<Record<keyof TableSettings, number>> = {
  turnTimeMs: MAX_TURN_TIME_MS, timeBankMs: MAX_TIME_BANK_MS,
};

const MINIMUMS: Record<keyof TableSettings, number> = {
  smallBlind: 1, bigBlind: 1, startingStack: 1, maxSeats: MIN_TABLE_SEATS, turnTimeMs: 1, timeBankMs: 0,
};

/**
 * Lists every problem with a settings object; an empty list means it is valid.
 * Takes `unknown` so it can check stored JSON and form input as well as typed
 * values. Pure, so the server and the future setup screen (#17) share it.
 */
export function validateTableSettings(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ['Table settings must be an object.'];
  }
  const fields = value as Record<string, unknown>;
  const problems: string[] = [];
  const read = (name: keyof TableSettings): number | null => {
    const field = fields[name];
    if (typeof field !== 'number' || !Number.isSafeInteger(field)) {
      problems.push(`${name} must be a whole number.`);
      return null;
    }
    if (name !== 'maxSeats' && field < MINIMUMS[name]) {
      problems.push(`${name} must be at least ${MINIMUMS[name]}.`);
      return null;
    }
    const maximum = MAXIMUMS[name];
    if (maximum !== undefined && field > maximum) {
      problems.push(`${name} must be at most ${maximum}.`);
      return null;
    }
    return field;
  };
  const smallBlind = read('smallBlind');
  const bigBlind = read('bigBlind');
  const startingStack = read('startingStack');
  const maxSeats = read('maxSeats');
  read('turnTimeMs');
  read('timeBankMs');
  if (smallBlind !== null && bigBlind !== null && bigBlind <= smallBlind) {
    problems.push('bigBlind must be above smallBlind.');
  }
  if (bigBlind !== null && startingStack !== null && startingStack < bigBlind * MIN_STARTING_STACK_BIG_BLINDS) {
    problems.push(
      `startingStack must be at least ${MIN_STARTING_STACK_BIG_BLINDS} big blinds (${bigBlind * MIN_STARTING_STACK_BIG_BLINDS}).`,
    );
  }
  if (maxSeats !== null && (maxSeats < MIN_TABLE_SEATS || maxSeats > MAX_TABLE_SEATS)) {
    problems.push(`maxSeats must be between ${MIN_TABLE_SEATS} and ${MAX_TABLE_SEATS}.`);
  }
  return problems;
}

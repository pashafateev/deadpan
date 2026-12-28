import type { TableSettings } from '@deadpan/shared';

/**
 * The rules every night uses at launch. These are game rules, changed by pull
 * request, not environment variables. They are copied into the night as it
 * opens (`nights.settings_json`), and the table room reads the night's copy (#10).
 */
export const DEFAULT_TABLE_SETTINGS: Readonly<TableSettings> = Object.freeze({
  smallBlind: 5,
  bigBlind: 10,
  startingStack: 1000,
  maxSeats: 9,
  // Provisional (docs/decisions.md): the turn clock (server/src/turnClock.ts) reads these two.
  turnTimeMs: 30_000,
  timeBankMs: 60_000,
});

/**
 * A night ends once this long passes with no hand finished (#10): three
 * hours. Measured from the end of the night's last hand, or from its start if
 * it has none. `NIGHT_IDLE_SECONDS` shortens it in development only.
 */
export const NIGHT_IDLE_MS = 3 * 60 * 60_000;

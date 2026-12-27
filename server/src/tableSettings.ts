import type { TableSettings } from '@deadpan/shared';

/**
 * The rules every night uses at launch. These are game rules, changed by pull
 * request, not environment variables. When nights exist (#10) they are copied
 * into the night as it opens, and the table room reads the night's copy.
 */
export const DEFAULT_TABLE_SETTINGS: Readonly<TableSettings> = Object.freeze({
  smallBlind: 5,
  bigBlind: 10,
  startingStack: 1000,
  maxSeats: 9,
  // PLACEHOLDER: timer lengths are still a deferred decision (docs/decisions.md).
  // Nothing reads these two values until turn timers are built.
  turnTimeMs: 30_000,
  timeBankMs: 60_000,
});

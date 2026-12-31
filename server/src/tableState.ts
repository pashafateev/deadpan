import type { DatabaseSync } from 'node:sqlite';
import { SEAT_MODE_REASONS, STREETS, validateTableSettings } from '@deadpan/shared';
import type { TableSettings } from '@deadpan/shared';
import type { EngineSave } from './engine/adapter';
import type { SeatModes } from './seatModes';
import type { TimeBanks } from './turnClock';

/** Raise this when the document's shape changes; an unknown version is set aside, not guessed at. */
export const TABLE_STATE_VERSION = 1;

/**
 * The live table as one JSON document, the single row of `table_state` (#9).
 * It holds what cannot be worked out again: who owns each seat is read from
 * the engine save, per-player views are rebuilt, and who is connected is not
 * saved at all.
 */
export interface TableStateDocument {
  version: typeof TABLE_STATE_VERSION;
  /** The table revision; a restored room continues from it. */
  seq: number;
  /**
   * Every chip at the table when this was written: stacks, bets, pots and
   * benched players. Checked against the engine save on restore, so a document
   * whose amounts were altered is not played on.
   */
  chips: number;
  /** The settings the table was playing under when this was written. */
  settings: TableSettings;
  /** The rules adapter's state: the library's snapshot (hands, deck, pots), benched away players, the button. */
  engine: EngineSave;
  /** Only seats that are not `playing`, keyed by player id. */
  seatModes: SeatModes;
  /**
   * Time bank left per player id, as it stood when the turn in progress began:
   * what that turn has drawn so far is not charged, so a restart refunds it.
   */
  timeBanks: TimeBanks;
  /** The night this table belongs to (#10). A room only saves a table while a night is open, so never null in a saved one. */
  nightId: string | null;
  /** Seam for pre-actions: queued actions keyed by player id. Always empty until they exist. */
  preActions: Record<string, never>;
}

/** A saved table that cannot be restored. The message says why, for the log and the set-aside row. */
export class RejectedTableState extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RejectedTableState';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isSeat = (value: unknown) => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

/**
 * Reads a stored document, or throws `RejectedTableState`. This checks the
 * envelope and everything this project owns. The library's snapshot has no
 * validator of its own, so its contents are checked by restoring it: see the
 * `restore` option of `TableRoom`.
 */
export function parseTableState(text: string): TableStateDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RejectedTableState('The saved table is not valid JSON.');
  }
  if (!isRecord(value)) throw new RejectedTableState('The saved table is not a JSON object.');
  if (value.version !== TABLE_STATE_VERSION) {
    throw new RejectedTableState(`The saved table has version ${JSON.stringify(value.version)}; this server reads version ${TABLE_STATE_VERSION}.`);
  }
  const problems: string[] = [];
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0) problems.push('seq must be a whole number, zero or more.');
  if (!Number.isSafeInteger(value.chips) || (value.chips as number) < 0) problems.push('chips must be a whole number, zero or more.');
  problems.push(...validateTableSettings(value.settings).map((problem) => `settings: ${problem}`));

  const engine = value.engine;
  if (!isRecord(engine)) problems.push('engine must be an object.');
  else {
    if (!isRecord(engine.engine) || !Array.isArray(engine.engine.players)) problems.push('engine.engine must be the rules library\'s snapshot.');
    if (!Array.isArray(engine.benched) || !engine.benched.every(isRecord)) problems.push('engine.benched must be a list of players.');
    if (!isSeat(engine.smallBlindSeat)) problems.push('engine.smallBlindSeat must be a seat or null.');
    if (engine.lastBettingStreet !== null && !STREETS.includes(engine.lastBettingStreet as never)) {
      problems.push('engine.lastBettingStreet must be a street or null.');
    }
  }

  if (!isRecord(value.seatModes)) problems.push('seatModes must be an object.');
  else {
    for (const [id, state] of Object.entries(value.seatModes)) {
      const valid = isRecord(state) && (state.mode === 'away' || state.mode === 'auto-fold')
        && SEAT_MODE_REASONS.includes(state.reason as never);
      if (!valid) problems.push(`seatModes.${id} must be an away or auto-fold mode with a reason.`);
    }
  }
  if (!isRecord(value.timeBanks)) problems.push('timeBanks must be an object.');
  else if (!Object.values(value.timeBanks).every((bank) => typeof bank === 'number' && Number.isFinite(bank))) {
    problems.push('timeBanks must hold numbers.');
  }
  if (value.nightId !== null && typeof value.nightId !== 'string') problems.push('nightId must be a string or null.');
  if (!isRecord(value.preActions)) problems.push('preActions must be an object.');

  if (problems.length > 0) throw new RejectedTableState(`The saved table is malformed: ${problems.join(' ')}`);
  return value as unknown as TableStateDocument;
}

/** Writes the one row. Synchronous: when this returns the document is in the database. */
export function saveTableState(db: DatabaseSync, document: TableStateDocument, now = Date.now()): void {
  writeTableState(db, document.seq, JSON.stringify(document), now);
}

/** As `saveTableState`, for a caller that already holds the document's JSON. */
export function writeTableState(db: DatabaseSync, seq: number, text: string, now = Date.now()): void {
  db.prepare(`INSERT INTO table_state (id, seq, state_json, updated_at) VALUES (1, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, state_json = excluded.state_json, updated_at = excluded.updated_at`)
    .run(seq, text, now);
}

/** The stored document's text, unparsed, or null when no table has been saved. */
export function readTableState(db: DatabaseSync): string | null {
  const row = db.prepare('SELECT state_json FROM table_state WHERE id = 1').get() as { state_json: string } | undefined;
  return row ? row.state_json : null;
}

/**
 * Moves the saved row to `table_state_rejected` with the reason it could not
 * be restored, so the next start finds nothing to restore and the document is
 * still there for a person to look at or repair.
 */
export function setAsideTableState(db: DatabaseSync, reason: string, now = Date.now()): void {
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO table_state_rejected (seq, state_json, reason, saved_at, rejected_at)
      SELECT seq, state_json, ?, updated_at, ? FROM table_state WHERE id = 1`).run(reason, now);
    db.exec('DELETE FROM table_state WHERE id = 1');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validateTableSettings, type TableSettings } from '@deadpan/shared';
import { inTransaction } from './db';

/**
 * A game night (#10, docs/decisions.md). It opens when someone sits down at a
 * table with no open night and ends once `idleMs` pass with no play: no hand
 * dealt, no move made in a hand, no hand finished.
 * At most one night is open: the row of `nights` whose `ended_at` is null.
 *
 * The books are kept as the night goes: `buy_ins` gets a row when a player
 * first sits, and `night_results` holds every player's stack as of the last
 * finished hand. So between hands, the buy-ins and the results of a night add
 * up to the same number, and ending a night records nothing new.
 */
export interface Night {
  id: string;
  /** Time of day, epoch milliseconds, like every time in this file. */
  startedAt: number;
  /** When the last finished hand ended; null until one has. */
  lastHandEndedAt: number | null;
  /** When a hand was last dealt or moved on; null until one has. A night does not run out under a hand that is being played. */
  lastActivityAt: number | null;
  handsPlayed: number;
  /** The rules this night is played under, copied from the defaults as it opened; null if the stored copy is unusable. */
  settings: TableSettings | null;
}

/**
 * Time for nights: the time of day, because it is saved and compared after a
 * restart, and a repeating check. Replaceable so tests run on fake time.
 */
export interface NightClock {
  now(): number;
  /** Calls `tick` every `intervalMs` until the returned function is called. Must not keep the process alive. */
  every(tick: () => void, intervalMs: number): () => void;
}

export const systemNightClock: NightClock = {
  now: () => Date.now(),
  every: (tick, intervalMs) => {
    const interval = setInterval(tick, intervalMs);
    interval.unref();
    return () => clearInterval(interval);
  },
};

/** How often a running server looks for a night whose idle window has run out. */
export const NIGHT_CHECK_INTERVAL_MS = 60_000;

interface NightRow {
  id: string;
  started_at: number;
  last_hand_ended_at: number | null;
  last_activity_at: number | null;
  hands_played: number;
  settings_json: string;
}

function settingsFrom(text: string): TableSettings | null {
  try {
    const value: unknown = JSON.parse(text);
    return validateTableSettings(value).length === 0 ? value as TableSettings : null;
  } catch {
    return null;
  }
}

/** The open night, or null. Were there ever two, the newest is the open one. */
export function openNight(db: DatabaseSync): Night | null {
  const row = db.prepare(`SELECT id, started_at, last_hand_ended_at, last_activity_at, hands_played, settings_json FROM nights
    WHERE ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1`).get() as NightRow | undefined;
  return row ? {
    id: row.id, startedAt: row.started_at, lastHandEndedAt: row.last_hand_ended_at, lastActivityAt: row.last_activity_at, handsPlayed: row.hands_played,
    settings: settingsFrom(row.settings_json),
  } : null;
}

export function startNight(db: DatabaseSync, settings: TableSettings, now: number): Night {
  const id = randomUUID();
  db.prepare('INSERT INTO nights (id, started_at, settings_json) VALUES (?, ?, ?)').run(id, now, JSON.stringify(settings));
  return { id, startedAt: now, lastHandEndedAt: null, lastActivityAt: null, handsPlayed: 0, settings: { ...settings } };
}

/** A night as far as its idle window goes. */
export type NightActivity = Pick<Night, 'startedAt' | 'lastHandEndedAt' | 'lastActivityAt'>;

/**
 * The idle window runs from the last sign of play: the latest of the night's
 * start, the last deal or move in a hand, and the end of the last hand.
 */
export function nightExpired(night: NightActivity, now: number, idleMs: number): boolean {
  return now - Math.max(night.startedAt, night.lastHandEndedAt ?? 0, night.lastActivityAt ?? 0) >= idleMs;
}

/** Notes that a hand was dealt or moved on. Call inside the transaction that saves the table. */
export function recordActivity(db: DatabaseSync, nightId: string, at: number): void {
  db.prepare('UPDATE nights SET last_activity_at = ? WHERE id = ?').run(at, nightId);
}

/**
 * Hands that finished and are not in the database yet: how many, when the
 * last one ended, and each player's stack as it ended (player id to chips).
 */
export interface FinishedHands {
  hands: number;
  endedAt: number;
  stacks: Record<string, number>;
}

/** Writes finished hands to the night. Call inside a transaction with whatever must agree with it. */
export function recordHands(db: DatabaseSync, nightId: string, finished: FinishedHands): void {
  db.prepare('UPDATE nights SET hands_played = hands_played + ?, last_hand_ended_at = ? WHERE id = ?')
    .run(finished.hands, finished.endedAt, nightId);
  const upsert = db.prepare(`INSERT INTO night_results (night_id, player_id, stack) VALUES (?, ?, ?)
    ON CONFLICT (night_id, player_id) DO UPDATE SET stack = excluded.stack`);
  for (const [playerId, stack] of Object.entries(finished.stacks)) upsert.run(nightId, playerId, stack);
}

/**
 * Ends a night, with the saved table, in one transaction. `ended_at` is the
 * end of its last hand, so a night that is closed days later still ends when
 * play did. A night in which no hand finished is deleted, buy-ins and all.
 * `finished` are hands the caller has not managed to record yet.
 */
export function endNight(db: DatabaseSync, nightId: string, finished: FinishedHands | null = null): void {
  inTransaction(db, () => {
    if (finished) recordHands(db, nightId, finished);
    db.prepare('UPDATE nights SET ended_at = last_hand_ended_at WHERE id = ? AND hands_played > 0').run(nightId);
    db.prepare('DELETE FROM nights WHERE id = ? AND hands_played = 0').run(nightId);
    db.exec('DELETE FROM table_state WHERE id = 1');
  });
}

/**
 * The startup check: ends the open night if its idle window ran out while the
 * server was stopped, or if its settings cannot be read. A hand that was in
 * progress goes with the saved table; results stand as of the last finished hand.
 * Returns the night it ended, or null.
 */
export function endExpiredNight(db: DatabaseSync, now: number, idleMs: number): Night | null {
  const night = openNight(db);
  if (!night) return null;
  if (night.settings !== null && !nightExpired(night, now, idleMs)) return null;
  if (night.settings === null) console.error(`Night ${night.id} has settings that cannot be read, so it is ended.`);
  endNight(db, night.id);
  return night;
}

/** The player's stack in this night as of the last finished hand; null if they have not sat down in it. */
export function nightStack(db: DatabaseSync, nightId: string, playerId: string): number | null {
  const row = db.prepare('SELECT stack FROM night_results WHERE night_id = ? AND player_id = ?')
    .get(nightId, playerId) as { stack: number } | undefined;
  return row ? row.stack : null;
}

/**
 * A player sits down. The first time in a night they buy in for `buyIn`
 * chips: one `buy_ins` row and their first result. After that they get the
 * stack the night holds for them and no chips are added. Returns the stack to
 * sit with. Call inside a transaction.
 */
export function takeSeat(db: DatabaseSync, nightId: string, playerId: string, buyIn: number, now: number): number {
  const held = nightStack(db, nightId, playerId);
  if (held !== null) return held;
  db.prepare('INSERT INTO buy_ins (id, night_id, player_id, amount, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), nightId, playerId, buyIn, now);
  db.prepare('INSERT INTO night_results (night_id, player_id, stack) VALUES (?, ?, ?)').run(nightId, playerId, buyIn);
  return buyIn;
}

import type { TableSettings, TurnClock } from '@deadpan/shared';

type Times = Pick<TableSettings, 'turnTimeMs' | 'timeBankMs'>;

/** Time bank left in milliseconds, keyed by player id. A player without an entry has a full one. */
export type TimeBanks = Record<string, number>;

/**
 * Everything about turn clocks that is saved with the table (#9). Plain JSON.
 * It holds no clock time: after a restore the player to act gets a fresh turn
 * clock (`TableRoom.rearmTurnClock`), so `running` is a record of who was on
 * the clock, and only `timeBanks` is read back.
 */
export interface TurnClockState {
  timeBanks: TimeBanks;
  running: { playerId: string; seat: number } | null;
}

/**
 * Supplies time to the room, so tests can run on fake time. `now` is in
 * milliseconds from any fixed origin; `schedule` calls `fire` once after
 * `delayMs` unless the returned function is called first.
 */
export interface TurnTimer {
  now(): number;
  schedule(fire: () => void, delayMs: number): () => void;
}

/** Node fires a `setTimeout` longer than this after one millisecond instead. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * A delay any timer can hold: whole, not negative, and no longer than
 * `MAX_TIMER_DELAY_MS`. A deadline further off than that is reached in
 * pieces: the room re-arms for the remainder when a timer fires early.
 */
export function timerDelayMs(delayMs: number): number {
  if (Number.isNaN(delayMs)) return 0;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, Math.ceil(delayMs)));
}

export const systemTurnTimer: TurnTimer = {
  // Monotonic: a wall-clock correction must not lengthen or cut short a turn.
  now: () => performance.now(),
  schedule: (fire, delayMs) => {
    const timeout = setTimeout(fire, timerDelayMs(delayMs));
    timeout.unref();
    return () => clearTimeout(timeout);
  },
};

export function timeBankOf(banks: TimeBanks, playerId: string, times: Times): number {
  const saved = banks[playerId];
  if (typeof saved !== 'number' || !Number.isFinite(saved)) return times.timeBankMs;
  return Math.min(times.timeBankMs, Math.max(0, saved));
}

/**
 * Provisional (docs/decisions.md): the time bank starts by itself when the
 * turn time runs out, so all of it is available on every turn. If it should
 * need a tap instead, return 0 here until the player has asked for it.
 */
export function timeBankOnTurn(bankMs: number): number {
  return bankMs;
}

/**
 * Provisional (docs/decisions.md): one time bank per player for the whole
 * night, so a deal changes nothing. To refill every hand, return
 * `times.timeBankMs`.
 */
export function timeBankAtDeal(bankMs: number, _times: Times): number {
  return bankMs;
}

/** How long the room waits on one turn before acting for the player. */
export function turnBudgetMs(bankMs: number, times: Times): number {
  return times.turnTimeMs + timeBankOnTurn(bankMs);
}

/** The time bank left after a turn that took `elapsedMs`: only time past the turn time is charged. */
export function timeBankAfterTurn(bankMs: number, elapsedMs: number, times: Times): number {
  const used = Math.min(timeBankOnTurn(bankMs), Math.max(0, elapsedMs - times.turnTimeMs));
  return bankMs - used;
}

/** The clock sent to clients, `elapsedMs` into a turn that began with `bankMs` in the bank. */
export function turnClockView(bankMs: number, elapsedMs: number, times: Times): TurnClock {
  return {
    turnTimeMs: times.turnTimeMs,
    timeBankFullMs: times.timeBankMs,
    turnRemainingMs: Math.min(times.turnTimeMs, Math.max(0, times.turnTimeMs - elapsedMs)),
    timeBankRemainingMs: timeBankAfterTurn(bankMs, elapsedMs, times),
  };
}

/** The time banks after `playerId` finished a turn of `elapsedMs`. Returns the same map when nothing was used. */
export function chargedTimeBanks(banks: TimeBanks, playerId: string, elapsedMs: number, times: Times): TimeBanks {
  const before = timeBankOf(banks, playerId, times);
  const after = timeBankAfterTurn(before, elapsedMs, times);
  return after === before ? banks : { ...banks, [playerId]: after };
}

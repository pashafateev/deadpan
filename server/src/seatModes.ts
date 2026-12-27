import type { SeatMode, SeatModeReason } from '@deadpan/shared';

/** One seat's mode and who set it. `reason` is null exactly when the mode is `playing`. */
export interface SeatModeState {
  mode: SeatMode;
  reason: SeatModeReason | null;
}

/**
 * Every seat mode at the table, keyed by player id. A player without an entry
 * is `playing`. Plain JSON, so #9 can save and restore it as it is.
 */
export type SeatModes = Record<string, SeatModeState>;

export const PLAYING: SeatModeState = Object.freeze({ mode: 'playing', reason: null });

export type SeatModeChange = { ok: true; state: SeatModeState } | { ok: false; message: string };

export function seatModeOf(modes: SeatModes, playerId: string): SeatModeState {
  return modes[playerId] ?? PLAYING;
}

/** `away` seats get no cards and post no blinds; `auto-fold` seats are dealt in. */
export function isDealtIn(state: SeatModeState): boolean {
  return state.mode !== 'away';
}

/** A player asks to sit out. */
export function sitOut(current: SeatModeState): SeatModeChange {
  if (current.mode !== 'playing') return { ok: false, message: 'You are already sitting out.' };
  return { ok: true, state: { mode: 'away', reason: 'self' } };
}

/** A player taps "I'm back". They can clear only what they or a timeout set. */
export function sitIn(current: SeatModeState): SeatModeChange {
  if (current.mode === 'playing') return { ok: false, message: 'You are already playing.' };
  if (current.reason === 'admin') return { ok: false, message: 'An admin set this; only an admin can change it.' };
  return { ok: true, state: PLAYING };
}

/** An admin may set any mode over any other (#19 will call this through the room). */
export function adminSetMode(mode: SeatMode): SeatModeState {
  return mode === 'playing' ? PLAYING : { mode, reason: 'admin' };
}

/** A missed turn sits a playing seat out. Modes already set, by anyone, are kept. */
export function modeAfterMissedTurn(current: SeatModeState): SeatModeState {
  return current.mode === 'playing' ? { mode: 'away', reason: 'timeout' } : current;
}

/** When a hand is dealt, a playing seat nobody is connected to is treated as a missed turn. */
export function modeAtDeal(current: SeatModeState, connected: boolean): SeatModeState {
  return connected ? current : modeAfterMissedTurn(current);
}

/**
 * Provisional (see docs/decisions.md): reconnecting alone changes nothing, so
 * the player taps "I'm back". To clear a timeout on reconnect instead, return
 * PLAYING here when `current.reason === 'timeout'`.
 */
export function modeAfterReconnect(current: SeatModeState): SeatModeState {
  return current;
}

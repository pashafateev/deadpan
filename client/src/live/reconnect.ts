import { CLOSE_CODES, type RequestErrorCode } from '@deadpan/shared';

export const BACKOFF_INITIAL_MS = 500;
export const BACKOFF_MAX_MS = 10_000;
/** A reconnect that survives this long counts as recovered, so the next loss starts the backoff over. */
export const STABLE_CONNECTION_MS = 5_000;
/**
 * How long a reconnect keeps retrying `player-in-use`. The server needs up to
 * 75s (two missed 25s pings) to notice our dead socket and free the seat;
 * after that the seat really is held by another tab.
 */
export const IN_USE_GIVE_UP_MS = 90_000;
/** A page hidden this long reconnects when it returns, since its socket may be dead without saying so. */
export const STALE_AFTER_HIDDEN_MS = 30_000;

/** Wait before reconnect attempt number `attempt` (0-based): 0.5s doubling to a 10s cap. */
export function backoffDelay(attempt: number): number {
  const exponent = Number.isInteger(attempt) && attempt > 0 ? Math.min(attempt, 30) : 0;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * 2 ** exponent);
}

export type StopReason = 'unauthorized' | 'night-over' | 'reload' | 'rejected';
/** What losing a connection means: try again, try again for a while, or stop. */
export type LossOutcome = 'retry' | 'in-use' | StopReason;

export function classifyLoss(loss: {
  closeCode?: number;
  errorCode?: RequestErrorCode | 'connection-error' | 'invalid-response';
}): LossOutcome {
  if (loss.errorCode === 'unauthorized' || loss.closeCode === CLOSE_CODES.unauthorized) return 'unauthorized';
  if (loss.errorCode === 'version-mismatch' || loss.closeCode === CLOSE_CODES.versionMismatch) return 'reload';
  if (loss.closeCode === CLOSE_CODES.nightOver) return 'night-over';
  if (loss.errorCode === 'player-in-use') return 'in-use';
  if (loss.errorCode !== undefined && loss.errorCode !== 'connection-error') return 'rejected';
  return 'retry';
}

export type ReconnectState =
  | { phase: 'idle' }
  /** A connection the user asked for; a failure is reported, not retried. */
  | { phase: 'manual' }
  | { phase: 'connected'; attempt: number }
  | { phase: 'waiting'; attempt: number; inUseWaitedMs: number }
  | { phase: 'attempting'; attempt: number; inUseWaitedMs: number }
  | { phase: 'stopped'; reason: StopReason };

export type ReconnectEvent =
  | { type: 'connect' }
  | { type: 'disconnect' }
  | { type: 'joined' }
  | { type: 'lost'; outcome: LossOutcome; uptimeMs: number }
  | { type: 'timer' }
  /** The page became visible or the network came back; `stale` means the open socket should not be trusted. */
  | { type: 'wake'; stale: boolean };

export type ReconnectEffect = { kind: 'none' } | { kind: 'open' } | { kind: 'schedule'; delayMs: number };

const NONE: ReconnectEffect = { kind: 'none' };
const OPEN: ReconnectEffect = { kind: 'open' };

function wait(attempt: number, inUseWaitedMs: number): { state: ReconnectState; effect: ReconnectEffect } {
  return { state: { phase: 'waiting', attempt, inUseWaitedMs }, effect: { kind: 'schedule', delayMs: backoffDelay(attempt) } };
}

/** Pure transition: the caller owns the socket and the timer and carries out the returned effect. */
export function reconnectStep(
  state: ReconnectState,
  event: ReconnectEvent,
): { state: ReconnectState; effect: ReconnectEffect } {
  switch (event.type) {
    case 'connect':
      return { state: { phase: 'manual' }, effect: OPEN };
    case 'disconnect':
      return { state: { phase: 'idle' }, effect: NONE };
    case 'joined':
      if (state.phase === 'manual') return { state: { phase: 'connected', attempt: 0 }, effect: NONE };
      if (state.phase === 'attempting') return { state: { phase: 'connected', attempt: state.attempt + 1 }, effect: NONE };
      return { state, effect: NONE };
    case 'timer':
      if (state.phase !== 'waiting') return { state, effect: NONE };
      return { state: { ...state, phase: 'attempting' }, effect: OPEN };
    case 'wake':
      if (state.phase === 'waiting') return { state: { ...state, phase: 'attempting' }, effect: OPEN };
      if (state.phase === 'connected' && event.stale) {
        return { state: { phase: 'attempting', attempt: 0, inUseWaitedMs: 0 }, effect: OPEN };
      }
      return { state, effect: NONE };
    case 'lost': {
      if (state.phase !== 'manual' && state.phase !== 'connected' && state.phase !== 'attempting') {
        return { state, effect: NONE };
      }
      const { outcome } = event;
      if (outcome !== 'retry' && outcome !== 'in-use') {
        if (state.phase === 'manual' && outcome === 'rejected') return { state: { phase: 'idle' }, effect: NONE };
        return { state: { phase: 'stopped', reason: outcome }, effect: NONE };
      }
      if (state.phase === 'manual') return { state: { phase: 'idle' }, effect: NONE };
      if (state.phase === 'connected') {
        return wait(event.uptimeMs >= STABLE_CONNECTION_MS ? 0 : state.attempt, 0);
      }
      if (outcome === 'retry') return wait(state.attempt + 1, 0);
      if (state.inUseWaitedMs >= IN_USE_GIVE_UP_MS) return { state: { phase: 'stopped', reason: 'rejected' }, effect: NONE };
      return wait(state.attempt + 1, state.inUseWaitedMs + backoffDelay(state.attempt + 1));
    }
  }
}

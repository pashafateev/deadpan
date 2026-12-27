import type { TurnClock } from '@deadpan/shared';
import { useEffect, useState } from 'react';

export interface ClockReading {
  /** `turn` while turn time is left, `bank` while the time bank drains, `out` when both are gone. */
  phase: 'turn' | 'bank' | 'out';
  /** Share left of whichever is draining, 0 to 1, for the ring. */
  fraction: number;
  turnRemainingMs: number;
  timeBankRemainingMs: number;
}

/** What a clock shows `elapsedMs` after it arrived. The server decides when time is up; this only draws it. */
export function readClock(clock: TurnClock, elapsedMs: number): ClockReading {
  const elapsed = Math.max(0, elapsedMs);
  const turnRemainingMs = Math.max(0, clock.turnRemainingMs - elapsed);
  if (turnRemainingMs > 0) {
    return {
      phase: 'turn', fraction: turnRemainingMs / clock.turnTimeMs, turnRemainingMs,
      timeBankRemainingMs: clock.timeBankRemainingMs,
    };
  }
  const timeBankRemainingMs = Math.max(0, clock.timeBankRemainingMs - (elapsed - clock.turnRemainingMs));
  if (timeBankRemainingMs === 0) return { phase: 'out', fraction: 0, turnRemainingMs: 0, timeBankRemainingMs: 0 };
  return { phase: 'bank', fraction: timeBankRemainingMs / clock.timeBankFullMs, turnRemainingMs: 0, timeBankRemainingMs };
}

/** Whole seconds, rounded up, so the label reaches 0 only when the time is gone. */
export function secondsLeft(ms: number): number {
  return Math.ceil(ms / 1000);
}

const received = new WeakMap<TurnClock, number>();

/**
 * When this clock arrived, by this device's own clock. A clock holds time
 * left, not a time of day, so the two devices' clocks never need to agree.
 * Kept per clock object: each snapshot brings a new one, and redrawing or
 * remounting a seat must not start the same one again from full.
 */
export function clockReceivedAt(clock: TurnClock, now = Date.now()): number {
  let at = received.get(clock);
  if (at === undefined) {
    at = now;
    received.set(clock, at);
  }
  return at;
}

const REDRAW_MS = 100;

/**
 * The clock's reading now, redrawn ten times a second. It is recomputed from
 * the arrival time on every redraw, so a phone that slept or a throttled tab
 * shows the right time as soon as it draws again. `Date.now()` is used only
 * for the difference between two readings on this device: unlike
 * `performance.now()`, it keeps counting while a phone sleeps.
 */
export function useClockReading(clock: TurnClock): ClockReading {
  const [, redraw] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => redraw((count) => count + 1), REDRAW_MS);
    return () => clearInterval(interval);
  }, [clock]);
  return readClock(clock, Date.now() - clockReceivedAt(clock));
}

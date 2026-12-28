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

/** A moment on this device: its monotonic clock, and the total time it has spent asleep so far. */
export interface ClockStamp {
  monotonic: number;
  sleptMs: number;
}

/** One reading of both of the device's clocks, taken when the page is hidden and again when it is shown. */
export interface DeviceClocks {
  monotonic: number;
  wall: number;
}

/** A hidden page whose two clocks disagree by less than this did not sleep. */
const SLEEP_GAP_MIN_MS = 1_000;

/**
 * How long the device slept while the page was hidden. The monotonic clock
 * stops during sleep on phones and the time of day does not, so the sleep is
 * the difference between the two. Only a hidden page is measured this way: a
 * change to the device's time of day while the table is on screen is ignored.
 */
export function sleepGapMs(hidden: DeviceClocks, shown: DeviceClocks): number {
  const gap = (shown.wall - hidden.wall) - (shown.monotonic - hidden.monotonic);
  return gap >= SLEEP_GAP_MIN_MS ? gap : 0;
}

/** Time passed between two stamps: by the monotonic clock, plus any sleep in between. */
export function elapsedSince(arrived: ClockStamp, now: ClockStamp): number {
  return Math.max(0, now.monotonic - arrived.monotonic) + Math.max(0, now.sleptMs - arrived.sleptMs);
}

let sleptMs = 0;
const deviceClocks = (): DeviceClocks => ({ monotonic: performance.now(), wall: Date.now() });
/** Set while the page is hidden. A page can load hidden, and sleep before it is first shown. */
let hiddenAt: DeviceClocks | null =
  typeof document !== 'undefined' && document.visibilityState === 'hidden' ? deviceClocks() : null;

/**
 * Adds to the total any sleep since the page was hidden, and measures from
 * here on. A hidden page can wake and be sent a snapshot before it is shown:
 * that snapshot must be charged only for sleep that comes after it.
 */
function countSleepSoFar(clocks: DeviceClocks): void {
  if (!hiddenAt) return;
  const slept = sleepGapMs(hiddenAt, clocks);
  if (slept === 0) return;
  sleptMs += slept;
  hiddenAt = clocks;
}

/** Keeps the sleep total up to date. Exported for tests; the page calls it through `visibilitychange`. */
export function pageVisibilityChanged(visible: boolean, clocks = deviceClocks()): void {
  if (!visible) {
    hiddenAt ??= clocks;
  } else {
    countSleepSoFar(clocks);
    hiddenAt = null;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => pageVisibilityChanged(document.visibilityState === 'visible'));
}

/** This moment, with the sleep total brought up to date first when the page is hidden. */
export function clockStamp(clocks = deviceClocks()): ClockStamp {
  countSleepSoFar(clocks);
  return { monotonic: clocks.monotonic, sleptMs };
}

const received = new WeakMap<TurnClock, ClockStamp>();

/**
 * When this clock arrived, on this device. A clock holds time left, not a
 * time of day, so the device's clock never needs to agree with the server's.
 * Kept per clock object: each snapshot brings a new one, and redrawing or
 * remounting a seat must not start the same one again from full.
 */
export function clockReceivedAt(clock: TurnClock, now = clockStamp()): ClockStamp {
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
 * the arrival stamp on every redraw, so a throttled tab or a phone that slept
 * shows the right time as soon as it draws again. Elapsed time comes from the
 * monotonic clock, so changing the device's time mid-turn does nothing.
 */
export function useClockReading(clock: TurnClock): ClockReading {
  const [, redraw] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => redraw((count) => count + 1), REDRAW_MS);
    return () => clearInterval(interval);
  }, [clock]);
  return readClock(clock, elapsedSince(clockReceivedAt(clock), clockStamp()));
}

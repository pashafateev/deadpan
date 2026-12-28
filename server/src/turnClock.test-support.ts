import type { NightClock } from './nights';
import type { TurnTimer } from './turnClock';

interface Scheduled { at: number; fire: () => void; cancelled: boolean; fired: boolean; night?: true }

/** The time of day a fake clock starts at, unless told otherwise: 2026-01-01T00:00:00Z. */
export const FAKE_EPOCH_MS = 1_767_225_600_000;

/**
 * Fake time for the room: nothing happens until a test calls `advance`. One
 * time line drives both the turn clock (`timer`) and the night clock
 * (`clock`); `wallStart` is the time of day at the start, so a table started
 * again after downtime can begin later than the one it replaces.
 */
export function fakeTurnTimer(wallStart = FAKE_EPOCH_MS) {
  let now = 0;
  const scheduled: Scheduled[] = [];
  const clock: NightClock = {
    now: () => wallStart + now,
    every: (tick, intervalMs) => {
      let stopped = false;
      const arm = () => {
        const entry: Scheduled = { at: now + intervalMs, cancelled: false, fired: false, night: true, fire: () => { if (!stopped) arm(); tick(); } };
        scheduled.push(entry);
        cancel = () => { entry.cancelled = true; };
      };
      let cancel = () => {};
      arm();
      return () => { if (!stopped) { stopped = true; cancel(); } };
    },
  };
  const timer: TurnTimer = {
    now: () => now,
    schedule: (fire, delayMs) => {
      const entry = { at: now + delayMs, fire, cancelled: false, fired: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
  const due = (until: number) => scheduled
    .filter((entry) => !entry.cancelled && !entry.fired && entry.at <= until)
    .sort((a, b) => a.at - b.at)[0];
  return {
    timer,
    clock,
    /** The time of day now. */
    wallNow: () => wallStart + now,
    /** Moves time forward, firing each live timer at its own moment on the way. */
    advance(ms: number) {
      const until = now + ms;
      for (let next = due(until); next; next = due(until)) {
        now = next.at;
        next.fired = true;
        next.fire();
      }
      now = until;
    },
    /** Moves time without firing anything, as when the scheduler is late. */
    skip(ms: number) { now += ms; },
    /** Turn-clock timers that are armed and would still fire. */
    live: () => scheduled.filter((entry) => !entry.cancelled && !entry.fired && !entry.night),
    /** The repeating night check, while it is armed: one entry, or none. */
    nightChecks: () => scheduled.filter((entry) => !entry.cancelled && !entry.fired && entry.night),
    /** Calls every callback that was ever scheduled, cancelled or not, as a scheduler that ignored a cancel would. */
    fireEverything() {
      for (const entry of [...scheduled]) {
        entry.fired = true;
        entry.fire();
      }
    },
    /** Fires the live timer now, whatever its due time, as a scheduler that runs early would. */
    fireEarly() {
      const [entry] = this.live();
      entry!.fired = true;
      entry!.fire();
    },
  };
}

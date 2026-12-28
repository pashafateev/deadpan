import type { TurnTimer } from './turnClock';

interface Scheduled { at: number; fire: () => void; cancelled: boolean; fired: boolean }

/** Fake time for the room's turn clock: nothing happens until a test calls `advance`. */
export function fakeTurnTimer() {
  let now = 0;
  const scheduled: Scheduled[] = [];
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
    /** Timers that are armed and would still fire. */
    live: () => scheduled.filter((entry) => !entry.cancelled && !entry.fired),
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

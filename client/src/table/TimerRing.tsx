import type { TurnClock } from '@deadpan/shared';
import styles from './TimerRing.module.css';
import { secondsLeft, useClockReading } from './turnClock';

/** A ring around the avatar that drains with the turn time, then again, in another colour, with the time bank. */
export function TimerRing({ clock }: { clock: TurnClock }) {
  const { phase, fraction } = useClockReading(clock);
  return (
    <svg className={styles.ring} viewBox="0 0 100 100" data-phase={phase} aria-hidden>
      <circle className={styles.track} cx="50" cy="50" r="46" />
      <circle
        className={styles.progress}
        cx="50"
        cy="50"
        r="46"
        pathLength={1}
        strokeDasharray={1}
        strokeDashoffset={1 - fraction}
      />
    </svg>
  );
}

/**
 * The acting player's time bank. It starts by itself when the turn time runs
 * out, so this is a readout, not a button. Placeholder styling.
 */
export function TimeBank({ clock }: { clock: TurnClock }) {
  const { phase, timeBankRemainingMs } = useClockReading(clock);
  const seconds = secondsLeft(timeBankRemainingMs);
  return (
    <span
      className={styles.timeBank}
      data-running={phase !== 'turn'}
      role="timer"
      aria-label={`Time bank: ${seconds} seconds left${phase === 'turn' ? '' : ', running'}`}
    >
      Bank {seconds}s
    </span>
  );
}

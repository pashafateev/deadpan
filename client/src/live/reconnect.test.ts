import { CLOSE_CODES } from '@deadpan/shared';
import { describe, expect, test } from 'vitest';
import {
  backoffDelay, classifyLoss, GIVE_UP_HIDDEN_MS, GIVE_UP_MS, IN_USE_GIVE_UP_MS, reconnectStep,
  STABLE_CONNECTION_MS, STALLED_ATTEMPT_MS,
  type ReconnectEvent, type ReconnectState,
} from './reconnect';

const run = (state: ReconnectState, ...events: ReconnectEvent[]) =>
  events.reduce((current, event) => reconnectStep(current.state, event), { state, effect: { kind: 'none' } } as ReturnType<typeof reconnectStep>);
const lost = (outcome: Extract<ReconnectEvent, { type: 'lost' }>['outcome'], uptimeMs = 0, hidden = false): ReconnectEvent =>
  ({ type: 'lost', outcome, uptimeMs, hidden });
const CONNECTED: ReconnectState = { phase: 'connected', attempt: 0 };

describe('backoff schedule', () => {
  test('starts at half a second and doubles to a ten second cap', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(backoffDelay)).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
  });

  test('treats a nonsense attempt number as the first attempt', () => {
    expect([-1, Number.NaN, 0.5].map(backoffDelay)).toEqual([500, 500, 500]);
  });
});

describe('classifying a lost connection', () => {
  test('a plain close, a socket error, or an unknown close code is retried', () => {
    expect(classifyLoss({})).toBe('retry');
    expect(classifyLoss({ closeCode: 1006 })).toBe('retry');
    expect(classifyLoss({ closeCode: 1011 })).toBe('retry');
    expect(classifyLoss({ errorCode: 'connection-error' })).toBe('retry');
  });

  test('an unauthorized error or close asks for the password', () => {
    expect(classifyLoss({ errorCode: 'unauthorized' })).toBe('unauthorized');
    expect(classifyLoss({ closeCode: CLOSE_CODES.unauthorized })).toBe('unauthorized');
    expect(CLOSE_CODES.unauthorized).toBe(4401);
  });

  test('a build mismatch asks for a reload and night over offers a rejoin', () => {
    expect(classifyLoss({ errorCode: 'version-mismatch' })).toBe('reload');
    expect(classifyLoss({ closeCode: CLOSE_CODES.versionMismatch })).toBe('reload');
    expect(classifyLoss({ closeCode: CLOSE_CODES.nightOver })).toBe('night-over');
  });

  test('player-in-use is its own outcome and every other refusal is final', () => {
    expect(classifyLoss({ errorCode: 'player-in-use' })).toBe('in-use');
    for (const errorCode of ['unknown-player', 'table-full', 'invalid-message', 'internal-error', 'invalid-response'] as const) {
      expect(classifyLoss({ errorCode }), errorCode).toBe('rejected');
    }
  });
});

describe('reconnect state machine', () => {
  test('a first connection by the user is opened once and not retried when it fails', () => {
    const opened = reconnectStep({ phase: 'idle' }, { type: 'connect' });
    expect(opened).toEqual({ state: { phase: 'manual' }, effect: { kind: 'open' } });
    expect(reconnectStep(opened.state, lost('retry'))).toEqual({ state: { phase: 'idle' }, effect: { kind: 'none' } });
    expect(reconnectStep(opened.state, lost('in-use')).state).toEqual({ phase: 'idle' });
    expect(reconnectStep(opened.state, lost('rejected')).state).toEqual({ phase: 'idle' });
    expect(reconnectStep(opened.state, lost('unauthorized')).state).toEqual({ phase: 'stopped', reason: 'unauthorized' });
  });

  test('losing an established connection waits, retries, and doubles the wait on each failure', () => {
    const joined = run({ phase: 'idle' }, { type: 'connect' }, { type: 'joined' });
    expect(joined.state).toEqual(CONNECTED);
    let step = reconnectStep(joined.state, lost('retry', 60_000));
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      expect(step.state.phase).toBe('waiting');
      if (step.effect.kind !== 'schedule') throw new Error('expected a scheduled retry');
      delays.push(step.effect.delayMs);
      step = reconnectStep(step.state, { type: 'timer' });
      expect(step.effect).toEqual({ kind: 'open' });
      expect(step.state.phase).toBe('attempting');
      step = reconnectStep(step.state, lost('retry'));
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  test('a connection that stayed up starts the next backoff from the beginning', () => {
    const waiting = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }, lost('retry'), { type: 'timer' }, lost('retry'));
    expect(waiting.effect).toEqual({ kind: 'schedule', delayMs: 2000 });
    const rejoined = run(waiting.state, { type: 'timer' }, { type: 'joined' });
    expect(rejoined.state.phase).toBe('connected');
    expect(reconnectStep(rejoined.state, lost('retry', STABLE_CONNECTION_MS)).effect).toEqual({ kind: 'schedule', delayMs: 500 });
  });

  test('a connection that drops again straight away keeps backing off instead of looping fast', () => {
    const waiting = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }, lost('retry'));
    expect(waiting.effect).toEqual({ kind: 'schedule', delayMs: 1000 });
    const flapping = run(waiting.state, { type: 'timer' }, { type: 'joined' }, lost('retry', STABLE_CONNECTION_MS - 1));
    expect(flapping.effect).toEqual({ kind: 'schedule', delayMs: 2000 });
  });

  test('waking up (page visible or back online) retries immediately instead of waiting out the timer', () => {
    const waiting = reconnectStep(CONNECTED, lost('retry', 60_000));
    const woken = reconnectStep(waiting.state, { type: 'wake', stale: false });
    expect(woken.effect).toEqual({ kind: 'open' });
    expect(woken.state.phase).toBe('attempting');
    // A failed immediate attempt continues the schedule.
    expect(reconnectStep(woken.state, lost('retry')).effect).toEqual({ kind: 'schedule', delayMs: 1000 });
  });

  test('waking up does nothing while connected, mid-attempt, idle, or stopped, unless the connection is stale', () => {
    const attempting = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }).state;
    for (const state of [CONNECTED, attempting, { phase: 'idle' }, { phase: 'manual' }, { phase: 'stopped', reason: 'night-over' }] as ReconnectState[]) {
      expect(reconnectStep(state, { type: 'wake', stale: false })).toEqual({ state, effect: { kind: 'none' } });
    }
    const refreshed = reconnectStep(CONNECTED, { type: 'wake', stale: true });
    expect(refreshed.effect).toEqual({ kind: 'open' });
    expect(refreshed.state.phase).toBe('attempting');
    for (const state of [{ phase: 'idle' }, { phase: 'stopped', reason: 'reload' }] as ReconnectState[]) {
      expect(reconnectStep(state, { type: 'wake', stale: true })).toEqual({ state, effect: { kind: 'none' } });
    }
  });

  test.each(['unauthorized', 'night-over', 'reload', 'rejected'] as const)(
    'stops for good on %s, whether connected or retrying, and ignores timers and wake-ups afterwards',
    (reason) => {
      const fromConnected = reconnectStep(CONNECTED, lost(reason, 60_000));
      expect(fromConnected).toEqual({ state: { phase: 'stopped', reason }, effect: { kind: 'none' } });
      const fromRetry = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }, lost(reason));
      expect(fromRetry.state).toEqual({ phase: 'stopped', reason });
      for (const event of [{ type: 'timer' }, { type: 'wake', stale: true }, lost('retry')] as ReconnectEvent[]) {
        expect(reconnectStep(fromRetry.state, event)).toEqual({ state: fromRetry.state, effect: { kind: 'none' } });
      }
      // Only the user restarts it (Rejoin, or after the password prompt).
      expect(reconnectStep(fromRetry.state, { type: 'connect' })).toEqual({ state: { phase: 'manual' }, effect: { kind: 'open' } });
    },
  );

  test('player-in-use during a reconnect is retried until the server ping timeout must have freed the seat, then gives up', () => {
    let step = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }, lost('in-use'));
    let waited = 0;
    let attempts = 0;
    while (step.state.phase === 'waiting') {
      if (step.effect.kind !== 'schedule') throw new Error('expected a scheduled retry');
      waited += step.effect.delayMs;
      expect(++attempts).toBeLessThan(40);
      step = run(step.state, { type: 'timer' }, lost('in-use'));
    }
    expect(step.state).toEqual({ phase: 'stopped', reason: 'rejected' });
    expect(waited).toBeGreaterThanOrEqual(IN_USE_GIVE_UP_MS);
    expect(waited).toBeLessThan(IN_USE_GIVE_UP_MS + 10_000);
    // Two missed 25s pings take the server up to 75s to notice.
    expect(IN_USE_GIVE_UP_MS).toBeGreaterThan(75_000);
  });

  test('an ordinary failure between player-in-use replies starts the in-use allowance again', () => {
    const state: ReconnectState = { phase: 'attempting', attempt: 9, inUseWaitedMs: IN_USE_GIVE_UP_MS - 1, waitedMs: 0 };
    const reset = run(state, lost('retry'), { type: 'timer' }, lost('in-use'));
    expect(reset.state).toMatchObject({ phase: 'waiting', inUseWaitedMs: 10_000 });
  });

  /** Fails every attempt and returns how long the machine waited in total before stopping. */
  const failUntilStopped = (hidden: boolean) => {
    let step = reconnectStep(CONNECTED, lost('retry', 60_000, hidden));
    let waited = 0;
    for (let attempts = 0; step.state.phase === 'waiting'; attempts++) {
      if (step.effect.kind !== 'schedule') throw new Error('expected a scheduled retry');
      waited += step.effect.delayMs;
      expect(attempts).toBeLessThan(100);
      step = run(step.state, { type: 'timer' }, lost('retry', 0, hidden));
    }
    return { state: step.state, waited };
  };

  test('gives up after five minutes of continuous failure, so a forgotten tab stops knocking', () => {
    const { state, waited } = failUntilStopped(false);
    expect(state).toEqual({ phase: 'stopped', reason: 'unreachable' });
    expect(GIVE_UP_MS).toBe(5 * 60_000);
    expect(waited).toBeGreaterThanOrEqual(GIVE_UP_MS);
    expect(waited).toBeLessThan(GIVE_UP_MS + 10_000);
  });

  test('gives up sooner, after two minutes, while the page is hidden', () => {
    const { state, waited } = failUntilStopped(true);
    expect(state).toEqual({ phase: 'stopped', reason: 'unreachable' });
    expect(GIVE_UP_HIDDEN_MS).toBe(2 * 60_000);
    expect(waited).toBeGreaterThanOrEqual(GIVE_UP_HIDDEN_MS);
    expect(waited).toBeLessThan(GIVE_UP_HIDDEN_MS + 10_000);
  });

  test('a success in between starts the give-up allowance again', () => {
    const almost: ReconnectState = { phase: 'attempting', attempt: 20, inUseWaitedMs: 0, waitedMs: GIVE_UP_MS - 1 };
    expect(reconnectStep(almost, lost('retry')).state.phase).toBe('waiting');
    const rejoined = run(almost, { type: 'joined' }, lost('retry', 60_000));
    expect(rejoined.state).toEqual({ phase: 'waiting', attempt: 0, inUseWaitedMs: 0, waitedMs: 500 });
  });

  test('after giving up, only a wake-up or the user tries again', () => {
    const gaveUp: ReconnectState = { phase: 'stopped', reason: 'unreachable' };
    expect(reconnectStep(gaveUp, { type: 'timer' })).toEqual({ state: gaveUp, effect: { kind: 'none' } });
    const woken = reconnectStep(gaveUp, { type: 'wake', stale: false });
    expect(woken).toEqual({ state: { phase: 'attempting', attempt: 0, inUseWaitedMs: 0, waitedMs: 0 }, effect: { kind: 'open' } });
    expect(reconnectStep(gaveUp, { type: 'connect' })).toEqual({ state: { phase: 'manual' }, effect: { kind: 'open' } });
  });

  test('a wake-up restarts an attempt that has stalled, but leaves a fresh one alone', () => {
    const attempting = run(CONNECTED, lost('retry', 60_000), { type: 'timer' }).state;
    expect(reconnectStep(attempting, { type: 'wake', stale: false, attemptAgeMs: STALLED_ATTEMPT_MS - 1 }))
      .toEqual({ state: attempting, effect: { kind: 'none' } });
    expect(reconnectStep(attempting, { type: 'wake', stale: false, attemptAgeMs: STALLED_ATTEMPT_MS }))
      .toEqual({ state: attempting, effect: { kind: 'open' } });
    // A hand-started connection is the user's to restart.
    expect(reconnectStep({ phase: 'manual' }, { type: 'wake', stale: true, attemptAgeMs: 60_000 }).effect).toEqual({ kind: 'none' });
  });

  test('the user disconnecting cancels everything from any state', () => {
    const waiting = reconnectStep(CONNECTED, lost('retry', 60_000)).state;
    for (const state of [CONNECTED, waiting, { phase: 'manual' }, { phase: 'stopped', reason: 'reload' }] as ReconnectState[]) {
      expect(reconnectStep(state, { type: 'disconnect' })).toEqual({ state: { phase: 'idle' }, effect: { kind: 'none' } });
    }
  });

  test('events that do not apply leave the state untouched', () => {
    for (const state of [{ phase: 'idle' }, CONNECTED] as ReconnectState[]) {
      expect(reconnectStep(state, { type: 'timer' })).toEqual({ state, effect: { kind: 'none' } });
    }
    expect(reconnectStep({ phase: 'idle' }, lost('retry'))).toEqual({ state: { phase: 'idle' }, effect: { kind: 'none' } });
    expect(reconnectStep({ phase: 'idle' }, { type: 'joined' }).state).toEqual({ phase: 'idle' });
  });
});

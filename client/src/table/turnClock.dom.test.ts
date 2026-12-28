// @vitest-environment jsdom
import type { TurnClock } from '@deadpan/shared';
import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

const TURN: TurnClock = { turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000 };

test('a page that loads while hidden still counts a sleep before it is first shown', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  vi.resetModules();
  const { clockStamp, elapsedSince, readClock } = await import('./turnClock');
  const arrived = clockStamp();
  // 500ms awake, then 12s asleep: the time of day moves on, the monotonic clock does not.
  vi.advanceTimersByTime(500);
  vi.setSystemTime(Date.now() + 12_000);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(readClock(TURN, elapsedSince(arrived, clockStamp()))).toMatchObject({ phase: 'turn', turnRemainingMs: 17_500 });
});

test('a page that loads while visible counts running time only', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.resetModules();
  const { clockStamp, elapsedSince, readClock } = await import('./turnClock');
  const arrived = clockStamp();
  vi.advanceTimersByTime(500);
  vi.setSystemTime(Date.now() + 12_000);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(readClock(TURN, elapsedSince(arrived, clockStamp()))).toMatchObject({ phase: 'turn', turnRemainingMs: 29_500 });
});

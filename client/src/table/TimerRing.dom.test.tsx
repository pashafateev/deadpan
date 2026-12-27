// @vitest-environment jsdom
import type { TurnClock } from '@deadpan/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TimeBank, TimerRing } from './TimerRing';

beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const clock = (patch: Partial<TurnClock> = {}): TurnClock => ({
  turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs: 30_000, timeBankRemainingMs: 60_000, ...patch,
});
const shared = clock();
const ring = (container: HTMLElement) => {
  const svg = container.querySelector('svg')!;
  return { phase: svg.dataset.phase, offset: Number(svg.querySelectorAll('circle')[1]!.getAttribute('stroke-dashoffset')) };
};
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

test('the ring drains with the turn time, then shows the time bank draining, then is empty', () => {
  const { container } = render(<><TimerRing clock={shared} /><TimeBank clock={shared} /></>);
  expect(ring(container)).toEqual({ phase: 'turn', offset: 0 });
  expect(screen.getByRole('timer').textContent).toBe('Bank 60s');
  pass(15_000);
  expect(ring(container)).toEqual({ phase: 'turn', offset: 0.5 });
  expect(screen.getByRole('timer').dataset.running).toBe('false');
  pass(15_000 + 30_000);
  expect(ring(container)).toEqual({ phase: 'bank', offset: 0.5 });
  expect(screen.getByRole('timer').textContent).toBe('Bank 30s');
  expect(screen.getByRole('timer').dataset.running).toBe('true');
  pass(60_000);
  expect(ring(container)).toEqual({ phase: 'out', offset: 1 });
  expect(screen.getByRole('timer').textContent).toBe('Bank 0s');
});

test('remounting the ring for the same clock carries on, and a new clock starts from its own time left', () => {
  const first = clock();
  const mounted = render(<TimerRing clock={first} />);
  pass(12_000);
  mounted.unmount();
  const again = render(<TimerRing clock={first} />);
  expect(ring(again.container).offset).toBeCloseTo(0.4);
  // The server's next snapshot of the same turn: 10 seconds left.
  again.rerender(<TimerRing clock={clock({ turnRemainingMs: 10_000 })} />);
  expect(ring(again.container).offset).toBeCloseTo(2 / 3);
  pass(5_000);
  expect(ring(again.container).offset).toBeCloseTo(5 / 6);
});

test('a phone that slept shows the right time at its first redraw afterwards', () => {
  const { container } = render(<TimerRing clock={clock()} />);
  // The clock jumps on with no timer callbacks in between, then one redraw runs.
  vi.setSystemTime(Date.now() + 40_000);
  pass(100);
  expect(ring(container).phase).toBe('bank');
});

test('unmounting stops the redraw timer', () => {
  const { unmount } = render(<><TimerRing clock={shared} /><TimeBank clock={shared} /></>);
  expect(vi.getTimerCount()).toBe(2);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

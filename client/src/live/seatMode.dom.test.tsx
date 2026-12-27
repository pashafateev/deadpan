// @vitest-environment jsdom
import type { SeatMode, SeatModeReason } from '@deadpan/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { connected, snapshot } from './connection.test-support';
import { Live, SEAT_MODE_TAP_GUARD_MS } from './Live';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function view(seatMode: SeatMode, seatModeReason: SeatModeReason | null) {
  const next = snapshot();
  Object.assign(next.seats[0]!.player!, { seatMode, seatModeReason, status: seatMode === 'away' ? 'sitting-out' : 'active' });
  return next;
}
const sent = (socket: ReturnType<typeof connected>['socket']) => socket.messages().slice(1);

// The static-markup tests cannot click; this drives the real button through a server reply.
test('a double tap on Sit out sends one request: the second tap cannot land on "I\'m back"', () => {
  const { connection, socket } = connected();
  render(<Live connection={connection} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sit out' }));
  // While the request is pending the button is disabled.
  fireEvent.click(screen.getByRole('button', { name: 'Sit out' }));
  act(() => socket.message({ kind: 'snapshot', snapshot: view('away', 'self'), replyTo: 1 }));

  // The reply arrived between the two taps: the button now reads "I'm back".
  const back = screen.getByRole('button', { name: "I'm back" });
  expect((back as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(back);
  act(() => { vi.advanceTimersByTime(SEAT_MODE_TAP_GUARD_MS - 1); });
  fireEvent.click(screen.getByRole('button', { name: "I'm back" }));
  expect(sent(socket)).toEqual([{ kind: 'sit-out', requestId: 1 }]);
  expect(screen.getByRole('note').textContent).toContain('You are sitting out until you tap');

  // After the guard, a deliberate tap works, and the same guard protects the way back.
  act(() => { vi.advanceTimersByTime(1); });
  const ready = screen.getByRole('button', { name: "I'm back" });
  expect((ready as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(ready);
  act(() => socket.message({ kind: 'snapshot', snapshot: view('playing', null), replyTo: 2 }));
  fireEvent.click(screen.getByRole('button', { name: 'Sit out' }));
  expect(sent(socket)).toEqual([{ kind: 'sit-out', requestId: 1 }, { kind: 'sit-in', requestId: 2 }]);
  expect(screen.queryByRole('note')).toBeNull();
});

test('the button is live straight away when the table view first arrives', () => {
  const { connection, socket } = connected(view('away', 'timeout'));
  render(<Live connection={connection} />);
  fireEvent.click(screen.getByRole('button', { name: "I'm back" }));
  expect(sent(socket)).toEqual([{ kind: 'sit-in', requestId: 1 }]);
});

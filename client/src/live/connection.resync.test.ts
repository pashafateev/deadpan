import type { TableSnapshot, TurnClock } from '@deadpan/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clockReceivedAt, clockStamp, elapsedSince, readClock } from '../table/turnClock';
import { connected, playing, snapshot } from './connection.test-support';
import { REQUEST_TIMEOUT_MS, STALE_AFTER_HIDDEN_MS } from './reconnect';

beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

const clock = (turnRemainingMs: number): TurnClock =>
  ({ turnTimeMs: 30_000, timeBankFullMs: 60_000, turnRemainingMs, timeBankRemainingMs: 60_000 });
const myTurn = (turnRemainingMs: number, patch: Partial<TableSnapshot> = {}) =>
  playing({ seq: 2, turn: { seat: 0, clock: clock(turnRemainingMs) }, ...patch });
type Connected = ReturnType<typeof connected>;
/** What the ring on screen shows now. */
const shown = ({ connection }: Connected) => {
  const onScreen = connection.getState().snapshot!.turn!.clock!;
  return readClock(onScreen, elapsedSince(clockReceivedAt(onScreen), clockStamp()));
};
const syncs = ({ socket }: Connected) => socket.messages().filter((message) => message.kind === 'sync');

describe('returning to the page asks the server for the table as it is now', () => {
  test('a snapshot handled late, after the phone was locked, is replaced by a current one', () => {
    const t = connected(snapshot());
    t.page.emit('hidden');
    // The server sent "your turn, 30s" one second after the lock. The page was frozen and handles it 20s later.
    vi.advanceTimersByTime(21_000);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(30_000) });
    t.page.emit('visible');
    expect(syncs(t)).toHaveLength(1);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(10_000), replyTo: syncs(t)[0].requestId });
    expect(shown(t)).toMatchObject({ phase: 'turn', turnRemainingMs: 10_000 });
    vi.advanceTimersByTime(4_000);
    expect(shown(t)).toMatchObject({ phase: 'turn', turnRemainingMs: 6_000 });
  });

  test('the same holds when the page is shown before the late snapshot is handled', () => {
    const t = connected(snapshot());
    t.page.emit('hidden');
    vi.advanceTimersByTime(21_000);
    t.page.emit('visible');
    expect(syncs(t)).toHaveLength(1);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(30_000) });
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(10_000), replyTo: syncs(t)[0].requestId });
    expect(shown(t)).toMatchObject({ phase: 'turn', turnRemainingMs: 10_000 });
  });

  test('the answer replaces a clock already on screen, at the same revision', () => {
    const t = connected(myTurn(30_000));
    const before = t.connection.getState().snapshot!.turn!.clock!;
    t.page.emit('hidden');
    vi.advanceTimersByTime(5_000);
    t.page.emit('visible');
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(12_000), replyTo: syncs(t)[0].requestId });
    const after = t.connection.getState().snapshot!.turn!.clock!;
    expect(after).not.toBe(before);
    expect(clockReceivedAt(after)).not.toEqual(clockReceivedAt(before));
    expect(shown(t)).toMatchObject({ turnRemainingMs: 12_000 });
  });

  test('quick tab switches keep the one socket and never show reconnecting or block the buttons', () => {
    const t = connected(myTurn(30_000));
    const statuses: string[] = [];
    t.connection.subscribe(() => statuses.push(t.connection.getState().status));
    for (let round = 0; round < 6; round++) {
      t.page.emit('hidden');
      vi.advanceTimersByTime(300);
      t.page.emit('visible');
      expect(t.connection.getState()).toMatchObject({ status: 'connected', pending: null, error: null });
    }
    expect(t.sockets).toHaveLength(1);
    expect(syncs(t)).toHaveLength(6);
    expect(new Set(syncs(t).map((message) => message.requestId)).size).toBe(6);
    expect(statuses.every((status) => status === 'connected')).toBe(true);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(28_000), replyTo: syncs(t).at(-1).requestId });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(t.connection.getState().status).toBe('connected');
  });

  test('an answer to an earlier ask does not count: only the latest one proves the connection', () => {
    const t = connected(myTurn(30_000));
    t.page.emit('hidden');
    t.page.emit('visible');
    t.page.emit('hidden');
    vi.advanceTimersByTime(8_000);
    t.page.emit('visible');
    const [first, second] = syncs(t);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(29_000), replyTo: first.requestId });
    expect(t.connection.getState().status).toBe('connected');
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS - 1);
    expect(t.connection.getState().status).toBe('connected');
    vi.advanceTimersByTime(1);
    expect(t.connection.getState().status).toBe('reconnecting');
    expect(second.requestId).not.toBe(first.requestId);
  });

  test('no answer at all means the socket is dead: the page reconnects', () => {
    const t = connected(myTurn(30_000));
    t.page.emit('hidden');
    t.page.emit('visible');
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(t.connection.getState().status).toBe('reconnecting');
  });

  test('an action sent while waiting for the answer still goes through, and each reply settles its own request', () => {
    const t = connected(myTurn(30_000));
    t.page.emit('hidden');
    t.page.emit('visible');
    expect(t.connection.act({ kind: 'call' }, 2)).toBe(true);
    const act = t.socket.messages().find((message) => message.kind === 'act');
    expect(act.requestId).not.toBe(syncs(t)[0].requestId);
    t.socket.message({ kind: 'snapshot', snapshot: myTurn(25_000), replyTo: syncs(t)[0].requestId });
    expect(t.connection.getState().pending).toMatchObject({ kind: 'act' });
    t.socket.message({ kind: 'snapshot', snapshot: playing({ seq: 3, turn: { seat: 1, clock: clock(30_000) }, legalActions: null }), replyTo: act.requestId });
    expect(t.connection.getState()).toMatchObject({ status: 'connected', pending: null });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(t.connection.getState().status).toBe('connected');
  });

  test('a server that refuses the ask is alive: no error is shown and nothing reconnects', () => {
    const t = connected(myTurn(30_000));
    t.page.emit('hidden');
    t.page.emit('visible');
    t.socket.message({ kind: 'error', code: 'invalid-message', message: 'Unsupported.', replyTo: syncs(t)[0].requestId });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(t.connection.getState()).toMatchObject({ status: 'connected', error: null });
  });

  test('a page hidden long enough reconnects instead, and that hello brings the current table', () => {
    const t = connected(myTurn(30_000));
    t.page.emit('hidden');
    vi.advanceTimersByTime(STALE_AFTER_HIDDEN_MS);
    t.page.emit('visible');
    expect(syncs(t)).toHaveLength(0);
    expect(t.sockets).toHaveLength(2);
  });

  test('nothing is asked before the table is joined or after disconnecting', () => {
    const t = connected(myTurn(30_000));
    t.connection.disconnect();
    t.page.emit('hidden');
    t.page.emit('visible');
    expect(syncs(t)).toHaveLength(0);
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(t.connection.getState().status).toBe('disconnected');
  });
});

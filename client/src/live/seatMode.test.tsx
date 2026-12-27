import { SEAT_MODE_REASONS, type SeatMode, type SeatModeReason, type TableSnapshot } from '@deadpan/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { makeSnapshot } from '../playground/mocks';
import { seatModeControl, seatModeLabel } from '../table/display';
import { connected, playing, snapshot } from './connection.test-support';
import { Live } from './Live';
import { readServerMessage } from './messages';

function withMode(seatMode: SeatMode, seatModeReason: SeatModeReason | null, base: TableSnapshot = snapshot()) {
  const me = base.seats[base.mySeat!]!.player!;
  Object.assign(me, { seatMode, seatModeReason, status: seatMode === 'away' ? 'sitting-out' : me.status });
  return base;
}
const NOT_PLAYING = (['away', 'auto-fold'] as const)
  .flatMap((mode) => SEAT_MODE_REASONS.map((reason) => [mode, reason] as const));

describe('seat mode decoding', () => {
  test.each([['playing', null] as const, ...NOT_PLAYING])('accepts and keeps %s/%s', (mode, reason) => {
    const message = { kind: 'snapshot', snapshot: withMode(mode, reason) };
    expect(readServerMessage(JSON.stringify(message))).toStrictEqual(message);
  });

  test.each([
    { seatMode: 'resting', seatModeReason: 'self' },
    { seatMode: 'away', seatModeReason: 'boredom' },
    { seatMode: 'away', seatModeReason: null },
    { seatMode: 'auto-fold', seatModeReason: null },
    { seatMode: 'playing', seatModeReason: 'self' },
    { seatMode: undefined, seatModeReason: null },
    { seatMode: 'playing', seatModeReason: undefined },
  ])('rejects a snapshot whose seat carries %j', (patch) => {
    const view = snapshot();
    Object.assign(view.seats[0]!.player!, patch);
    expect(readServerMessage(JSON.stringify({ kind: 'snapshot', snapshot: view }))).toBeNull();
  });

  test('the playground mocks carry a seat mode on every player, and one away seat', () => {
    const players = makeSnapshot('waiting', 9, 1, 1000).seats.flatMap((seat) => seat.player ?? []);
    expect(players.every((player) => (player.seatMode === 'playing') === (player.seatModeReason === null))).toBe(true);
    expect(players.filter((player) => player.status === 'sitting-out'))
      .toEqual([expect.objectContaining({ seatMode: 'away', seatModeReason: 'self' })]);
  });
});

describe('the seat mode control', () => {
  test('a viewer without a seat has no control', () => {
    expect(seatModeControl(makeSnapshot('not-seated', 4, 1, 1000))).toBeNull();
  });

  test('a playing seat can sit out, from the next hand or after the hand it holds', () => {
    expect(seatModeControl(snapshot())).toMatchObject({
      request: 'sit-out', label: 'Sit out', disabled: false, hint: 'You sit out from the next hand.',
    });
    const inHand = playing();
    inHand.seats[0]!.player!.cards = { kind: 'hidden' };
    expect(seatModeControl(inHand)).toMatchObject({ request: 'sit-out', hint: 'You finish this hand, then sit out.' });
  });

  test.each(NOT_PLAYING)('from %s/%s the control is "I\'m back", refused only for an admin', (mode, reason) => {
    expect(seatModeControl(withMode(mode, reason))).toMatchObject({
      request: 'sit-in', label: "I'm back", disabled: reason === 'admin',
    });
  });

  test('only auto-fold needs a seat label of its own', () => {
    expect(seatModeLabel({ seatMode: 'auto-fold' })).toBe('Auto-fold');
    expect(seatModeLabel({ seatMode: 'away' })).toBeNull();
    expect(seatModeLabel({ seatMode: 'playing' })).toBeNull();
  });
});

describe('seat mode requests', () => {
  test('sit out and "I\'m back" carry the displayed revision and wait for the server', () => {
    const { connection, socket } = connected();
    expect(connection.sitOut(0)).toBe(true);
    expect(connection.getState().pending).toEqual({ kind: 'sit-out', expectedSeq: 0, requestId: 1 });
    // Nothing changes locally until the server's snapshot arrives.
    expect(connection.getState().snapshot!.seats[0]!.player!.seatMode).toBe('playing');
    expect(connection.sitIn(0)).toBe(false);
    socket.message({ kind: 'snapshot', snapshot: withMode('away', 'self', snapshot({ seq: 1 })), replyTo: 1 });
    expect(connection.getState().pending).toBeNull();
    expect(connection.sitIn(1)).toBe(true);
    expect(socket.messages().slice(1)).toEqual([
      { kind: 'sit-out', expectedSeq: 0, requestId: 1 },
      { kind: 'sit-in', expectedSeq: 1, requestId: 2 },
    ]);
  });

  test('a seat mode request is allowed during a hand, when it is not the player\'s turn', () => {
    const { connection } = connected(playing({ turn: { seat: 1, clock: null }, legalActions: null }));
    expect(connection.sitOut(1)).toBe(true);
  });

  test('a stale revision or a viewer without a seat sends nothing', () => {
    const { connection, socket } = connected(snapshot({ seq: 3 }));
    expect(connection.sitOut(2)).toBe(false);
    const watcher = connected(snapshot({ mySeat: null }));
    expect(watcher.connection.sitOut(0)).toBe(false);
    expect(socket.messages()).toHaveLength(1);
  });

  test('a refused change shows the server\'s message', () => {
    const { connection, socket } = connected(withMode('away', 'admin'));
    connection.sitIn(0);
    socket.message({ kind: 'error', code: 'illegal-action', message: 'An admin set this; only an admin can change it.', replyTo: 1 });
    expect(connection.getState()).toMatchObject({ pending: null, error: { code: 'illegal-action' } });
  });
});

describe('live screen seat mode markup', () => {
  test('a playing player is offered Sit out and no away notice', () => {
    const html = renderToStaticMarkup(<Live connection={connected().connection} />);
    expect(html).toMatch(/<button[^>]*>Sit out<\/button>/);
    expect(html).not.toContain('You are sitting out');
  });

  test('an away player sees the notice, the button back, and their seat marked', () => {
    const html = renderToStaticMarkup(<Live connection={connected(withMode('away', 'timeout')).connection} />);
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>I&#x27;m back<\/button>/);
    expect(html).toContain('You are sitting out.');
    expect(html).toContain('You were sat out for being away.');
    expect(html).toContain('data-seat-mode="away"');
    expect(html).toContain('Sitting out');
  });

  test('a mode set by an admin disables the button and says why', () => {
    const html = renderToStaticMarkup(<Live connection={connected(withMode('auto-fold', 'admin')).connection} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>I&#x27;m back<\/button>/);
    expect(html).toContain('Your seat folds every hand.');
    expect(html).toContain('only an admin can change it');
    expect(html).toContain('Auto-fold');
  });

  test('there is no seat mode button before a table view arrives', () => {
    const { connection } = connected();
    connection.disconnect();
    const fresh = renderToStaticMarkup(<Live />);
    expect(fresh).not.toContain('Sit out');
  });
});

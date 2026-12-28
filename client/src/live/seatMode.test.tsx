import { SEAT_MODE_REASONS, type SeatMode, type SeatModeReason, type TableSnapshot } from '@deadpan/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { makeSnapshot } from '../playground/mocks';
import { seatLabel, seatModeControl, seatModeLabel } from '../table/display';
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
    const players = makeSnapshot('waiting', 9, 1).seats.flatMap((seat) => seat.player ?? []);
    expect(players.every((player) => (player.seatMode === 'playing') === (player.seatModeReason === null))).toBe(true);
    expect(players.filter((player) => player.status === 'sitting-out'))
      .toEqual([expect.objectContaining({ seatMode: 'away', seatModeReason: 'self' })]);
  });
});

describe('the seat mode control', () => {
  test('a viewer without a seat has no control', () => {
    expect(seatModeControl(makeSnapshot('not-seated', 4, 1))).toBeNull();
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

  test('the notice says the player stays out until they tap, whether they chose it or timed out', () => {
    for (const reason of ['self', 'timeout'] as const) {
      const { notice, hint } = seatModeControl(withMode('away', reason))!;
      expect(notice).toContain('You are sitting out until you tap "I\'m back".');
      // Nothing may read as if the next deal brings them back by itself.
      expect(notice).not.toMatch(/You are dealt in/);
      expect(hint).toBe('Tap "I\'m back" to be dealt in from the next hand.');
    }
    expect(seatModeControl(withMode('away', 'timeout'))!.notice).toContain('You were sat out for being away.');
    expect(seatModeControl(withMode('away', 'self'))!.notice).not.toContain('being away');
    expect(seatModeControl(withMode('away', 'admin'))!.notice).toBe('You are sitting out. An admin set this; only an admin can change it.');
    expect(seatModeControl(withMode('auto-fold', 'admin'))!.notice).toMatch(/^Your seat folds every hand\./);
    expect(seatModeControl(snapshot())!.notice).toBeNull();
  });

  /** The viewer went away during a hand they were dealt into and have not folded. */
  function awayInHand(reason: SeatModeReason) {
    const base = playing();
    Object.assign(base.seats[base.mySeat!]!.player!, { seatMode: 'away', seatModeReason: reason, status: 'active', cards: { kind: 'hidden' } });
    return seatModeControl(base)!;
  }

  test('a player who timed out and is still in the hand is told their turns are being taken for them', () => {
    expect(awayInHand('timeout')).toMatchObject({
      request: 'sit-in', disabled: false,
      notice: 'You are checked or folded each turn until you tap "I\'m back". You were sat out for being away.',
      hint: 'Tap "I\'m back" to take your own turns again.',
    });
    expect(awayInHand('admin')).toMatchObject({
      disabled: true, notice: 'You are checked or folded each turn. An admin set this; only an admin can change it.',
    });
  });

  test('a player who tapped "Sit out" during a hand is told they still play it', () => {
    expect(awayInHand('self')).toMatchObject({
      request: 'sit-in', disabled: false,
      notice: 'You finish this hand, then sit out until you tap "I\'m back".',
      hint: 'Tap "I\'m back" to stay in.',
    });
  });

  test('once they have folded, an away player is simply sitting out', () => {
    const base = playing();
    Object.assign(base.seats[base.mySeat!]!.player!, { seatMode: 'away', seatModeReason: 'timeout', status: 'folded', cards: { kind: 'hidden' } });
    expect(seatModeControl(base)!.notice).toContain('You are sitting out until you tap "I\'m back".');
  });

  test('a busted seat is not offered Sit out, but an all-in seat still is', () => {
    const busted = snapshot({ handStatus: 'complete' });
    Object.assign(busted.seats[0]!.player!, { stack: 0, status: 'sitting-out' });
    expect(seatModeControl(busted)).toBeNull();
    const allIn = playing();
    Object.assign(allIn.seats[0]!.player!, { stack: 0, status: 'all-in', cards: { kind: 'hidden' } });
    expect(seatModeControl(allIn)).toMatchObject({ request: 'sit-out' });
  });

  test('only auto-fold needs a seat label of its own', () => {
    expect(seatModeLabel({ seatMode: 'auto-fold' })).toBe('Auto-fold');
    expect(seatModeLabel({ seatMode: 'away' })).toBeNull();
    expect(seatModeLabel({ seatMode: 'playing' })).toBeNull();
  });

  test.each([
    // A returned player waiting for the next deal no longer reads "Sitting out".
    [{ seatMode: 'playing', status: 'sitting-out', stack: 1000 }, false, 'In next hand'],
    // A busted seat has nothing to come back with.
    [{ seatMode: 'playing', status: 'sitting-out', stack: 0 }, false, 'Sitting out'],
    [{ seatMode: 'away', status: 'sitting-out', stack: 1000 }, false, 'Sitting out'],
    // Sat out during a hand they are still in.
    [{ seatMode: 'away', status: 'active', stack: 1000 }, true, 'To act'],
    [{ seatMode: 'away', status: 'active', stack: 1000 }, false, 'Out next hand'],
    [{ seatMode: 'away', status: 'folded', stack: 1000 }, false, 'Out next hand'],
    [{ seatMode: 'away', status: 'all-in', stack: 0 }, false, 'All in'],
    [{ seatMode: 'away', status: 'disconnected', stack: 1000 }, false, 'Offline'],
    [{ seatMode: 'auto-fold', status: 'active', stack: 1000 }, false, 'Auto-fold'],
    [{ seatMode: 'auto-fold', status: 'folded', stack: 1000 }, false, 'Auto-fold'],
    [{ seatMode: 'playing', status: 'active', stack: 1000 }, true, 'To act'],
    [{ seatMode: 'playing', status: 'active', stack: 1000 }, false, null],
    [{ seatMode: 'playing', status: 'folded', stack: 1000 }, false, null],
    [{ seatMode: 'playing', status: 'disconnected', stack: 1000 }, true, 'Offline'],
  ] as const)('a seat with %j (acting=%s) reads %s', (player, acting, label) => {
    expect(seatLabel(player, acting)).toBe(label);
  });
});

describe('seat mode requests', () => {
  test('sit out and "I\'m back" carry no revision and wait for the server', () => {
    const { connection, socket } = connected();
    expect(connection.sitOut()).toBe(true);
    expect(connection.getState().pending).toMatchObject({ kind: 'sit-out', requestId: 1 });
    // Nothing changes locally until the server's snapshot arrives.
    expect(connection.getState().snapshot!.seats[0]!.player!.seatMode).toBe('playing');
    expect(connection.sitIn()).toBe(false);
    // The server answers at the same table revision: a seat mode is not a change to the hand.
    socket.message({ kind: 'snapshot', snapshot: withMode('away', 'self'), replyTo: 1 });
    expect(connection.getState().pending).toBeNull();
    expect(connection.getState().snapshot!.seats[0]!.player!.seatMode).toBe('away');
    expect(connection.sitIn()).toBe(true);
    expect(socket.messages().slice(1)).toEqual([
      { kind: 'sit-out', requestId: 1 },
      { kind: 'sit-in', requestId: 2 },
    ]);
  });

  test('a seat mode request is allowed during a hand, when it is not the player\'s turn', () => {
    const { connection } = connected(playing({ turn: { seat: 1, clock: null }, legalActions: null }));
    expect(connection.sitOut()).toBe(true);
  });

  test('another player\'s action arriving first does not block or stale the request', () => {
    const { connection, socket } = connected(playing({ turn: { seat: 1, clock: null }, legalActions: null }));
    socket.message({ kind: 'snapshot', snapshot: playing({ seq: 2, legalActions: null, turn: { seat: 1, clock: null } }) });
    expect(connection.sitOut()).toBe(true);
    expect(socket.messages().at(-1)).toEqual({ kind: 'sit-out', requestId: 1 });
  });

  test('a viewer without a seat sends nothing', () => {
    const watcher = connected(snapshot({ mySeat: null }));
    expect(watcher.connection.sitOut()).toBe(false);
    expect(watcher.socket.messages()).toHaveLength(1);
  });

  test('a refused change shows the server\'s message', () => {
    const { connection, socket } = connected(withMode('away', 'admin'));
    connection.sitIn();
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
    expect(html).toContain('You are sitting out until you tap');
    expect(html).toContain('You were sat out for being away.');
    expect(html).not.toContain('You are dealt in');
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

  test('a busted player has no seat mode button', () => {
    const busted = snapshot({ handStatus: 'complete' });
    Object.assign(busted.seats[0]!.player!, { stack: 0, status: 'sitting-out' });
    const html = renderToStaticMarkup(<Live connection={connected(busted).connection} />);
    expect(html).not.toContain('>Sit out</button>');
  });

  test('a returned player\'s seat reads "In next hand" until they are dealt in', () => {
    const view = snapshot({ handStatus: 'complete' });
    Object.assign(view.seats[1]!.player!, { status: 'sitting-out', seatMode: 'playing', seatModeReason: null });
    const html = renderToStaticMarkup(<Live connection={connected(view).connection} />);
    expect(html).toContain('In next hand');
    expect(html).not.toContain('Sitting out');
  });

  test('there is no seat mode button before a table view arrives', () => {
    const { connection } = connected();
    connection.disconnect();
    const fresh = renderToStaticMarkup(<Live />);
    expect(fresh).not.toContain('Sit out');
  });
});

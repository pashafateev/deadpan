import { CLOSE_CODES } from '@deadpan/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { connected, playing, setup, snapshot } from './connection.test-support';
import { Live } from './Live';
import { readServerMessage } from './messages';
import { seatLabel } from '../table/display';

const ALEX = { id: 'player-alex', name: 'Alex', avatar: '🦊' };
/** The table as Alex sees it once out of chips: Sam alone is seated. */
const seatless = (patch: Parameters<typeof snapshot>[0] = {}) => {
  const base = snapshot(patch);
  return { ...base, mySeat: null, legalActions: null, seats: base.seats.map((seat) => (seat.index === 0 ? { index: 0, player: null } : seat)) };
};

describe('a player who is out for the night watches (#10)', () => {
  test('the wire message says who is watching; anything malformed is refused', () => {
    const wire = (watching: unknown) => JSON.stringify({ kind: 'snapshot', snapshot: seatless(), watching });
    expect(readServerMessage(wire(ALEX))).toMatchObject({ kind: 'snapshot', snapshot: { mySeat: null }, watching: ALEX });
    expect(readServerMessage(wire({ ...ALEX, token: 'extra' }))).toEqual(readServerMessage(wire(ALEX)));
    for (const bad of [null, 'Alex', {}, { ...ALEX, id: '' }, { ...ALEX, id: 7 }, { ...ALEX, name: '' }, { ...ALEX, avatar: 'not an avatar' }]) {
      expect(readServerMessage(wire(bad)), JSON.stringify(bad)).toBeNull();
    }
    // A seated viewer is never told they are watching.
    expect(readServerMessage(JSON.stringify({ kind: 'snapshot', snapshot: snapshot(), watching: ALEX }))).toBeNull();
    expect(readServerMessage(JSON.stringify({ kind: 'snapshot', snapshot: snapshot() }))).not.toHaveProperty('watching');
  });

  test('a seated player whose seat is emptied stays connected, as a watcher', () => {
    const { connection, socket } = connected(snapshot({ seq: 4, handStatus: 'complete' }));
    expect(connection.getState().watching).toBeNull();
    socket.message({ kind: 'snapshot', snapshot: seatless({ seq: 5, handStatus: 'playing' }), watching: ALEX });
    expect(connection.getState()).toMatchObject({ status: 'connected', playerId: 'player-alex', watching: ALEX, error: null, snapshot: { seq: 5, mySeat: null } });
  });

  test('joining again while out is accepted as watching, and remembers the player', () => {
    const { connection, sockets } = setup();
    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'snapshot', snapshot: seatless({ seq: 9 }), watching: ALEX });
    expect(connection.getState()).toMatchObject({ status: 'connected', playerId: 'player-alex', watching: ALEX });
  });

  test('a seatless snapshot that does not say who is watching, or names someone else, is still refused', () => {
    // The first case is also what a page loaded before #10 makes of a watcher's snapshot: it ignores the field it
    // does not know, finds no seat to read itself from, and disconnects with an error instead of showing a table.
    for (const watching of [undefined, { ...ALEX, id: 'player-sam' }]) {
      const { connection, sockets } = setup();
      connection.connect({ playerId: 'player-alex', avatar: '🦊' });
      sockets[0]!.open();
      sockets[0]!.message({ kind: 'snapshot', snapshot: seatless(), ...(watching ? { watching } : {}) });
      expect(connection.getState()).toMatchObject({ status: 'disconnected', snapshot: null });
      expect(connection.getState().error?.code).toBe('invalid-response');
    }
  });

  test('a watcher sends no deal, action or seat mode request', () => {
    const { connection, socket } = connected(snapshot({ seq: 4, handStatus: 'complete' }));
    socket.message({ kind: 'snapshot', snapshot: seatless({ seq: 5, handStatus: 'complete' }), watching: ALEX });
    const sent = socket.sent.length;
    expect(connection.deal(5)).toBe(false);
    expect(connection.act({ kind: 'fold' }, 5)).toBe(false);
    expect(connection.sitOut()).toBe(false);
    expect(connection.sitIn()).toBe(false);
    expect(socket.sent).toHaveLength(sent);
  });

  test('sitting down again the next night clears watching', () => {
    const { connection, socket, sockets } = connected(snapshot({ seq: 4 }));
    socket.message({ kind: 'snapshot', snapshot: seatless({ seq: 5 }), watching: ALEX });
    socket.closed(CLOSE_CODES.nightOver);
    expect(connection.getState()).toMatchObject({ status: 'disconnected', stopped: 'night-over' });
    connection.connect({ playerId: 'player-alex', avatar: '🦊' });
    sockets[1]!.open();
    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot({ seq: 0 }) });
    expect(connection.getState()).toMatchObject({ status: 'connected', watching: null, stopped: null, snapshot: { seq: 0, mySeat: 0 } });
  });

  test('the live screen says so, shows the table read-only and offers no seat', () => {
    const { connection, socket } = connected(snapshot({ seq: 4, handStatus: 'complete' }));
    socket.message({ kind: 'snapshot', snapshot: seatless({ ...playing(), seq: 5 }), watching: ALEX });
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('Watching as Alex');
    expect(html).toContain('You are out of chips for tonight. You can keep watching; the next night starts with fresh stacks.');
    expect(html).toContain('Watching: Alex');
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Hand in progress<\/button>/);
    expect(html).not.toContain('Sit here');
    expect(html).not.toContain('>Sit down</button>');
    expect(html).not.toContain('>Sit out</button>');
    expect(html).toContain('Sam');
    connection.dispose();
  });

  test('between hands a watcher cannot deal', () => {
    const { connection, socket } = connected(snapshot({ seq: 4, handStatus: 'complete' }));
    socket.message({ kind: 'snapshot', snapshot: seatless({ seq: 5, handStatus: 'complete' }), watching: ALEX });
    expect(renderToStaticMarkup(<Live connection={connection} />)).toMatch(/<button[^>]*disabled=""[^>]*>Deal next hand<\/button>/);
    connection.dispose();
  });
});

describe('a player who just lost everything is told so while still in the seat (#10)', () => {
  /** The table after a hand that took all of Alex's chips: the seat stays until the next deal. */
  const bustedSeated = (patch: Parameters<typeof snapshot>[0] = {}) => {
    const base = snapshot({ seq: 5, handStatus: 'complete', ...patch });
    return { ...base, seats: base.seats.map((seat) => (seat.index === 0 ? { ...seat, player: { ...seat.player!, stack: 0, status: 'out' as const } } : seat)) };
  };

  test('the wire accepts the out status', () => {
    expect(readServerMessage(JSON.stringify({ kind: 'snapshot', snapshot: bustedSeated() }))).toMatchObject({
      snapshot: { mySeat: 0, seats: [{ player: { status: 'out' } }, {}] },
    });
  });

  test('the seat reads "Out tonight" to everyone, never "Sitting out" or "In next hand"', () => {
    const out = { status: 'out', seatMode: 'playing', seatModeReason: null, stack: 0 } as const;
    expect(seatLabel(out, false)).toBe('Out tonight');
    expect(seatLabel({ ...out, seatMode: 'away', seatModeReason: 'timeout' }, false)).toBe('Out tonight');
  });

  test('the live screen says they are out, and offers no deal and no sit-out', () => {
    const { connection } = connected(bustedSeated());
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('You are out of chips for tonight. You can keep watching; the next night starts with fresh stacks.');
    expect(html).toContain('Out tonight');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Deal next hand<\/button>/);
    expect(html).not.toContain('>Sit out</button>');
    expect(html).not.toContain("I&#x27;m back");
    expect(html).not.toContain('Sitting out');
    connection.dispose();
  });

  test('they send no deal or seat mode request', () => {
    const { connection, socket } = connected(bustedSeated());
    const sent = socket.sent.length;
    expect(connection.deal(5)).toBe(false);
    expect(connection.sitOut()).toBe(false);
    expect(connection.sitIn()).toBe(false);
    expect(socket.sent).toHaveLength(sent);
  });

  test('the player who won sees the other seat as out and keeps their own controls', () => {
    const base = bustedSeated();
    const { connection } = connected({ ...base, mySeat: 1 }, undefined);
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('Out tonight');
    expect(html).not.toContain('You are out of chips for tonight');
    expect(html).toContain('>Sit out</button>');
    connection.dispose();
  });
});

describe('the end of a night on the live screen (#10)', () => {
  test('keeps the final table read-only and says how the next night starts', () => {
    const { connection, socket } = connected(snapshot({ seq: 12, handStatus: 'complete' }));
    socket.closed(CLOSE_CODES.nightOver);
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('The night is over. This is how the table stood. Rejoin to start a new night with fresh stacks.');
    expect(html).toContain('>Rejoin</button>');
    expect(html).toContain('Read-only view');
    connection.dispose();
  });
});

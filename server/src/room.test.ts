import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ClientMessage, ServerMessage, TableSnapshot } from '@deadpan/shared';
import { openDb } from './db';
import { getPlayerById } from './players';
import { TableRoom, type Connection } from './room';
import { EngineAdapter } from './engine/adapter';
import { ACES_BOARD, riggedRandom, seededRandom } from './engine/test-fixtures';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

const seats = (maxSeats: number) => ({ ...DEFAULT_TABLE_SETTINGS, maxSeats });

type Intent = Extract<ClientMessage, { kind: 'hello' }>
  | Omit<Extract<ClientMessage, { kind: 'deal' }>, 'requestId'>
  | Omit<Extract<ClientMessage, { kind: 'act' }>, 'requestId'>;
const request = (message: Intent, requestId = 1): ClientMessage =>
  message.kind === 'hello' ? message : { ...message, requestId };
afterEach(() => vi.restoreAllMocks());

function client() {
  const messages: ServerMessage[] = [];
  const close = vi.fn();
  const connection: Connection = { send: (message) => messages.push(JSON.parse(JSON.stringify(message))), close };
  const snapshot = () => messages.filter((message) => message.kind === 'snapshot').at(-1)!.snapshot;
  return { connection, messages, close, snapshot, last: () => messages.at(-1) };
}
function fixture(options: ConstructorParameters<typeof TableRoom>[0] = {}) {
  const room = new TableRoom({ settings: seats(2), randomProvider: seededRandom(), ...options });
  const a = client();
  const b = client();
  let requestId = 0;
  const send = (who: typeof a, message: Intent) => room.receive(who.connection, request(message, ++requestId));
  send(a, { kind: 'hello', name: 'Alex', avatar: '🦊' });
  send(b, { kind: 'hello', name: 'Sam', avatar: '🐼' });
  const deal = () => send(a, { kind: 'deal', expectedSeq: a.snapshot().seq });
  const act = (who: typeof a, action: Extract<ClientMessage, { kind: 'act' }>['action'], seq = who.snapshot().seq) =>
    send(who, { kind: 'act', action, expectedSeq: seq });
  return { room, a, b, send, deal, act };
}

describe('TableRoom', () => {
  test('joining assigns stable SQLite player IDs and private viewer seats without dealing or advancing seq', () => {
    const { a, b } = fixture();
    expect(a.snapshot()).toMatchObject({ seq: 0, mySeat: 0, handStatus: 'waiting', preActionsEnabled: false, preAction: null });
    expect(b.snapshot()).toMatchObject({ seq: 0, mySeat: 1 });
    const ids = a.snapshot().seats.map((seat) => seat.player?.id);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[0]).not.toBe(ids[1]);
    expect(a.snapshot().seats.map((seat) => seat.player?.name)).toEqual(['Alex', 'Sam']);
    expect(a.snapshot().seats.map((seat) => seat.player?.avatar)).toEqual(['🦊', '🐼']);
  });

  test('matching an existing name (case/NFKC) continues as the same playerId, updates avatar, and never seats twice', () => {
    const db = openDb(':memory:');
    try {
      const room = new TableRoom({ db, settings: seats(4) });
      const a = client();
      room.receive(a.connection, { kind: 'hello', name: 'Mike', avatar: '🦊' });
      const mikeId = a.snapshot().seats[0]!.player!.id;

      // Same player cannot sit twice at once even via lowercase/NFKC variant.
      const dup = client();
      room.receive(dup.connection, { kind: 'hello', name: 'ｍｉｋｅ', avatar: '🐼' });
      expect(dup.last()).toMatchObject({ kind: 'error', code: 'player-in-use' });
      expect(getPlayerById(db, mikeId)?.avatar).toBe('🦊');

      // After disconnecting, re-entering "mike" with a new avatar resumes seat 0 with the same id & canonical name.
      room.disconnect(a.connection);
      const returning = client();
      room.receive(returning.connection, { kind: 'hello', name: 'mike', avatar: '🐼' });
      expect(returning.snapshot().mySeat).toBe(0);
      expect(returning.snapshot().seats[0]?.player).toMatchObject({ id: mikeId, name: 'Mike', avatar: '🐼', status: 'active' });
      expect(returning.snapshot().seats.filter((seat) => seat.player !== null)).toHaveLength(1);

      // Screens show the current players.name from SQLite.
      db.prepare('UPDATE players SET name = ? WHERE id = ?').run('Michael', mikeId);
      const b = client();
      room.receive(b.connection, { kind: 'hello', name: 'Sam', avatar: '🐻' });
      expect(b.snapshot().seats[0]?.player?.name).toBe('Michael');
    } finally {
      db.close();
    }
  });

  test('resumes by playerId and rejects unknown playerIds or full tables', () => {
    const db = openDb(':memory:');
    const { room, a } = fixture({ db });
    const alexId = a.snapshot().seats[0]!.player!.id;

    const third = client();
    room.receive(third.connection, { kind: 'hello', name: 'Casey', avatar: '🐻' });
    expect(third.last()).toMatchObject({ kind: 'error', code: 'table-full' });
    expect(db.prepare('SELECT name FROM players ORDER BY name').all()).toEqual([{ name: 'Alex' }, { name: 'Sam' }]);

    const stranger = client();
    room.receive(stranger.connection, { kind: 'hello', playerId: 'does-not-exist', avatar: '🦊' });
    expect(stranger.last()).toMatchObject({ kind: 'error', code: 'unknown-player' });

    room.disconnect(a.connection);
    const resumed = client();
    room.receive(resumed.connection, { kind: 'hello', playerId: alexId, avatar: '🦉' });
    expect(resumed.snapshot().mySeat).toBe(0);
    expect(resumed.snapshot().seats[0]?.player).toMatchObject({ id: alexId, name: 'Alex', avatar: '🦉' });
  });

  test('the room takes blinds, starting stacks, and seat count from the settings it is given', () => {
    const settings = { ...DEFAULT_TABLE_SETTINGS, smallBlind: 25, bigBlind: 50, startingStack: 5000, maxSeats: 3 };
    const { room, a, b, deal, act } = fixture({ settings });
    expect(a.snapshot()).toMatchObject({ maxSeats: 3, blinds: { small: 25, big: 50 } });
    expect(a.snapshot().seats).toHaveLength(3);
    expect(a.snapshot().seats.map((seat) => seat.player?.stack ?? null)).toEqual([5000, 5000, null]);

    const c = client(); const d = client();
    room.receive(c.connection, { kind: 'hello', name: 'Casey', avatar: '🐻' });
    expect(c.snapshot().seats[2]?.player?.stack).toBe(5000);
    room.receive(d.connection, { kind: 'hello', name: 'Drew', avatar: '🐸' });
    expect(d.last()).toMatchObject({ kind: 'error', code: 'table-full' });

    // Three-handed: seat 0 has the button, seat 1 posts 25, seat 2 posts 50.
    deal();
    expect(a.snapshot()).toMatchObject({
      buttonSeat: 0, smallBlindSeat: 1, bigBlindSeat: 2, blinds: { small: 25, big: 50 }, currentBet: 50,
      legalActions: { callAmount: 50, minRaiseTo: 100, maxRaiseTo: 5000 },
    });
    expect(a.snapshot().seats.map((seat) => seat.player?.bet)).toEqual([0, 25, 50]);
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([5000, 4975, 4950]);
    act(a, { kind: 'fold' }); act(b, { kind: 'fold' });
    expect(a.snapshot()).toMatchObject({ handStatus: 'complete', winners: [{ seat: 2, amount: 50 }] });
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([5000, 4975, 5025]);

    // The next hand moves the button and still posts the configured blinds.
    deal();
    expect(a.snapshot()).toMatchObject({ buttonSeat: 1, smallBlindSeat: 2, bigBlindSeat: 0 });
    expect(a.snapshot().seats.map((seat) => seat.player?.bet)).toEqual([50, 0, 25]);
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([4950, 4975, 5000]);
  });

  test('the room refuses settings that fail validation', () => {
    expect(() => new TableRoom({ settings: { ...DEFAULT_TABLE_SETTINGS, bigBlind: 5 } })).toThrow(/bigBlind must be above smallBlind/);
  });

  test('the room copies its settings, so a caller changing its object later cannot alter the table', () => {
    const settings = { ...DEFAULT_TABLE_SETTINGS, maxSeats: 2, startingStack: 5000 };
    const room = new TableRoom({ settings });
    const a = client(); const b = client(); const c = client();
    room.receive(a.connection, { kind: 'hello', name: 'Alex', avatar: '🦊' });
    settings.maxSeats = 9;
    settings.startingStack = 20;
    room.receive(b.connection, { kind: 'hello', name: 'Sam', avatar: '🐼' });
    expect(b.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([5000, 5000]);
    room.receive(c.connection, { kind: 'hello', name: 'Casey', avatar: '🐻' });
    expect(c.last()).toMatchObject({ kind: 'error', code: 'table-full' });
  });

  test('without settings the room uses the defaults', () => {
    const room = new TableRoom();
    const a = client();
    room.receive(a.connection, { kind: 'hello', name: 'Alex', avatar: '🦊' });
    expect(a.snapshot()).toMatchObject({ maxSeats: 9, blinds: { small: 5, big: 10 } });
    expect(a.snapshot().seats[0]?.player?.stack).toBe(1000);
  });

  test('a manual deal needs at least two connected funded players; another join does not reset anything', () => {
    const room = new TableRoom({ settings: seats(2) });
    const a = client(); const b = client();
    room.receive(a.connection, { kind: 'hello', name: 'Alex', avatar: '🦊' });
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 1 });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    room.receive(b.connection, { kind: 'hello', name: 'Sam', avatar: '🐼' });
    expect(b.snapshot().seq).toBe(0);
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 2 });
    expect(a.snapshot()).toMatchObject({ seq: 1, handStatus: 'playing', turn: { seat: 0, clock: null } });
    expect(b.snapshot().seq).toBe(1);
  });

  test('a disconnected seated player with chips blocks the deal until they return', () => {
    const room = new TableRoom({ settings: seats(3) });
    const a = client(); const b = client(); const c = client();
    room.receive(a.connection, { kind: 'hello', name: 'Alex', avatar: '🦊' });
    room.receive(b.connection, { kind: 'hello', name: 'Sam', avatar: '🐼' });
    room.receive(c.connection, { kind: 'hello', name: 'Casey', avatar: '🐻' });
    const caseyId = c.snapshot().seats[2]!.player!.id;
    room.disconnect(c.connection);
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 1 });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    const back = client();
    room.receive(back.connection, { kind: 'hello', playerId: caseyId, avatar: '🐻' });
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 2 });
    expect(a.snapshot()).toMatchObject({ seq: 1, handStatus: 'playing' });
  });

  test('rejects duplicate controllers without evicting the existing player', () => {
    const { room, a, deal, act } = fixture();
    const alexId = a.snapshot().seats[0]!.player!.id;
    const other = client();
    room.receive(other.connection, { kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(other.last()).toMatchObject({ kind: 'error', code: 'player-in-use' });
    deal(); act(a, { kind: 'call' });
    expect(a.snapshot().seq).toBe(2);
    room.receive(a.connection, { kind: 'hello', name: 'Sam', avatar: '🐼' });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'invalid-message' });
  });

  test('rejects unidentified, out-of-turn, illegal, stale, and duplicate actions without mutations', () => {
    const { room, a, b, deal, act, send } = fixture();
    const stranger = client();
    room.receive(stranger.connection, { kind: 'deal', expectedSeq: 0, requestId: 1 });
    expect(stranger.last()).toMatchObject({ kind: 'error', code: 'not-identified' });
    deal();
    const before = a.snapshot();
    act(b, { kind: 'call' });
    expect(b.last()).toMatchObject({ kind: 'error', code: 'not-your-turn' });
    act(a, { kind: 'check' });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'illegal-action' });
    expect(a.snapshot()).toEqual(before);
    act(a, { kind: 'call' }, 1);
    expect(a.snapshot().seq).toBe(2);
    act(a, { kind: 'call' }, 1);
    expect(a.last()).toMatchObject({ kind: 'error', code: 'stale-state' });
    send(b, { kind: 'deal', expectedSeq: 1 });
    expect(b.last()).toMatchObject({ kind: 'error', code: 'stale-state' });
    expect(b.snapshot().seq).toBe(2);
    act(b, { kind: 'check' });
    expect(a.snapshot()).toMatchObject({ seq: 3, street: 'flop', turn: { seat: 1, clock: null } });
  });

  test('completed fold carries stacks into a manually dealt hand with the next button', () => {
    const { a, b, deal, act, send } = fixture();
    deal();
    send(a, { kind: 'deal', expectedSeq: 1 });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    act(a, { kind: 'fold' });
    expect(a.snapshot()).toMatchObject({ seq: 2, handStatus: 'complete', turn: null, legalActions: null, pots: [] });
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([995, 1005]);
    expect(b.snapshot().winners[0]).toMatchObject({ seat: 1, amount: 10, bestCards: [] });
    deal();
    expect(a.snapshot()).toMatchObject({ seq: 3, buttonSeat: 1, street: 'preflop', winners: [] });
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([985, 1000]);
  });

  test('all-ins settle automatically, clear live bets, and stop further deals after a bust', () => {
    const { a, b, deal, act, send } = fixture({
      stacks: [100, 100],
      randomProvider: riggedRandom([['As', 'Ah'], ['Kc', 'Kd']], ACES_BOARD),
    });
    deal(); act(a, { kind: 'raise', to: 100 }); act(b, { kind: 'call' });
    expect(a.snapshot()).toMatchObject({ seq: 3, handStatus: 'complete', turn: null, pots: [], legalActions: null });
    expect(a.snapshot().board).toHaveLength(5);
    expect(a.snapshot().seats.map((seat) => seat.player?.bet)).toEqual([0, 0]);
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual([200, 0]);
    send(a, { kind: 'deal', expectedSeq: 3 });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'cannot-deal' });
    expect(a.snapshot().seq).toBe(3);
  });

  test('close releases only the controller; a fresh connection receives the same unfinished hand', () => {
    const { room, a, b, deal } = fixture();
    const alexId = a.snapshot().seats[0]!.player!.id;
    deal();
    const before = a.snapshot();
    room.disconnect(a.connection);
    const fresh = client();
    room.receive(fresh.connection, { kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(fresh.snapshot()).toEqual(before);
    expect(b.snapshot().seq).toBe(1);
    room.receive(a.connection, { kind: 'act', expectedSeq: 1, requestId: 2, action: { kind: 'fold' } });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'not-identified' });
  });

  test('outgoing JSON views never include engine state or opponents secret cards', () => {
    const { a, b, deal, act } = fixture({ randomProvider: riggedRandom([['As', 'Ah'], ['Kc', 'Kd']], ACES_BOARD) });
    deal();
    for (const [viewer, own, other] of [[a, 0, 1], [b, 1, 0]] as const) {
      const snapshot: TableSnapshot = JSON.parse(JSON.stringify(viewer.snapshot()));
      expect(snapshot.seats[own]?.player?.cards.kind).toBe('shown');
      expect(snapshot.seats[other]?.player?.cards).toEqual({ kind: 'hidden' });
      for (const key of ['deck', 'config', 'actionHistory', 'previousStates']) expect(snapshot).not.toHaveProperty(key);
      expect(Object.keys(snapshot.seats[own]!.player!).sort()).toEqual(['avatar', 'bet', 'cards', 'id', 'name', 'stack', 'status']);
    }
    act(a, { kind: 'fold' });
    expect(a.snapshot().seats[1]?.player?.cards.kind).toBe('hidden');
    expect(b.snapshot().seats[0]?.player?.cards.kind).toBe('none');
    expect(a.snapshot().winners[0]?.bestCards).toEqual([]);
  });

  test('only the requester receives a correlated reply; peers receive unsolicited updates', () => {
    const { room, a, b } = fixture();
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 40 });
    expect(a.last()).toMatchObject({ kind: 'snapshot', replyTo: 40 });
    expect(b.last()).not.toHaveProperty('replyTo');
    room.receive(a.connection, { kind: 'deal', expectedSeq: 0, requestId: 41 });
    expect(a.last()).toMatchObject({ kind: 'error', code: 'stale-state', replyTo: 41 });
  });

  test('presence changes notify peers at the same game revision and preserve the actor and chips', () => {
    const { room, a, b, deal } = fixture();
    const samId = b.snapshot().seats[1]!.player!.id;
    deal();
    const before = a.snapshot();
    room.disconnect(b.connection);
    expect(a.snapshot()).toMatchObject({ seq: before.seq, turn: before.turn, handStatus: 'playing' });
    expect(a.snapshot().seats[1]?.player?.status).toBe('disconnected');
    expect(a.snapshot().seats.map((seat) => seat.player?.stack)).toEqual(before.seats.map((seat) => seat.player?.stack));
    expect(a.last()).not.toHaveProperty('replyTo');
    const fresh = client();
    room.receive(fresh.connection, { kind: 'hello', playerId: samId, avatar: '🐼' });
    expect(a.snapshot().seats[1]?.player?.status).toBe('active');
    expect(a.snapshot().seq).toBe(before.seq);
    expect(fresh.snapshot().seq).toBe(before.seq);
  });

  test('a post-commit view failure cannot abort peer publication or falsely reject the applied action', () => {
    const { room, a, b, deal } = fixture();
    const alexId = a.snapshot().seats[0]!.player!.id;
    deal();
    const original = EngineAdapter.prototype.view;
    let fail = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(EngineAdapter.prototype, 'view').mockImplementation(function (this: EngineAdapter, seat) {
      if (seat === 0 && fail) { fail = false; throw new Error('Private view construction detail'); }
      return original.call(this, seat);
    });
    expect(() => room.receive(a.connection, { kind: 'act', expectedSeq: 1, requestId: 99, action: { kind: 'call' } })).not.toThrow();
    expect(a.close).toHaveBeenCalledOnce();
    expect(a.messages.some((message) => message.kind === 'error' && message.code === 'internal-error')).toBe(false);
    expect(b.snapshot().seq).toBe(2);
    expect(b.snapshot().seats[0]?.player).toMatchObject({ bet: 10, stack: 990, status: 'disconnected' });
    const fresh = client();
    room.receive(fresh.connection, { kind: 'hello', playerId: alexId, avatar: '🦊' });
    expect(fresh.snapshot()).toMatchObject({ seq: 2, turn: { seat: 1, clock: null } });
  });

  test('one connection throwing during send cannot prevent the other controller from seeing the committed revision', () => {
    const { room, a, b, deal } = fixture();
    deal();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(a.connection, 'send').mockImplementationOnce(() => { throw new Error('Failed socket'); });
    expect(() => room.receive(a.connection, { kind: 'act', expectedSeq: 1, requestId: 20, action: { kind: 'call' } })).not.toThrow();
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.snapshot().seq).toBe(2);
    expect(b.snapshot().seats[0]?.player?.status).toBe('disconnected');
  });
});

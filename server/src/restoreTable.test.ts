import { afterEach, describe, expect, test, vi } from 'vitest';
import { call, copyDb, deal, playerId, restartTable, sitOut, startTable, view, type Table } from './persistence.test-support';
import { openTable } from './restoreTable';
import { parseTableState, readTableState, type TableStateDocument } from './tableState';

afterEach(() => vi.restoreAllMocks());

/** A table stopped mid-hand, its saved document rewritten by `damage`. */
function damaged(damage: (saved: TableStateDocument) => unknown): Table {
  const table = startTable(3);
  for (const step of [deal, call]) step(table);
  const text = damage(parseTableState(readTableState(table.db)!));
  table.db.prepare('UPDATE table_state SET state_json = ?').run(typeof text === 'string' ? text : JSON.stringify(text));
  return table;
}
const rejected = (table: Table) =>
  table.db.prepare('SELECT state_json, reason FROM table_state_rejected').all() as { state_json: string; reason: string }[];

describe('openTable', () => {
  test('starts an empty table, writing nothing, when no table was saved', () => {
    const table = startTable(0, { settings: { maxSeats: 4 } });
    expect(readTableState(table.db)).toBeNull();
    expect(table.room.tableState).toMatchObject({ seq: 0 });
    expect(table.room.tableState.engine.engine.players.every((player) => player === null)).toBe(true);
  });

  test('restores silently when the saved table is sound', () => {
    const errors = vi.spyOn(console, 'error');
    const table = damaged((saved) => saved);
    const restarted = restartTable(table);
    expect(view(restarted)).toMatchObject({ seq: 2, handStatus: 'playing' });
    expect(rejected(restarted)).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  test.each<[string, (saved: TableStateDocument) => unknown, RegExp]>([
    ['is not JSON', (saved) => JSON.stringify(saved).slice(0, 200), /not valid JSON/],
    ['is empty', () => '', /not valid JSON/],
    ['is from a newer version', (saved) => ({ ...saved, version: 2 }), /version 2/],
    ['is from before versions', ({ version: _version, ...saved }) => saved, /version undefined/],
    ['was played with other blinds', (saved) => ({ ...saved, settings: { ...saved.settings, bigBlind: 20 } }), /bigBlind 20/],
    ['was played with another seat count', (saved) => ({ ...saved, settings: { ...saved.settings, maxSeats: 6 } }), /maxSeats 6/],
    ['holds a hand with other blinds than its settings', (saved) => ({ ...saved, engine: { ...saved.engine, engine: { ...saved.engine.engine, smallBlind: 1 } } }), /smallBlind 1/],
    ['holds a hand with too few seats', (saved) => ({
      ...saved, engine: { ...saved.engine, engine: { ...saved.engine.engine, players: saved.engine.engine.players.slice(0, 2) } },
    }), /number of seats/],
    ['seats a player who is not in the players table', (saved) => JSON.stringify(saved).replaceAll(playerId(1), 'nobody'), /nobody.*players table/],
    ['seats one player twice', (saved) => ({
      ...saved, engine: { ...saved.engine, benched: [{ ...saved.engine.engine.players[0]!, seat: 1 }] },
    }), /two seats|saved twice/],
    ['holds a card that is not a card', (saved) => JSON.stringify(saved).replace(/"hand":\["../, '"hand":["Zz'), /could not be restored/],
    ['holds a negative stack', (saved) => JSON.stringify(saved).replace('"stack":990', '"stack":-990'), /could not be restored/],
    ['holds a stack that was raised by 500', (saved) => JSON.stringify(saved).replace('"stack":990', '"stack":1490'), /chip/i],
    ['holds a pot that lost chips', (saved) => ({ ...saved, chips: saved.chips + 30 }), /chips/],
    ['holds a hand the rules library cannot read', (saved) => ({
      ...saved, engine: { ...saved.engine, engine: { ...saved.engine.engine, currentBets: null } },
    }), /could not be restored/],
  ])('starts an empty table and keeps the saved one aside when it %s', (_name, damage, reason) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = damaged(damage);
    const stored = readTableState(table.db)!;

    const restarted = restartTable(table);

    // The players are known, but nobody is seated and no hand is in progress: they sit down afresh.
    const now = view(restarted);
    expect(now).toMatchObject({ handStatus: 'waiting', seq: 0, pots: [], board: [] });
    expect(now.seats.map((seat) => seat.player?.stack)).toEqual([1000, 1000, 1000]);
    expect(rejected(restarted)).toEqual([{ state_json: stored, reason: expect.stringMatching(reason) }]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![0]).toMatch(/Could not restore the saved table/);
    expect(errors.mock.calls[0]![0]).toMatch(reason);
    // The private cards in the document never reach the log.
    expect(errors.mock.calls[0]!.join(' ')).not.toContain('"deck"');

    // Not a crash loop: the next start finds the new table, with nothing to complain about.
    deal(restarted);
    const again = restartTable(restarted);
    expect(view(again)).toMatchObject({ handStatus: 'playing', seq: 1 });
    expect(rejected(again)).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('a benched player whose stack changed is caught by the saved chip total', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = startTable(3);
    for (const step of [sitOut(2), deal]) step(table);
    const saved = parseTableState(readTableState(table.db)!);
    expect(saved.chips).toBe(3000);
    saved.engine.benched[0] = { ...saved.engine.benched[0]!, stack: 5000 };
    table.db.prepare('UPDATE table_state SET state_json = ?').run(JSON.stringify(saved));
    const restarted = restartTable(table);
    expect(view(restarted)).toMatchObject({ handStatus: 'waiting', seq: 0 });
    expect(rejected(restarted)[0]!.reason).toMatch(/7000 chips.*3000/);
  });

  test('a rejected table that nobody sits at is still not offered again at the next start', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const table = damaged(() => 'garbage');
    const db = copyDb(table.db);
    openTable({ db, settings: table.settings, nightClock: table.time.clock });
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockClear();
    const room = openTable({ db, settings: table.settings, nightClock: table.time.clock });
    expect(errors).not.toHaveBeenCalled();
    expect(room.tableState.seq).toBe(0);
  });

  test('settings changed between runs do not reach a night that is open: it restores under its own (#10)', () => {
    const table = startTable(3);
    for (const step of [deal, call]) step(table);
    const settings = { ...table.settings, turnTimeMs: 45_000, timeBankMs: 20_000, startingStack: 2000, bigBlind: 20 };
    const restarted = restartTable(table, settings);
    expect(view(restarted)).toMatchObject({
      seq: 2, handStatus: 'playing', blinds: { big: 10 },
      turn: { clock: { turnTimeMs: 30_000, turnRemainingMs: 30_000, timeBankFullMs: 60_000, timeBankRemainingMs: 60_000 } },
    });
    expect(restarted.room.tableState.settings).toEqual(table.settings);
    expect(rejected(restarted)).toEqual([]);
  });
});

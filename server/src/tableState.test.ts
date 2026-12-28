import { describe, expect, test } from 'vitest';
import { openDb } from './db';
import { EngineAdapter } from './engine/adapter';
import { seededRandom } from './engine/test-fixtures';
import {
  parseTableState, readTableState, RejectedTableState, saveTableState, setAsideTableState, TABLE_STATE_VERSION,
  type TableStateDocument,
} from './tableState';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

function document(overrides: Partial<TableStateDocument> = {}): TableStateDocument {
  const settings = { ...DEFAULT_TABLE_SETTINGS, maxSeats: 3 };
  const engine = new EngineAdapter(
    [0, 1, 2].map((seat) => ({ id: `p${seat}`, name: `P${seat}`, seat, stack: 1000 })),
    { ...settings, randomProvider: seededRandom() },
  );
  engine.deal([2]);
  return {
    version: TABLE_STATE_VERSION,
    seq: 4,
    chips: 3000,
    settings,
    engine: engine.save(),
    seatModes: { p2: { mode: 'away', reason: 'self' } },
    timeBanks: { p0: 12_000 },
    nightId: null,
    preActions: {},
    ...overrides,
  };
}
const json = (value: unknown) => JSON.stringify(value);

describe('parseTableState', () => {
  test('reads back what was written, through JSON', () => {
    const saved = document();
    expect(parseTableState(json(saved))).toEqual(JSON.parse(json(saved)));
  });

  test.each([
    ['text that is not JSON', '{"version":1,'],
    ['an empty string', ''],
    ['JSON that is not an object', '[1,2]'],
    ['null', 'null'],
  ])('refuses %s', (_name, text) => {
    expect(() => parseTableState(text)).toThrow(RejectedTableState);
  });

  test.each([0, 2, '1', null, undefined])('refuses version %j, naming it', (version) => {
    expect(() => parseTableState(json({ ...document(), version }))).toThrow(/version/i);
  });

  test.each([
    ['a negative seq', { seq: -1 }],
    ['a fractional seq', { seq: 1.5 }],
    ['a missing seq', { seq: undefined }],
    ['a missing chip total', { chips: undefined }],
    ['a negative chip total', { chips: -5 }],
    ['invalid settings', { settings: { ...DEFAULT_TABLE_SETTINGS, bigBlind: 0 } }],
    ['missing settings', { settings: undefined }],
    ['a missing engine save', { engine: undefined }],
    ['an engine save without the library snapshot', { engine: { ...document().engine, engine: null } }],
    ['an engine save without a bench', { engine: { ...document().engine, benched: undefined } }],
    ['an engine save with a bad small blind seat', { engine: { ...document().engine, smallBlindSeat: 'one' } }],
    ['an engine save with an unknown street', { engine: { ...document().engine, lastBettingStreet: 'ante' } }],
    ['seat modes that are not an object', { seatModes: [] }],
    ['an unknown seat mode', { seatModes: { p0: { mode: 'asleep', reason: 'self' } } }],
    ['a stored `playing` mode', { seatModes: { p0: { mode: 'playing', reason: null } } }],
    ['an unknown seat mode reason', { seatModes: { p0: { mode: 'away', reason: 'bored' } } }],
    ['time banks that are not an object', { timeBanks: 5 }],
    ['a time bank that is not a number', { timeBanks: { p0: 'lots' } }],
    ['a night id of the wrong type', { nightId: 7 }],
    ['pre-actions that are not an object', { preActions: [] }],
  ] as [string, Record<string, unknown>][])('refuses %s', (_name, overrides) => {
    expect(() => parseTableState(json({ ...document(), ...overrides }))).toThrow(RejectedTableState);
  });
});

describe('table_state storage', () => {
  test('there is nothing to read from a new database', () => {
    const db = openDb(':memory:');
    expect(readTableState(db)).toBeNull();
  });

  test('saving keeps one row: the latest document, its seq and when it was written', () => {
    const db = openDb(':memory:');
    saveTableState(db, document({ seq: 4 }), 1000);
    const latest = document({ seq: 5, timeBanks: {} });
    saveTableState(db, latest, 2000);
    expect(db.prepare('SELECT id, seq, updated_at FROM table_state').all()).toEqual([{ id: 1, seq: 5, updated_at: 2000 }]);
    expect(parseTableState(readTableState(db)!)).toEqual(JSON.parse(json(latest)));
  });

  test('setting the saved row aside moves it, with the reason, and leaves nothing to restore', () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO table_state (id, seq, state_json, updated_at) VALUES (1, 9, ?, 1000)').run('not json');
    setAsideTableState(db, 'not JSON', 5000);
    expect(readTableState(db)).toBeNull();
    expect(db.prepare('SELECT seq, state_json, reason, saved_at, rejected_at FROM table_state_rejected').all())
      .toEqual([{ seq: 9, state_json: 'not json', reason: 'not JSON', saved_at: 1000, rejected_at: 5000 }]);
  });

  test('setting aside twice keeps both rows', () => {
    const db = openDb(':memory:');
    for (const text of ['one', 'two']) {
      db.prepare('INSERT INTO table_state (id, seq, state_json, updated_at) VALUES (1, 0, ?, 1)').run(text);
      setAsideTableState(db, 'bad', 2);
    }
    expect(db.prepare('SELECT state_json FROM table_state_rejected ORDER BY id').all())
      .toEqual([{ state_json: 'one' }, { state_json: 'two' }]);
  });

  test('setting aside with nothing saved does nothing', () => {
    const db = openDb(':memory:');
    setAsideTableState(db, 'bad', 2);
    expect(db.prepare('SELECT count(*) AS n FROM table_state_rejected').get()).toEqual({ n: 0 });
  });
});

import type { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { CLOSE_CODES, type PlayerAction } from '@deadpan/shared';
import { FUZZ_SCALE, seededRandom } from './engine/test-fixtures';
import {
  actor, addPlayerRow, deal, join, leave, playerId, restartTable, startTable, turn, views, wait, type Step, type Table,
} from './persistence.test-support';
import { readTableState } from './tableState';

const WORLDS = 40 * FUZZ_SCALE;
const STEPS = 500;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface NightRow { id: string; started_at: number; ended_at: number | null; last_hand_ended_at: number | null; hands_played: number }
interface Books { night: NightRow; results: Record<string, number>; buyIns: Record<string, number> }

function books(db: DatabaseSync): Books[] {
  const nights = db.prepare('SELECT id, started_at, ended_at, last_hand_ended_at, hands_played FROM nights ORDER BY started_at, rowid').all() as unknown as NightRow[];
  return nights.map((night) => ({
    night: { ...night },
    results: Object.fromEntries((db.prepare('SELECT player_id, stack FROM night_results WHERE night_id = ?').all(night.id) as { player_id: string; stack: number }[])
      .map((row) => [row.player_id, row.stack])),
    buyIns: Object.fromEntries((db.prepare('SELECT player_id, SUM(amount) AS amount, COUNT(*) AS times FROM buy_ins WHERE night_id = ? GROUP BY player_id').all(night.id) as { player_id: string; amount: number; times: number }[])
      .map((row) => { expect(row.times, `buy-ins by ${row.player_id}`).toBe(1); return [row.player_id, row.amount]; })),
  }));
}
const total = (values: Record<string, number>) => Object.values(values).reduce((sum, value) => sum + value, 0);

/** A connection whose hello was refused (the table was full) is not a player at the table. */
function dropRefused(table: Table): void {
  table.clients.forEach((who, index) => {
    if (who && who.messages.at(-1)?.kind === 'error') table.clients[index] = null;
  });
}

/**
 * Several nights in a row on one database, many times over: random play
 * with plenty of all-ins, players leaving and coming back, new players taking
 * emptied seats, restarts with downtime from none to days, and the clock
 * jumping ahead. After every step the books must balance: every night's
 * results add up to its buy-ins, the chips on the table are the open night's
 * buy-ins, a finished hand's stacks are its results, nobody buys in twice or
 * comes back after losing everything, time banks never refill within a night,
 * and a night that has ended never changes again.
 */
test(`${WORLDS} worlds of several nights each: the books always balance`, () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const seen = {
    nights: 0, recorded: 0, deleted: 0, endedRunning: 0, endedAtStartup: 0, abandonedHands: 0, restarts: 0, resumed: 0,
    hands: 0, busts: 0, watcherReturns: 0, seatsRetaken: 0, clockJumps: 0, leaves: 0, tableFull: 0,
  };
  for (let seed = 1; seed <= WORLDS; seed++) {
    const random = seededRandom(seed * 104_729);
    const pick = (count: number) => Math.floor(random() * count);
    const maxSeats = 2 + pick(5);
    const people = maxSeats + 2;
    let table = startTable(0, { settings: { maxSeats, startingStack: 100 + 10 * pick(40) }, seed });
    for (let index = maxSeats; index < people; index++) addPlayerRow(table.db, index);

    /** Ended nights as first seen, to prove they never change. */
    const closed = new Map<string, string>();
    let previous: Books[] = [];
    let previousOpen: string | null = null;
    /** Per night: who has lost everything, and each player's time bank when last looked at. */
    const out = new Map<string, Set<string>>();
    let banks: { night: string | null; left: Record<string, number> } = { night: null, left: {} };
    let wasPlaying = false;

    for (let step = 0; step < STEPS; step++) {
      const context = `world ${seed}, step ${step}`;
      const before = views(table);
      const now = before.find((snapshot) => snapshot !== null) ?? null;
      const connected = table.clients.flatMap((who, index) => (who ? [index] : []));
      const absent = [...Array(people).keys()].filter((index) => !table.clients[index]);
      const seatedAndConnected = before.some((snapshot) => snapshot !== null && snapshot.mySeat !== null);

      // Someone who is away from their seat comes back more often than a stranger turns up.
      const saved = table.room.tableState.engine;
      const holders = new Set([...saved.engine.players, ...saved.benched].flatMap((player) => (player ? [player.id] : [])));
      const away = absent.filter((index) => holders.has(playerId(index)));
      const arrival = () => (away.length > 0 && random() < 0.8 ? away[pick(away.length)]! : absent[pick(absent.length)]!);

      let next: Step | 'restart' | 'jump';
      const roll = random();
      if (connected.length < 2 && absent.length > 0) next = join(arrival());
      else if (roll < 0.05 && absent.length > 0) next = join(arrival());
      else if (roll < 0.07 && connected.length > 0) { seen.leaves++; next = leave(connected[pick(connected.length)]!); }
      else if (roll < 0.09) next = wait([1_000, 30_000, 2 * MINUTE, 20 * MINUTE, HOUR, 2 * HOUR + 59 * MINUTE, 3 * HOUR][pick(7)]!);
      else if (roll < 0.1) next = 'jump';
      else if (roll < 0.13) next = 'restart';
      else if (!now || now.handStatus !== 'playing') {
        // With one player holding every chip the night is played out: a newcomer buys in, or everyone goes home.
        const funded = now ? now.seats.filter((seat) => seat.player && seat.player.stack > 0).length : 0;
        if (funded >= 2) next = seatedAndConnected ? deal : wait(1_000);
        else if (absent.length > 0 && random() < 0.6) next = join(absent[pick(absent.length)]!);
        else next = wait(3 * HOUR);
      }
      else {
        const legal = before[actor(now)!]?.legalActions;
        if (!legal) next = wait(100_000);
        else {
          const choices: PlayerAction[] = [];
          if (legal.canFold) choices.push({ kind: 'fold' });
          if (legal.canCheck) choices.push(...Array<PlayerAction>(4).fill({ kind: 'check' }));
          if (legal.callAmount > 0) choices.push(...Array<PlayerAction>(5).fill({ kind: 'call' }));
          if (legal.maxRaiseTo !== null) choices.push(...Array<PlayerAction>(3).fill({ kind: 'raise', to: legal.maxRaiseTo }));
          next = turn(choices[pick(choices.length)]!);
        }
      }

      let endedAtStartup = false;
      if (next === 'restart') {
        const downtime = [0, 5 * MINUTE, HOUR, 2 * HOUR + 59 * MINUTE, 3 * HOUR, 50 * HOUR][pick(6)]!;
        const open = table.room.nightId;
        table.room.close();
        table = restartTable(table, table.settings, downtime);
        seen.restarts++;
        // Whoever was connected came back. If the night ended during the downtime they sat down at a new one.
        const still = open !== null && books(table.db).some(({ night }) => night.id === open && night.ended_at === null);
        if (open !== null && still) seen.resumed++;
        if (open !== null && !still) { seen.endedAtStartup++; endedAtStartup = true; }
        expect(table.closes, context).toEqual([]);
      } else if (next === 'jump') {
        // The clock runs ahead with no timer firing, as after a suspended machine; the next check or hello catches up.
        seen.clockJumps++;
        table.time.skip([10 * MINUTE, 2 * HOUR, 4 * HOUR][pick(3)]!);
      } else {
        table.closes.length = 0;
        next(table);
      }
      if (table.clients.some((who) => who?.messages.at(-1)?.kind === 'error' && who.messages.at(-1) !== undefined
        && (who.messages.at(-1) as { code?: string }).code === 'table-full')) seen.tableFull++;
      dropRefused(table);

      // ---- The books, after every step. ----
      const all = books(table.db);
      const open = all.filter(({ night }) => night.ended_at === null);
      expect(open.length, context).toBeLessThanOrEqual(1);
      const tonight = open[0] ?? null;
      expect(table.room.nightId, context).toBe(tonight?.night.id ?? null);
      const document = table.room.tableState;

      for (const { night, results, buyIns } of all) {
        // No chip appears or vanishes in any night, open or ended, and results exist exactly for those who bought in.
        expect(total(results), `${context}, night ${night.id}`).toBe(total(buyIns));
        expect(Object.keys(results).sort(), context).toEqual(Object.keys(buyIns).sort());
        if (night.ended_at !== null) {
          expect(night.hands_played, context).toBeGreaterThan(0);
          expect(night.ended_at, context).toBe(night.last_hand_ended_at);
          const text = JSON.stringify({ night, results, buyIns });
          if (!closed.has(night.id)) {
            closed.set(night.id, text);
            seen.recorded++;
          }
          expect(text, `${context}: an ended night changed`).toBe(closed.get(night.id));
        }
      }
      // A night that is gone was deleted because no hand finished in it; one that ended finished at most the hand in progress.
      for (const was of previous.filter(({ night }) => night.ended_at === null)) {
        const is = all.find(({ night }) => night.id === was.night.id);
        if (!is) {
          expect(was.night.hands_played, `${context}: a night with hands was deleted`).toBe(0);
          seen.deleted++;
        } else {
          expect(is.night.hands_played - was.night.hands_played, context).toBeGreaterThanOrEqual(0);
          expect(is.night.hands_played - was.night.hands_played, context).toBeLessThanOrEqual(1);
          if (is.night.hands_played > was.night.hands_played) seen.hands++;
          if (is.night.ended_at !== null && wasPlaying && is.night.hands_played === was.night.hands_played) seen.abandonedHands++;
        }
      }
      if (previousOpen !== null && tonight?.night.id !== previousOpen && !endedAtStartup && next !== 'restart') {
        // The night ended while the server ran: everyone connected was sent the night-over close.
        seen.endedRunning++;
        expect(table.closes.length, context).toBeGreaterThan(0);
        expect(table.closes.every((close) => close.code === CLOSE_CODES.nightOver), context).toBe(true);
      }
      if (tonight && tonight.night.id !== previousOpen) seen.nights++;

      if (!tonight) {
        // No night, no table: nothing saved, nobody seated, nobody connected.
        expect(readTableState(table.db), context).toBeNull();
        expect(document.chips, context).toBe(0);
        expect(table.clients.every((who) => who === null), context).toBe(true);
      } else {
        expect(document.chips, context).toBe(total(tonight.buyIns));
        expect(JSON.parse(readTableState(table.db)!).nightId, context).toBe(tonight.night.id);
        const after = views(table);
        const shown = after.find((snapshot) => snapshot !== null) ?? null;
        const lost = out.get(tonight.night.id) ?? new Set<string>();
        out.set(tonight.night.id, lost);
        for (const [id, stack] of Object.entries(tonight.results)) if (stack === 0) { if (!lost.has(id)) seen.busts++; lost.add(id); }
        if (shown) {
          for (const seat of shown.seats) {
            if (!seat.player) continue;
            // Between hands every stack is its result. Nobody who lost everything has chips again tonight.
            if (shown.handStatus !== 'playing') expect(tonight.results[seat.player.id], `${context}, ${seat.player.id}`).toBe(seat.player.stack);
            if (lost.has(seat.player.id)) expect(seat.player.stack + seat.player.bet, `${context}: ${seat.player.id} is back`).toBe(0);
            expect(tonight.buyIns[seat.player.id], context).toBeDefined();
            if (playerId(seat.index) !== seat.player.id && lost.has(playerId(seat.index))) seen.seatsRetaken++;
          }
          after.forEach((snapshot, index) => {
            if (snapshot && snapshot.mySeat === null) {
              expect(lost.has(playerId(index)), `${context}: ${playerId(index)} watches without having lost`).toBe(true);
              if (typeof next === 'function' && before[index] === null) seen.watcherReturns++;
            }
          });
        }
        // One time bank per player per night: it only goes down while the night lasts.
        if (banks.night !== tonight.night.id) banks = { night: tonight.night.id, left: {} };
        for (const [id, left] of Object.entries(document.timeBanks)) {
          expect(left, `${context}: ${id}'s time bank grew`).toBeLessThanOrEqual(banks.left[id] ?? table.settings.timeBankMs);
          banks.left[id] = left;
        }
        wasPlaying = shown?.handStatus === 'playing';
      }
      if (!tonight) wasPlaying = false;
      previous = all;
      previousOpen = tonight?.night.id ?? null;
    }
  }
  // The random worlds really did reach the cases this is about.
  expect(seen.nights).toBeGreaterThan(WORLDS * 2);
  expect(seen.hands).toBeGreaterThan(500);
  for (const [name, times] of Object.entries(seen)) expect(times, name).toBeGreaterThan(10);
}, 120_000 * FUZZ_SCALE);

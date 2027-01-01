import { expect, test } from 'vitest';
import type { PlayerAction, SeatMode, TableSnapshot } from '@deadpan/shared';
import { FUZZ_SCALE, seededRandom } from './engine/test-fixtures';
import {
  actor, admin, chips, deal, join, leave, playerId, sitIn, sitOut, startTable, turn, views, wait, type Step,
} from './persistence.test-support';
import { actsAtOnce } from './seatModes';
import { readTableState } from './tableState';

const TABLES = 150 * FUZZ_SCALE;
const STEPS = 80;
const MODES: SeatMode[] = ['playing', 'away', 'away', 'auto-fold'];

const stacksOf = (snapshot: TableSnapshot) => snapshot.seats.map((seat) => seat.player?.stack ?? 0);
const modeOf = (snapshot: TableSnapshot, index: number) => {
  const { seatMode, seatModeReason } = snapshot.seats[index]!.player!;
  return { mode: seatMode, reason: seatModeReason };
};

/**
 * Many random nights of players leaving, timing out, sitting out, coming back
 * and being set away or auto-fold, mid-hand and between hands (#49). After
 * every step: the clock is never on a seat the room plays for, a hand in
 * progress always has someone on the clock, nothing the room does for a seat
 * costs that seat a chip, no chip appears or vanishes, and the database holds
 * the table exactly as it is in memory. Every hand left running then ends
 * with nobody touching it.
 */
test(`${TABLES} random tables: nobody waits for a seat the room plays for, and it never costs them a chip`, () => {
  const seen = { hands: 0, timeouts: 0, actedFor: 0, chains: 0, selfThenTimeout: 0, backMidHand: 0, autoFold: 0, endedUnattended: 0 };
  for (let seed = 1; seed <= TABLES; seed++) {
    const random = seededRandom(seed * 104_729);
    const pick = (count: number) => Math.floor(random() * count);
    const maxSeats = 2 + pick(8);
    const count = 2 + pick(maxSeats - 1);
    const stacks = Array.from({ length: maxSeats }, () => 20 + pick(1500));
    const table = startTable(count, { settings: { maxSeats }, stacks, seed });
    let seated = count;

    /** Everything that must hold whenever the table is at rest. */
    const check = (context: string): TableSnapshot => {
      const now = views(table).find((snapshot) => snapshot !== null)!;
      // Every chip on the table was bought in tonight (#10): a player who lost everything left none
      // behind, and one who took over an emptied seat bought in for that seat's stack.
      const { boughtIn } = table.db.prepare('SELECT SUM(amount) AS boughtIn FROM buy_ins').get() as { boughtIn: number };
      expect(chips(now), context).toBe(boughtIn);
      expect(readTableState(table.db), context).toBe(JSON.stringify(table.room.tableState));
      const { running } = table.room.turnClockState;
      if (now.handStatus === 'playing') {
        // A hand in progress is always waiting on exactly one player, and that player takes their own turns.
        expect(now.turn, context).not.toBeNull();
        expect(actsAtOnce(modeOf(now, now.turn!.seat)), context).toBeNull();
        expect(now.turn!.clock, context).not.toBeNull();
        expect(running, context).toEqual({ playerId: now.seats[now.turn!.seat]!.player!.id, seat: now.turn!.seat });
        expect(table.time.live(), context).toHaveLength(1);
      } else {
        expect(now.turn, context).toBeNull();
        expect(running, context).toBeNull();
        expect(table.time.live(), context).toHaveLength(0);
      }
      return now;
    };

    for (let step = 0; step < STEPS; step++) {
      const context = `table ${seed}, step ${step}`;
      const allBefore = views(table);
      const before = allBefore.find((snapshot) => snapshot !== null)!;
      const playing = before.handStatus === 'playing';
      const connected = table.clients.flatMap((who, index) => (who ? [index] : []));
      const absent = table.clients.flatMap((who, index) => (who ? [] : [index]));
      const someone = () => connected[pick(connected.length)]!;
      /** The one seat whose own decision this step is, if any; only it may put chips in. */
      let human: number | null = null;
      /** Time passing can run out several clocks one after another, each its own revision. */
      let waited = false;
      const side = (): Step | null => {
        const roll = random();
        if (roll < 0.03 && seated < maxSeats) return join(seated++);
        if (roll < 0.11) {
          const index = someone();
          // A player who is out for the night (#10) has no seat and no mode to change.
          const mine = allBefore[index]!.mySeat;
          if (mine === null) return null;
          if (before.seats[mine]!.player!.seatMode === 'playing') return sitOut(index);
          if (playing && before.seats[mine]!.player!.status !== 'sitting-out') seen.backMidHand++;
          return sitIn(index);
        }
        if (roll < 0.15 && connected.length > 1) return leave(connected[1 + pick(connected.length - 1)]!);
        if (roll < 0.22 && absent.length > 0) return join(absent[pick(absent.length)]!);
        if (roll < 0.27) {
          const index = pick(seated);
          return before.seats.some((seat) => seat.player?.id === playerId(index)) ? admin(index, MODES[pick(MODES.length)]!) : null;
        }
        if (roll < 0.31) { waited = true; return wait(pick(100_000)); }
        // The player to act walks away from the table without a word.
        if (roll < 0.37 && playing) { waited = true; return wait(100_000); }
        return null;
      };
      let next: Step = side() ?? deal;
      if (playing && next === deal) {
        const legal = allBefore[actor(before)!]?.legalActions;
        if (!legal) {
          waited = true;
          next = wait(100_000);
        } else {
          const choices: PlayerAction[] = [];
          if (legal.canFold) choices.push({ kind: 'fold' });
          if (legal.canCheck) choices.push(...Array<PlayerAction>(6).fill({ kind: 'check' }));
          if (legal.callAmount > 0) choices.push(...Array<PlayerAction>(6).fill({ kind: 'call' }));
          if (legal.minRaiseTo !== null && legal.maxRaiseTo !== null) {
            const to = random() < 0.3 ? legal.maxRaiseTo : legal.minRaiseTo + pick(legal.maxRaiseTo - legal.minRaiseTo + 1);
            choices.push(...Array<PlayerAction>(3).fill({ kind: 'raise', to }));
          }
          human = before.turn!.seat;
          next = turn(choices[pick(choices.length)]!);
        }
      }
      // Only a seated player can ask for a deal; when only players who are out are connected, time passes instead.
      if (next === deal && !allBefore.some((snapshot) => snapshot !== null && snapshot.mySeat !== null)) next = wait(1_000);
      if (next === deal) seen.hands++;

      next(table);
      const after = check(context);

      if (next !== deal) {
        // Whatever the room did for other seats in this step, it put none of their chips in.
        stacksOf(before).forEach((stack, index) => {
          if (index !== human) expect(after.seats[index]!.player?.stack ?? 0, `${context}, seat ${index}`).toBeGreaterThanOrEqual(stack);
        });
      }
      if (playing) {
        const revisions = after.seq - before.seq;
        // Any one request or timeout is one revision, however many seats the room then played for.
        if (!waited) expect(revisions, context).toBeLessThanOrEqual(1);
        const moved = (index: number) => {
          const was = before.seats[index]!.player;
          const is = after.seats[index]!.player;
          return was && is && (was.status === 'active' || was.status === 'disconnected') && index !== human
            && actsAtOnce(modeOf(after, index)) !== null && (is.status === 'folded' || after.street !== before.street || after.handStatus !== 'playing');
        };
        const actedFor = before.seats.filter((seat) => moved(seat.index)).length;
        if (revisions === 1 && actedFor > 0) seen.actedFor++;
        if (revisions === 1 && actedFor > 1) seen.chains++;
        before.seats.forEach((seat) => {
          if (!seat.player) return;
          const now = after.seats[seat.index]!.player!;
          if (seat.player.seatModeReason === 'self' && now.seatModeReason === 'timeout') seen.selfThenTimeout++;
          if (seat.player.seatModeReason !== 'timeout' && now.seatModeReason === 'timeout') seen.timeouts++;
        });
        if (after.seats.some((seat) => seat.player?.seatMode === 'auto-fold')) seen.autoFold++;
      }
    }

    // Everyone walks away. The hand still ends: each player left is waited for once, then played for.
    for (let waits = 0; waits <= maxSeats; waits++) {
      const now = check(`table ${seed}, walking away`);
      if (now.handStatus !== 'playing') break;
      expect(waits, `table ${seed} never finished its hand`).toBeLessThan(maxSeats);
      wait(100_000)(table);
      if (waits === 0) seen.endedUnattended++;
    }
  }
  // The random nights really did reach the cases this is about.
  expect(seen.hands).toBeGreaterThan(1000);
  for (const [name, times] of Object.entries(seen)) expect(times, name).toBeGreaterThan(15);
}, 60_000 * FUZZ_SCALE);

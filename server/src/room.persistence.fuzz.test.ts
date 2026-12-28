import { expect, test } from 'vitest';
import type { PlayerAction, SeatMode } from '@deadpan/shared';
import { seededRandom } from './engine/test-fixtures';
import {
  admin, chips, deal, join, leave, restartTable, sitIn, sitOut, startTable, turn, view, views, wait, withoutClock, type Step,
} from './persistence.test-support';

const TABLES = 100;
const STEPS = 60;
const MODES: SeatMode[] = ['playing', 'away', 'auto-fold'];

/**
 * Many random nights. Two copies of each table take the same steps: one runs
 * without stopping, the other is stopped and started again from its database
 * at random moments, sometimes several times in a row. Every player's view
 * must stay the same in both, and no chip may appear or vanish.
 */
test(`${TABLES} random tables, restarted at random points, never differ from ones that kept running`, () => {
  // `hands` counts deals asked for, refused ones included.
  const seen = { hands: 0, restarts: 0, midHand: 0, benched: 0, autoFold: 0, timeouts: 0, sidePots: 0, joins: 0, disconnected: 0 };
  for (let seed = 1; seed <= TABLES; seed++) {
    const random = seededRandom(seed * 7919);
    const pick = (count: number) => Math.floor(random() * count);
    const maxSeats = 2 + pick(8);
    const count = 2 + pick(maxSeats - 1);
    const stacks = Array.from({ length: maxSeats }, () => 20 + pick(1500));
    const control = startTable(count, { settings: { maxSeats }, stacks, seed });
    let restarted = restartTable(control);
    let seated = count;
    const context = (step: number) => `table ${seed}, step ${step}`;

    for (let step = 0; step < STEPS; step++) {
      const allBefore = views(control);
      const now = allBefore.find((snapshot) => snapshot !== null)!;
      const connected = control.clients.flatMap((who, index) => (who ? [index] : []));
      const absent = control.clients.flatMap((who, index) => (who ? [] : [index]));
      const someone = () => connected[pick(connected.length)]!;
      const side = (): Step | null => {
        const roll = random();
        if (roll < 0.04 && seated < maxSeats) { seen.joins++; return join(seated++); }
        if (roll < 0.09) {
          const index = someone();
          return now.seats[index]!.player!.seatMode === 'playing' ? sitOut(index) : sitIn(index);
        }
        if (roll < 0.13 && connected.length > 1) return leave(connected[1 + pick(connected.length - 1)]!);
        if (roll < 0.19 && absent.length > 0) return join(absent[pick(absent.length)]!);
        if (roll < 0.22) return admin(pick(seated), MODES[pick(MODES.length)]!);
        if (roll < 0.26) return wait(pick(100_000));
        return null;
      };
      let next: Step = side() ?? deal;
      if (now.handStatus === 'playing' && next === deal) {
        const actor = now.turn!.seat;
        const legal = allBefore[actor]?.legalActions;
        if (!legal) {
          // The player to act is not connected: their clock runs out.
          seen.timeouts++;
          next = wait(100_000);
        } else {
          const choices: PlayerAction[] = [];
          if (legal.canFold) choices.push({ kind: 'fold' });
          if (legal.canCheck) choices.push(...Array<PlayerAction>(5).fill({ kind: 'check' }));
          if (legal.callAmount > 0) choices.push(...Array<PlayerAction>(5).fill({ kind: 'call' }));
          if (legal.minRaiseTo !== null && legal.maxRaiseTo !== null) {
            const to = random() < 0.3 ? legal.maxRaiseTo : legal.minRaiseTo + pick(legal.maxRaiseTo - legal.minRaiseTo + 1);
            choices.push(...Array<PlayerAction>(3).fill({ kind: 'raise', to }));
          }
          next = turn(choices[pick(choices.length)]!);
        }
      }
      if (next === deal) seen.hands++;

      next(control);
      next(restarted);
      const allAfter = views(control);
      expect(views(restarted), context(step)).toEqual(allAfter);

      const after = allAfter.find((snapshot) => snapshot !== null)!;
      expect(chips(after), context(step)).toBe(stacks.slice(0, seated).reduce((sum, stack) => sum + stack, 0));
      if (after.pots.length > 1) seen.sidePots++;

      for (let again = random(); again < 0.12; again = random()) {
        restarted = restartTable(restarted);
        seen.restarts++;
        if (after.handStatus === 'playing') seen.midHand++;
        if (after.handStatus === 'playing' && after.seats.some((seat) => seat.player?.seatMode === 'away' && seat.player.status === 'sitting-out')) seen.benched++;
        if (after.seats.some((seat) => seat.player?.seatMode === 'auto-fold')) seen.autoFold++;
        if (absent.length > 0) seen.disconnected++;
        expect(withoutClock(views(restarted)), context(step)).toEqual(withoutClock(views(control)));
        control.room.rearmTurnClock();
        expect(views(restarted), context(step)).toEqual(views(control));
        expect(chips(view(restarted)), context(step)).toBe(chips(after));
      }
    }
  }
  // The random nights really did reach the cases this is about.
  expect(seen.hands).toBeGreaterThan(1000);
  expect(seen.restarts).toBeGreaterThan(500);
  expect(seen.midHand).toBeGreaterThan(200);
  for (const [name, times] of Object.entries(seen)) expect(times, name).toBeGreaterThan(50);
}, 60_000);

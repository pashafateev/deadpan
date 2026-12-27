import { describe, expect, test } from 'vitest';
import { EngineAdapter } from './adapter';
import { nextButtonSeat } from './button';
import { seededRandom } from './test-fixtures';

const SMALL = 5;
const BIG = 10;

interface Table {
  engine: EngineAdapter;
  /** Seats that sit the next hand out, as the room passes them to `deal`. */
  away: Set<number>;
  chips: number;
}

function table(seats: readonly number[], maxSeats = 9, stack = 1000, seed = 1): Table {
  const engine = new EngineAdapter(
    seats.map((seat) => ({ id: `p${seat}`, name: `Player ${seat}`, seat, stack })),
    { smallBlind: SMALL, bigBlind: BIG, maxSeats, randomProvider: seededRandom(seed) },
  );
  return { engine, away: new Set(), chips: seats.length * stack };
}

function sit(t: Table, seat: number, stack = 1000): void {
  t.engine.sit({ id: `p${seat}`, name: `Player ${seat}`, seat, stack });
  t.chips += stack;
}

/** Seated, has chips, and not away: the seats the next hand is dealt to. */
function dealtIn(t: Table): number[] {
  return t.engine.view(null).seats
    .filter((seat) => seat.player && seat.player.stack > 0 && !t.away.has(seat.index))
    .map((seat) => seat.index);
}

function chipsOnTable(t: Table): number {
  const view = t.engine.view(null);
  return view.seats.reduce((sum, seat) => sum + (seat.player ? seat.player.stack + seat.player.bet : 0), 0)
    + view.pots.reduce((sum, pot) => sum + pot.amount, 0);
}

interface Hand { button: number; smallBlind: number; bigBlind: number; dealtIn: number[] }

/** Deals one hand and checks everything that must hold for any hand at any table. */
function deal(t: Table): Hand {
  const before = t.engine.view(null);
  const seats = dealtIn(t);
  t.engine.deal([...t.away]);
  const view = t.engine.view(null);
  const { buttonSeat, smallBlindSeat, bigBlindSeat } = view;
  expect(seats, 'button is on a dealt-in seat').toContain(buttonSeat);
  expect(seats, 'small blind is a dealt-in seat').toContain(smallBlindSeat);
  expect(seats, 'big blind is a dealt-in seat').toContain(bigBlindSeat);
  if (seats.length === 2) {
    expect(smallBlindSeat, 'heads-up: the button posts the small blind').toBe(buttonSeat);
    expect(bigBlindSeat).not.toBe(buttonSeat);
  } else {
    expect(smallBlindSeat, 'small blind is the next dealt-in seat after the button').toBe(nextButtonSeat(buttonSeat, seats));
    expect(bigBlindSeat, 'big blind is the next dealt-in seat after the small blind').toBe(nextButtonSeat(smallBlindSeat, seats));
  }
  // Cards go to exactly the dealt-in seats.
  const withCards = view.seats.filter((seat) => seat.player && seat.player.cards.kind !== 'none').map((seat) => seat.index);
  expect(withCards).toEqual(seats);
  if (view.handStatus === 'playing') {
    // Exactly two blinds are posted, each by its own seat, short stacks posting what they have.
    const bets = view.seats.filter((seat) => seat.player && seat.player.bet > 0).map((seat) => [seat.index, seat.player!.bet]);
    const stackBefore = (seat: number) => before.seats[seat]!.player!.stack;
    expect(bets.sort()).toEqual([
      [smallBlindSeat!, Math.min(SMALL, stackBefore(smallBlindSeat!))],
      [bigBlindSeat!, Math.min(BIG, stackBefore(bigBlindSeat!))],
    ].sort());
  }
  expect(chipsOnTable(t), 'chips are conserved at the deal').toBe(t.chips);
  return { button: buttonSeat!, smallBlind: smallBlindSeat!, bigBlind: bigBlindSeat!, dealtIn: seats };
}

/** Plays the hand out. `choose` picks each action; the default checks or calls. */
function finish(t: Table, choose: (legal: NonNullable<ReturnType<EngineAdapter['view']>['legalActions']>) => 'fold' | 'passive' | 'all-in' = () => 'passive'): void {
  for (let step = 0; t.engine.view(null).handStatus === 'playing'; step++) {
    expect(step).toBeLessThan(200);
    const seat = t.engine.view(null).turn!.seat;
    const legal = t.engine.view(seat).legalActions!;
    const choice = choose(legal);
    if (choice === 'all-in' && legal.maxRaiseTo !== null) t.engine.act(seat, { kind: 'raise', to: legal.maxRaiseTo });
    else if (choice === 'fold' && !legal.canCheck) t.engine.act(seat, { kind: 'fold' });
    else t.engine.act(seat, { kind: legal.canCheck ? 'check' : 'call' });
    expect(chipsOnTable(t), 'chips are conserved after every action').toBe(t.chips);
  }
}

/** Everyone folds to the big blind, so stacks move only by the blinds. */
const foldAround = (t: Table) => finish(t, () => 'fold');

function play(t: Table, hands: number): Hand[] {
  return Array.from({ length: hands }, () => {
    const hand = deal(t);
    foldAround(t);
    return hand;
  });
}

const count = (seats: number[]) => Object.fromEntries([...new Set(seats)].sort().map((seat) => [seat, seats.filter((s) => s === seat).length]));

describe('button rotation (#43)', () => {
  test('nine hands, three players at a 9-seat table: each posts each blind three times', () => {
    const hands = play(table([0, 1, 2]), 9);
    expect(hands.map((hand) => hand.button)).toEqual([0, 1, 2, 0, 1, 2, 0, 1, 2]);
    expect(count(hands.map((hand) => hand.bigBlind))).toEqual({ 0: 3, 1: 3, 2: 3 });
    expect(count(hands.map((hand) => hand.smallBlind))).toEqual({ 0: 3, 1: 3, 2: 3 });
    expect(count(hands.map((hand) => hand.button))).toEqual({ 0: 3, 1: 3, 2: 3 });
  });

  test('the same holds for three players spread around the table', () => {
    const hands = play(table([1, 4, 8]), 9);
    expect(hands.map((hand) => hand.button)).toEqual([1, 4, 8, 1, 4, 8, 1, 4, 8]);
    expect(count(hands.map((hand) => hand.bigBlind))).toEqual({ 1: 3, 4: 3, 8: 3 });
    expect(count(hands.map((hand) => hand.smallBlind))).toEqual({ 1: 3, 4: 3, 8: 3 });
  });

  test('four players with one away throughout: the other three share the blinds equally', () => {
    const t = table([0, 1, 2, 3]);
    t.away.add(1);
    const hands = play(t, 9);
    expect(hands.map((hand) => hand.button)).toEqual([0, 2, 3, 0, 2, 3, 0, 2, 3]);
    expect(count(hands.map((hand) => hand.bigBlind))).toEqual({ 0: 3, 2: 3, 3: 3 });
    expect(count(hands.map((hand) => hand.smallBlind))).toEqual({ 0: 3, 2: 3, 3: 3 });
    // The away seat keeps its chips and is shown sitting out.
    expect(t.engine.view(null).seats[1]?.player).toMatchObject({ stack: 1000, status: 'sitting-out', cards: { kind: 'none' } });
    expect(t.engine.view(1).mySeat).toBe(1);
  });

  test('an auto-fold seat is dealt in and takes the button and blinds in turn', () => {
    // The room passes only away seats to deal; an auto-fold seat is dealt in and folded by the room.
    const hands = play(table([0, 3, 6]), 3);
    expect(hands.map((hand) => [hand.button, hand.smallBlind, hand.bigBlind])).toEqual([[0, 3, 6], [3, 6, 0], [6, 0, 3]]);
  });

  test('a player who joins between hands is in the rotation from the next hand', () => {
    const t = table([0, 2, 5]);
    expect(play(t, 2).map((hand) => hand.button)).toEqual([0, 2]);
    sit(t, 3);
    // Seat 3 is the next dealt-in seat after the button on seat 2.
    expect(play(t, 5).map((hand) => [hand.button, hand.smallBlind, hand.bigBlind]))
      .toEqual([[3, 5, 0], [5, 0, 2], [0, 2, 3], [2, 3, 5], [3, 5, 0]]);
  });

  test('a player who joins during a hand waits for the next one', () => {
    const t = table([0, 2, 5]);
    deal(t);
    sit(t, 1);
    expect(t.engine.view(null).seats[1]?.player).toMatchObject({ stack: 1000, status: 'sitting-out', cards: { kind: 'none' } });
    foldAround(t);
    expect(play(t, 4).map((hand) => hand.button)).toEqual([1, 2, 5, 0]);
  });

  test('a player who busts drops out of the rotation', () => {
    const t = table([0, 1, 2, 3], 9, 1000, 7);
    play(t, 1); // button 0
    deal(t); // button 1
    finish(t, () => 'all-in');
    const busted = t.engine.view(null).seats.filter((seat) => seat.player?.stack === 0).map((seat) => seat.index);
    expect(busted.length).toBeGreaterThan(0);
    const left = dealtIn(t);
    expect(left.length).toBe(4 - busted.length);
    if (left.length >= 2) {
      const next = deal(t);
      expect(next.button).toBe(nextButtonSeat(1, left));
      expect(next.dealtIn).toEqual(left);
    }
  });

  test('the button holder busting passes the button to the next dealt-in seat', () => {
    let seen = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const t = table([0, 2, 5, 7], 9, 1000, seed);
      for (let hand = 0; hand < 30 && dealtIn(t).length >= 2; hand++) {
        const { button } = deal(t);
        // The first two to act go all-in and everyone else folds.
        let actions = 0;
        finish(t, () => (actions++ < 2 ? 'all-in' : 'fold'));
        const left = dealtIn(t);
        if (t.engine.view(null).seats[button]!.player!.stack > 0 || left.length < 2) continue;
        expect(left).not.toContain(button);
        const next = deal(t);
        // Down to two players the library's heads-up rule may give the button to the last big blind instead.
        if (left.length > 2) {
          expect(next.button, `seed ${seed} hand ${hand}`).toBe(nextButtonSeat(button, left));
          seen++;
        }
        foldAround(t);
      }
    }
    expect(seen).toBeGreaterThan(3);
  });

  test('a player who goes away misses their blinds and rejoins the rotation in seat order', () => {
    const t = table([0, 1, 2, 3]);
    expect(play(t, 2).map((hand) => hand.button)).toEqual([0, 1]);
    t.away.add(3);
    // Seat 3 would have been small blind then button; the button moves on without a dead blind.
    expect(play(t, 2).map((hand) => [hand.button, hand.smallBlind, hand.bigBlind])).toEqual([[2, 0, 1], [0, 1, 2]]);
    t.away.delete(3);
    expect(play(t, 4).map((hand) => [hand.button, hand.smallBlind, hand.bigBlind]))
      .toEqual([[1, 2, 3], [2, 3, 0], [3, 0, 1], [0, 1, 2]]);
    expect(t.engine.view(null).seats[3]?.player?.status).not.toBe('sitting-out');
  });

  test('the button holder going away passes the button to the next dealt-in seat', () => {
    const t = table([0, 4, 6, 8]);
    expect(play(t, 2).map((hand) => hand.button)).toEqual([0, 4]);
    t.away.add(4);
    expect(play(t, 3).map((hand) => hand.button)).toEqual([6, 8, 0]);
    t.away.delete(4);
    expect(play(t, 2).map((hand) => hand.button)).toEqual([4, 6]);
  });

  test('three players shrink to two and grow back, keeping the heads-up rule in between', () => {
    const t = table([0, 3, 7]);
    expect(play(t, 2).map((hand) => [hand.button, hand.smallBlind, hand.bigBlind])).toEqual([[0, 3, 7], [3, 7, 0]]);
    t.away.add(7);
    // Heads-up with a third player away: the button posts the small blind and acts first preflop, last after.
    const first = deal(t);
    expect(first.smallBlind).toBe(first.button);
    expect(t.engine.view(null).turn?.seat).toBe(first.button);
    t.engine.act(first.button, { kind: 'call' });
    t.engine.act(first.bigBlind, { kind: 'check' });
    expect(t.engine.view(null)).toMatchObject({ street: 'flop', turn: { seat: first.bigBlind } });
    finish(t);
    const headsUp = [first, ...play(t, 3)];
    // The two players alternate button and big blind.
    expect(headsUp.map((hand) => hand.button)).toEqual([first.button, first.bigBlind, first.button, first.bigBlind]);
    expect(count(headsUp.map((hand) => hand.bigBlind))).toEqual({ 0: 2, 3: 2 });
    t.away.delete(7);
    const last = headsUp.at(-1)!.button;
    const back = play(t, 3);
    expect(back[0]!.button).toBe(nextButtonSeat(last, [0, 3, 7]));
    expect(count(back.map((hand) => hand.bigBlind))).toEqual({ 0: 1, 3: 1, 7: 1 });
    expect(count(back.map((hand) => hand.smallBlind))).toEqual({ 0: 1, 3: 1, 7: 1 });
  });

  test('going from three players to two never makes the same player post the big blind twice running', () => {
    for (const leaver of [0, 3, 7]) {
      const t = table([0, 3, 7]);
      const before = play(t, 1)[0]!; // button 0, small blind 3, big blind 7
      t.away.add(leaver);
      const after = play(t, 1)[0]!;
      if (leaver !== before.bigBlind) expect(after.bigBlind, `seat ${leaver} left`).not.toBe(before.bigBlind);
    }
  });

  test('a deal with fewer than two dealt-in seats is refused and changes nothing', () => {
    const t = table([0, 1, 2]);
    play(t, 1);
    t.away.add(1).add(2);
    const before = JSON.stringify(t.engine.view(null));
    expect(() => t.engine.deal([...t.away])).toThrow('A new hand cannot be dealt now.');
    expect(JSON.stringify(t.engine.view(null))).toBe(before);
    t.away.clear();
    expect(play(t, 1)[0]!.button).toBe(1);
  });

  test('a seat that is taken, even by an away player, cannot be sat in again', () => {
    const t = table([0, 1, 2]);
    t.away.add(2);
    deal(t);
    expect(() => t.engine.sit({ id: 'other', name: 'Other', seat: 2, stack: 1000 })).toThrow();
  });
});

describe('restoring a saved table (#9 will store this)', () => {
  test('between hands, the rotation carries on from the saved button', () => {
    const t = table([1, 4, 8]);
    t.away.add(4);
    sit(t, 6);
    expect(play(t, 2).map((hand) => hand.button)).toEqual([1, 6]);
    const restored: Table = { ...t, engine: EngineAdapter.restore(t.engine.save()) };
    expect(JSON.stringify(restored.engine.view(null))).toBe(JSON.stringify(t.engine.view(null)));
    expect(play(restored, 3).map((hand) => [hand.button, hand.smallBlind, hand.bigBlind])).toEqual([[8, 1, 6], [1, 6, 8], [6, 8, 1]]);
    restored.away.delete(4);
    expect(play(restored, 2).map((hand) => hand.button)).toEqual([8, 1]);
  });

  test('mid-hand, with a player away and the button beside an empty seat', () => {
    const t = table([0, 1, 2]);
    play(t, 2);
    const hand = deal(t); // button 2: the seat after it is empty
    expect(hand).toMatchObject({ button: 2, smallBlind: 0, bigBlind: 1 });
    const restored: Table = { ...t, engine: EngineAdapter.restore(t.engine.save()) };
    for (const viewer of [null, 0, 1, 2]) {
      expect(JSON.stringify(restored.engine.view(viewer))).toBe(JSON.stringify(t.engine.view(viewer)));
    }
    foldAround(restored);
    expect(play(restored, 3).map((next) => next.button)).toEqual([0, 1, 2]);
  });

  test('a save is a copy: playing on does not change it', () => {
    const t = table([0, 1, 2]);
    play(t, 1);
    const save = t.engine.save();
    play(t, 1);
    const restored: Table = { ...t, engine: EngineAdapter.restore(save) };
    expect(play(restored, 1)[0]!.button).toBe(1);
  });
});

describe('random tables', () => {
  test('every hand has one button and two blinds on dealt-in seats, chips are conserved, blinds are shared equally', () => {
    const TABLES = 300;
    const HANDS = 24;
    let handsPlayed = 0;
    let headsUpHands = 0;
    let busts = 0;
    let orbitsChecked = 0;
    for (let seed = 1; seed <= TABLES; seed++) {
      const random = seededRandom(seed * 7919);
      const pick = (n: number) => Math.floor(random() * n);
      const maxSeats = random() < 0.25 ? 2 + pick(8) : 9;
      const order = [...Array(maxSeats).keys()].sort(() => random() - 0.5);
      const starting = order.slice(0, 2 + pick(maxSeats - 1));
      const empty = order.slice(starting.length);
      const t = table(starting, maxSeats, 1000, seed);
      let button: number | null = null;
      // Hands dealt in a row to the same seats, for the equal-shares check.
      let run: Hand[] = [];
      for (let hand = 0; hand < HANDS; hand++) {
        // Between hands: someone may join, and anyone may go away or come back.
        if (empty.length > 0 && random() < 0.1) sit(t, empty.pop()!);
        for (const seat of t.engine.view(null).seats) {
          if (!seat.player) continue;
          if (t.away.has(seat.index)) { if (random() < 0.3) t.away.delete(seat.index); } else if (random() < 0.06) t.away.add(seat.index);
        }
        const funded = t.engine.view(null).seats.filter((seat) => seat.player && seat.player.stack > 0).map((seat) => seat.index);
        if (funded.length < 2) break;
        while (dealtIn(t).length < 2) t.away.delete(funded.filter((seat) => t.away.has(seat))[0]!);

        const seats = dealtIn(t);
        const dealt = deal(t);
        handsPlayed++;
        if (seats.length === 2) headsUpHands++;
        else expect(dealt.button, `table ${seed} hand ${hand}`).toBe(nextButtonSeat(button, seats));
        button = dealt.button;

        run = run.length > 0 && run[0]!.dealtIn.join() === seats.join() ? [...run, dealt] : [dealt];
        if (run.length >= seats.length) {
          // Any full orbit with the same seats: each seat has each position exactly once.
          const orbit = run.slice(-seats.length);
          for (const position of ['button', 'smallBlind', 'bigBlind'] as const) {
            expect(orbit.map((entry) => entry[position]).sort(), `table ${seed} hand ${hand} ${position}`).toEqual(seats);
          }
          orbitsChecked++;
        }

        const stacksBefore = t.engine.view(null).seats.filter((seat) => seat.player?.stack === 0).length;
        const style = random();
        finish(t, () => {
          const roll = random();
          return roll < (style < 0.2 ? 0.15 : 0.02) ? 'all-in' : roll < 0.45 ? 'fold' : 'passive';
        });
        busts += t.engine.view(null).seats.filter((seat) => seat.player?.stack === 0).length - stacksBefore;
      }
    }
    // The run must have exercised what it claims to cover.
    expect(handsPlayed).toBeGreaterThan(5000);
    expect(headsUpHands).toBeGreaterThan(1000);
    expect(handsPlayed - headsUpHands).toBeGreaterThan(2500);
    expect(busts).toBeGreaterThan(500);
    expect(orbitsChecked).toBeGreaterThan(1500);
  }, 60_000);
});

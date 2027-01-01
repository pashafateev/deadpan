import type { Card, HoleCards, PlayerView, Pot, TableSnapshot } from '@deadpan/shared';
import { clockwiseFrom } from '../table/layout';
import { card } from './cards';

// Fake tables for the playground, standing in for what the server will send.

export const SCENARIOS = {
  'my-turn': 'My turn',
  'time-bank': 'My turn, time bank running',
  waiting: 'Waiting',
  'seat-modes': 'Away, sitting out, auto-fold',
  'all-in': 'All-in run-out',
  showdown: 'Showdown',
  'not-seated': 'Not seated',
} as const;
export type Scenario = keyof typeof SCENARIOS;

const MAX_SEATS = 9;
const ME = 4;
const BLINDS = { small: 10, big: 20 };
const TURN_MS = 20_000;
const TIME_BANK_MS = 30_000;

const FRIENDS = [
  { name: 'You', avatar: '🦊', stack: 1460 },
  { name: 'Sam', avatar: '🐼', stack: 2035 },
  { name: 'Alex', avatar: '🐸', stack: 860 },
  { name: 'Jordan', avatar: '🦉', stack: 12_500 },
  { name: 'Riley', avatar: '🐙', stack: 1200 },
  { name: 'Casey', avatar: '🐯', stack: 3300 },
  { name: 'Morgan', avatar: '🐨', stack: 940 },
  { name: 'Taylor', avatar: '🦄', stack: 1875 },
  { name: 'Jamie', avatar: '🐻', stack: 2210 },
];
/** Seats fill in this order, leaving gaps so empty seats show up. My seat comes first. */
const FILL_ORDER = [ME, 0, 6, 2, 7, 1, 3, 5, 8];

const cards = (...codes: string[]): Card[] => codes.map(card);
const shown = (a: string, b: string): HoleCards => ({ kind: 'shown', cards: [card(a), card(b)] });
const NO_CARDS: HoleCards = { kind: 'none' };

/** The 'seat-modes' table: every opponent is still in the hand, in one of these modes (#55). */
const MODES_IN_HAND: Pick<PlayerView, 'seatMode' | 'seatModeReason'>[] = [
  { seatMode: 'away', seatModeReason: 'timeout' }, // the server plays it: "Away"
  { seatMode: 'away', seatModeReason: 'self' }, // tapped "Sit out": "Out next hand"
  { seatMode: 'auto-fold', seatModeReason: 'admin' },
];

export function makeSnapshot(scenario: Scenario, playerCount: number, seq: number): TableSnapshot {
  const seated = scenario !== 'not-seated';
  const taken = seated
    ? FILL_ORDER.slice(0, playerCount)
    : FILL_ORDER.slice(1, 1 + Math.min(playerCount, MAX_SEATS - 1));

  const players = new Map<number, PlayerView>();
  for (const seat of taken) {
    const friend = FRIENDS[FILL_ORDER.indexOf(seat)]!;
    players.set(seat, {
      id: `player-${seat}`,
      name: friend.name,
      avatar: friend.avatar,
      stack: friend.stack,
      bet: 0,
      status: 'active',
      seatMode: 'playing',
      seatModeReason: null,
      cards: seat === ME ? shown('Ah', 'Kd') : { kind: 'hidden' },
    });
  }
  const update = (seat: number, patch: Partial<PlayerView>) => players.set(seat, { ...players.get(seat)!, ...patch });
  const stackOf = (seat: number) => players.get(seat)!.stack;

  // Opponents in the order they act after me. The first one is the aggressor.
  const others = clockwiseFrom(
    taken.filter((seat) => seat !== ME),
    ME,
  );
  const [villain, shorty] = others as [number, number | undefined];
  const sorted = [...taken].sort((a, b) => a - b);
  const headsUp = taken.length === 2;

  let street: TableSnapshot['street'];
  let board: Card[];
  let pots: Pot[];
  let currentBet = 0;
  let turnSeat: number | null = null;
  let legalActions: TableSnapshot['legalActions'] = null;
  let winners: TableSnapshot['winners'] = [];

  if (scenario === 'all-in' || scenario === 'showdown') {
    // I'm all in against the aggressor, plus a short stack when there are three or more.
    const myStack = stackOf(ME);
    for (const seat of others.slice(shorty === undefined ? 1 : 2)) update(seat, { status: 'folded', cards: NO_CARDS });
    update(ME, { stack: 0, status: 'all-in', cards: shown('7c', '7s') });
    // The aggressor covered my all-in and has a little left behind.
    update(villain, { stack: 640, cards: shown('Ah', 'Kd') });
    if (shorty === undefined) {
      pots = [{ amount: myStack * 2, eligibleSeats: [ME, villain] }];
    } else {
      const short = 300;
      update(shorty, { stack: 0, status: 'all-in', cards: shown('Qh', 'Jh') });
      pots = [
        { amount: short * 3, eligibleSeats: [ME, villain, shorty] },
        { amount: (myStack - short) * 2, eligibleSeats: [ME, villain] },
      ];
    }
    board = cards('Kc', '7d', '2h', '9s', 'Ks');
    street = 'river';
    if (scenario === 'showdown') {
      const total = pots.reduce((sum, pot) => sum + pot.amount, 0);
      winners = [
        {
          seat: ME,
          amount: total,
          handLabel: 'Full house, sevens full of kings',
          bestCards: cards('7c', '7s', '7d', 'Kc', 'Ks'),
        },
      ];
      update(ME, { stack: total });
      pots = [];
      street = 'showdown';
    }
  } else {
    // On the flop: some players folded, and the aggressor has bet into the rest.
    if (scenario === 'seat-modes') {
      // A table the server can produce: nobody has bet on the flop, so the away seats were checked and
      // still hold cards. Each new deal moves the modes round one seat, so every label can be seen in every seat.
      others.forEach((seat, i) => {
        const mode = MODES_IN_HAND[(i + Math.abs(seq)) % MODES_IN_HAND.length]!;
        // The action starts left of the button (the lowest seat) and is now on me. An auto-fold seat it
        // has passed was folded, even with a check free; one it has not reached yet still holds cards.
        const passed = seat > sorted[0]! && seat < ME;
        update(seat, mode.seatMode === 'auto-fold' && passed ? { ...mode, status: 'folded', cards: NO_CARDS } : mode);
      });
    } else {
      others.slice(2).forEach((seat, i) => {
        if (i % 2 === 0) update(seat, { status: 'folded', cards: NO_CARDS });
      });
    }
    if (scenario !== 'seat-modes' && others.length >= 6) {
      update(others.at(-1)!, { status: 'sitting-out', seatMode: 'away', seatModeReason: 'self', cards: NO_CARDS });
      update(others.at(-2)!, { status: 'disconnected', cards: { kind: 'hidden' } });
    }
    // The server never bets for a seat it plays, and would fold one that faced a bet.
    const villainBets = scenario !== 'seat-modes' && !(scenario === 'waiting' && headsUp);
    if (villainBets) {
      update(villain, { bet: 60, stack: stackOf(villain) - 60 });
      currentBet = 60;
    }
    const stillIn = taken.filter((seat) => players.get(seat)!.status !== 'folded');
    pots = [{ amount: 180, eligibleSeats: stillIn }];
    board = cards('Kc', '7d', '2h');
    street = 'flop';

    // With the seat modes on show the action is on me: the server never waits on a seat it plays.
    if (scenario === 'my-turn' || scenario === 'time-bank' || scenario === 'seat-modes') {
      turnSeat = ME;
      legalActions = villainBets
        ? { canFold: true, canCheck: false, callAmount: 60, minRaiseTo: 120, maxRaiseTo: stackOf(ME) }
        : { canFold: true, canCheck: true, callAmount: 0, minRaiseTo: BLINDS.big, maxRaiseTo: stackOf(ME) };
    } else if (!villainBets) {
      turnSeat = villain;
    } else {
      const next = others.slice(1).find((seat) => players.get(seat)!.status === 'active');
      turnSeat = next ?? (seated ? ME : villain);
    }
  }

  return {
    seq,
    handStatus: scenario === 'showdown' ? 'complete' : 'playing',
    maxSeats: MAX_SEATS,
    seats: Array.from({ length: MAX_SEATS }, (_, index) => ({ index, player: players.get(index) ?? null })),
    mySeat: seated ? ME : null,
    buttonSeat: sorted[0]!,
    smallBlindSeat: headsUp ? sorted[0]! : sorted[1]!,
    bigBlindSeat: headsUp ? sorted[1]! : sorted[2]!,
    blinds: BLINDS,
    street,
    board,
    pots,
    currentBet,
    turn: turnSeat === null ? null : {
      seat: turnSeat,
      // Time left, as the server sends it; the ring counts down from when this snapshot was made.
      clock: scenario === 'time-bank'
        ? { turnTimeMs: TURN_MS, timeBankFullMs: TIME_BANK_MS, turnRemainingMs: 0, timeBankRemainingMs: TIME_BANK_MS / 2 }
        : { turnTimeMs: TURN_MS, timeBankFullMs: TIME_BANK_MS, turnRemainingMs: TURN_MS, timeBankRemainingMs: TIME_BANK_MS },
    },
    legalActions,
    preActionsEnabled: true,
    preAction: null,
    winners,
  };
}

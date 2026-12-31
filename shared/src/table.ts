import type { Card } from './cards';

// The table as one player is allowed to see it. The server will send this after
// every change; until the server exists, the client's playground builds it from
// fake data. Components render only from this shape.

export const STREETS = ['preflop', 'flop', 'turn', 'river', 'showdown'] as const;
export type Street = (typeof STREETS)[number];

/**
 * `out`: the player lost all their chips and is out for the night (#10). The
 * seat shows it from the end of that hand until the next deal empties it.
 */
export const PLAYER_STATUSES = ['active', 'folded', 'all-in', 'sitting-out', 'disconnected', 'out'] as const;
export type PlayerStatus = (typeof PLAYER_STATUSES)[number];

/**
 * Whether a seated player takes part in hands, separately from their status
 * within one hand. `away` is not dealt in and never posts blinds. `auto-fold`
 * is dealt in and posts blinds, but folds as soon as it is their turn.
 */
export const SEAT_MODES = ['playing', 'away', 'auto-fold'] as const;
export type SeatMode = (typeof SEAT_MODES)[number];

/** Who put a seat into its mode. A player can clear only `self` and `timeout`. */
export const SEAT_MODE_REASONS = ['self', 'timeout', 'admin'] as const;
export type SeatModeReason = (typeof SEAT_MODE_REASONS)[number];

/**
 * What the server does for a seat in a hand the moment the action reaches it,
 * with no turn clock (#49): `fold` for an `auto-fold` seat, even when a check
 * is free; `check-or-fold` for a seat that is `away` because it timed out or
 * an admin set it, since that player is gone; null when the player takes
 * their own turn. A player who tapped "Sit out" still plays the hand they
 * hold. To act at once for them too, drop the `reason` test here.
 */
export function actsAtOnce(seat: { mode: SeatMode; reason: SeatModeReason | null }): 'fold' | 'check-or-fold' | null {
  if (seat.mode === 'auto-fold') return 'fold';
  if (seat.mode === 'away' && seat.reason !== 'self') return 'check-or-fold';
  return null;
}

export const HAND_STATUSES = ['waiting', 'playing', 'complete'] as const;
export type HandStatus = (typeof HAND_STATUSES)[number];

/** What this viewer can see of a player's two hole cards. */
export type HoleCards =
  | { kind: 'none' } // not dealt in, or another player's folded hand
  | { kind: 'hidden' } // face down
  | { kind: 'shown'; cards: [Card, Card] }; // the viewer's own cards, or revealed at showdown

export interface PlayerView {
  id: string;
  name: string;
  /** An emoji for now; may become an image id. */
  avatar: string;
  stack: number;
  /** Chips this player has put in on the current street. */
  bet: number;
  /** The per-hand view. `sitting-out` means the seat is `away` and not in this hand. */
  status: PlayerStatus;
  seatMode: SeatMode;
  /** null while the seat is `playing`. */
  seatModeReason: SeatModeReason | null;
  cards: HoleCards;
}

export interface SeatView {
  /** Fixed position around the table, 0 to maxSeats - 1, increasing clockwise. */
  index: number;
  player: PlayerView | null;
}

export interface Pot {
  amount: number;
  /** Seats that can win this pot. The main pot comes first, then side pots. */
  eligibleSeats: number[];
}

/**
 * The acting seat's clock, as time left when the server sent this snapshot.
 * It carries no wall-clock time, so a client whose clock is wrong still draws
 * it correctly: count down from the moment the snapshot arrived.
 */
export interface TurnClock {
  /** A full turn's length, so a ring can show what share is left. */
  turnTimeMs: number;
  /** A full time bank's length. */
  timeBankFullMs: number;
  /** Turn time left at send. 0 once the turn time has run out. */
  turnRemainingMs: number;
  /** The acting player's time bank left at send. It drains once `turnRemainingMs` is 0. */
  timeBankRemainingMs: number;
}

export interface TableTurn {
  seat: number;
  /** null means there is an actor but no time limit. */
  clock: TurnClock | null;
}

/** Present only when it is the viewer's turn. Amounts are totals for the street. */
export interface LegalActions {
  canFold: boolean;
  canCheck: boolean;
  /** Chips needed to call; 0 when checking is possible. */
  callAmount: number;
  /** Smallest legal bet or raise, as a street total; null when raising is not allowed. */
  minRaiseTo: number | null;
  /** Largest legal bet or raise (all-in), as a street total; null when raising is not allowed. */
  maxRaiseTo: number | null;
}

/** An action queued before the viewer's turn arrives. */
export type PreAction =
  | { kind: 'check-fold' }
  | { kind: 'check' }
  | { kind: 'call'; amount: number } // cleared if the amount to call changes
  | { kind: 'call-any' };

export interface Winner {
  seat: number;
  amount: number;
  /** For example "Two pair, kings and sevens". Empty when everyone else folded. */
  handLabel: string;
  /** The five cards that made the hand, for highlighting. */
  bestCards: Card[];
}

export interface TableSnapshot {
  /** Table-state revision: advances once per accepted game-changing request. */
  seq: number;
  handStatus: HandStatus;
  maxSeats: number;
  seats: SeatView[];
  /** The viewer's seat, or null when they are not seated. */
  mySeat: number | null;
  buttonSeat: number | null;
  smallBlindSeat: number | null;
  bigBlindSeat: number | null;
  blinds: { small: number; big: number };
  /** null between hands. */
  street: Street | null;
  board: Card[];
  /** Chips already collected into pots, not counting bets on the current street. */
  pots: Pot[];
  /** The effective street wager to match, including a full preflop bring-in. */
  currentBet: number;
  turn: TableTurn | null;
  legalActions: LegalActions | null;
  /** Whether the server supports queueing actions before the viewer's turn. */
  preActionsEnabled: boolean;
  preAction: PreAction | null;
  winners: Winner[];
}

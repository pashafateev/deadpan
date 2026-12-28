import { actsAtOnce } from '@deadpan/shared';
import type { PlayerStatus, PlayerView, TableSnapshot, TableTurn } from '@deadpan/shared';

const STATUS_LABEL: Partial<Record<PlayerStatus, string>> = {
  'all-in': 'All in',
  'sitting-out': 'Sitting out',
  disconnected: 'Offline',
  out: 'Out for tonight',
};

/** Keep important presence/betting status visible even when that seat must act. */
export function seatStatusLabel(status: PlayerStatus, acting: boolean): string | null {
  return STATUS_LABEL[status] ?? (acting ? 'To act' : null);
}

/** Seat mode shown on a seat when its hand status says nothing: only auto-fold needs a label of its own. */
export function seatModeLabel(player: Pick<PlayerView, 'seatMode'>): string | null {
  return player.seatMode === 'auto-fold' ? 'Auto-fold' : null;
}

/**
 * The one label under a seat. A player's own "Sit out" applies from the next
 * deal (a seat away by `timeout` or `admin` is acted for in this hand, #49),
 * so when the mode disagrees with what the seat is doing in this hand, say
 * what happens next: a returned (or newly seated) player waiting for a deal reads "In next
 * hand", and a player finishing a hand before sitting out reads "Out next hand".
 */
export function seatLabel(
  player: Pick<PlayerView, 'status' | 'seatMode' | 'stack'>, acting: boolean,
): string | null {
  if (player.seatMode === 'playing' && player.status === 'sitting-out' && player.stack > 0) return 'In next hand';
  const status = seatStatusLabel(player.status, acting);
  if (status) return status;
  if (player.seatMode === 'away') return 'Out next hand';
  return seatModeLabel(player);
}

export interface SeatModeControl {
  /** The request the button sends. */
  request: 'sit-out' | 'sit-in';
  label: string;
  /** Set when only an admin can change the mode. */
  disabled: boolean;
  /** What tapping it means right now, or why it cannot be tapped. */
  hint: string;
  /** Shown above the table while the seat is not playing; null while it is. */
  notice: string | null;
}

const BACK = 'Tap "I\'m back" to be dealt in from the next hand.';
const ADMIN_ONLY = 'An admin set this; only an admin can change it.';

/** The viewer's own "Sit out" / "I'm back" button; null when they have no seat or no chips to play with. */
export function seatModeControl(snapshot: TableSnapshot): SeatModeControl | null {
  const me = snapshot.mySeat === null ? null : snapshot.seats[snapshot.mySeat]?.player;
  if (!me || me.status === 'out') return null;
  if (me.seatMode === 'playing') {
    // A busted seat is out already; there is nothing to sit out of.
    if (me.stack === 0 && me.status === 'sitting-out') return null;
    const inHand = snapshot.handStatus === 'playing' && me.cards.kind !== 'none';
    return {
      request: 'sit-out', label: 'Sit out', disabled: false, notice: null,
      hint: inHand ? 'You finish this hand, then sit out.' : 'You sit out from the next hand.',
    };
  }
  // Away during a hand they were dealt into and have not left: what the notice says depends on who takes their turns.
  const stillIn = me.seatMode === 'away' && snapshot.handStatus === 'playing' && me.status === 'active';
  const playedFor = stillIn && actsAtOnce({ mode: me.seatMode, reason: me.seatModeReason }) !== null;
  if (stillIn && !playedFor) {
    return {
      request: 'sit-in', label: "I'm back", disabled: false, hint: 'Tap "I\'m back" to stay in.',
      notice: 'You finish this hand, then sit out until you tap "I\'m back".',
    };
  }
  const what = playedFor ? 'You are checked or folded each turn'
    : me.seatMode === 'away' ? 'You are sitting out' : 'Your seat folds every hand';
  if (me.seatModeReason === 'admin') {
    return { request: 'sit-in', label: "I'm back", disabled: true, hint: ADMIN_ONLY, notice: `${what}. ${ADMIN_ONLY}` };
  }
  const why = me.seatModeReason === 'timeout' ? ' You were sat out for being away.' : '';
  return {
    request: 'sit-in', label: "I'm back", disabled: false,
    hint: playedFor ? 'Tap "I\'m back" to take your own turns again.' : BACK,
    // Nothing brings the player back by itself, so the notice must not read as if the next deal will.
    notice: `${what} until you tap "I'm back".${why}`,
  };
}

/** The actor remains visible even when the server supplies no countdown. */
export function turnForSeat(snapshot: TableSnapshot, seat: number): TableTurn | null {
  return snapshot.handStatus === 'playing' && snapshot.turn?.seat === seat ? snapshot.turn : null;
}

/** Display server-provided decisions, never derive poker legality in the UI. */
export function tableControls(snapshot: TableSnapshot): 'actions' | 'pre-actions' | null {
  const { handStatus, mySeat, seats, street, turn, legalActions, preActionsEnabled } = snapshot;
  const me = mySeat === null ? null : seats[mySeat]?.player;
  if (handStatus !== 'playing' || !me || me.status !== 'active' || !turn || street === null || street === 'showdown') {
    return null;
  }
  if (turn.seat === mySeat) return legalActions ? 'actions' : null;
  return preActionsEnabled ? 'pre-actions' : null;
}

import { actsAtOnce } from '@deadpan/shared';
import type { PlayerStatus, PlayerView, TableSnapshot, TableTurn } from '@deadpan/shared';

const STATUS_LABEL: Partial<Record<PlayerStatus, string>> = {
  'all-in': 'All in',
  'sitting-out': 'Sitting out',
  disconnected: 'Offline',
  out: 'Out tonight',
};

/** Keep important presence/betting status visible even when that seat must act. */
export function seatStatusLabel(status: PlayerStatus, acting: boolean): string | null {
  return STATUS_LABEL[status] ?? (acting ? 'To act' : null);
}

/**
 * The one label under a seat.
 *
 * A seat that is all in, not dealt in or out for the night says so, whatever
 * its mode. Otherwise a seat the server plays (`actsAtOnce`: away by `timeout`
 * or `admin`, or auto-fold) reads "Away" or "Auto-fold" from the moment the
 * mode is set until the next deal, ahead of "Offline" and "To act": the table
 * never waits on it (#49, #55). A player who tapped "Sit out" themselves still
 * takes their own turns in the hand they hold, so that seat keeps its status
 * and reads "Out next hand". A returned (or newly seated) player waiting for
 * a deal reads "In next hand".
 */
export function seatLabel(
  player: Pick<PlayerView, 'status' | 'seatMode' | 'seatModeReason' | 'stack'>, acting: boolean,
): string | null {
  const { status, seatMode } = player;
  if (seatMode === 'playing' && status === 'sitting-out' && player.stack > 0) return 'In next hand';
  const dealtIn = status === 'active' || status === 'folded' || status === 'disconnected';
  if (dealtIn && actsAtOnce({ mode: seatMode, reason: player.seatModeReason }) !== null) {
    return seatMode === 'away' ? 'Away' : 'Auto-fold';
  }
  return seatStatusLabel(status, acting) ?? (seatMode === 'away' ? 'Out next hand' : null);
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

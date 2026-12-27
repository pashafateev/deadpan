import type { PlayerStatus, PlayerView, TableSnapshot, TableTurn } from '@deadpan/shared';

const STATUS_LABEL: Partial<Record<PlayerStatus, string>> = {
  'all-in': 'All in',
  'sitting-out': 'Sitting out',
  disconnected: 'Offline',
};

/** Keep important presence/betting status visible even when that seat must act. */
export function seatStatusLabel(status: PlayerStatus, acting: boolean): string | null {
  return STATUS_LABEL[status] ?? (acting ? 'To act' : null);
}

/**
 * Seat mode shown on a seat: away seats already read "Sitting out" through
 * their status, so only auto-fold needs its own label.
 */
export function seatModeLabel(player: Pick<PlayerView, 'seatMode'>): string | null {
  return player.seatMode === 'auto-fold' ? 'Auto-fold' : null;
}

export interface SeatModeControl {
  /** The request the button sends. */
  request: 'sit-out' | 'sit-in';
  label: string;
  /** Set when only an admin can change the mode. */
  disabled: boolean;
  /** What tapping it means right now, or why it cannot be tapped. */
  hint: string;
}

/** The viewer's own "Sit out" / "I'm back" button; null when they have no seat. */
export function seatModeControl(snapshot: TableSnapshot): SeatModeControl | null {
  const me = snapshot.mySeat === null ? null : snapshot.seats[snapshot.mySeat]?.player;
  if (!me) return null;
  const playing = snapshot.handStatus === 'playing';
  if (me.seatMode === 'playing') {
    return {
      request: 'sit-out', label: 'Sit out', disabled: false,
      hint: playing && me.cards.kind !== 'none' ? 'You finish this hand, then sit out.' : 'You sit out from the next hand.',
    };
  }
  if (me.seatModeReason === 'admin') {
    return { request: 'sit-in', label: "I'm back", disabled: true, hint: 'An admin set this; only an admin can change it.' };
  }
  return {
    request: 'sit-in', label: "I'm back", disabled: false,
    hint: me.seatModeReason === 'timeout'
      ? 'You were sat out for being away. You are dealt in from the next hand.'
      : 'You are dealt in from the next hand.',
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

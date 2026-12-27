import { ActionType, PlayerStatus as EngineStatus, PokerEngine, Street as EngineStreet } from '@pokertools/engine';
import type { Action } from '@pokertools/engine';
import { RANKS, SUITS } from '@deadpan/shared';
import type { Card, LegalActions, PlayerAction, PlayerView, Street, TableSettings, TableSnapshot, Winner } from '@deadpan/shared';

export interface EnginePlayer {
  id: string;
  name: string;
  seat: number;
  stack: number;
}

/** The table settings the rules library needs, so a caller can pass a whole `TableSettings`. */
export interface EngineOptions extends Pick<TableSettings, 'smallBlind' | 'bigBlind' | 'maxSeats'> {
  /** Test injection only; the running server always uses secure default randomness. */
  randomProvider?: () => number;
}

type PokerPlayer = Omit<PlayerView, 'id' | 'name' | 'avatar' | 'seatMode' | 'seatModeReason'>;
export type EngineView = Omit<TableSnapshot, 'seq' | 'seats' | 'preAction' | 'preActionsEnabled'> & {
  seats: { index: number; player: PokerPlayer | null }[];
};

export class RejectedRequest extends Error {
  constructor(public readonly code: 'not-your-turn' | 'illegal-action' | 'cannot-deal', message: string) {
    super(message);
  }
}

function card(code: string): Card {
  const rank = code[0] as Card['rank'];
  const suit = code[1] as Card['suit'];
  if (code.length !== 2 || !RANKS.includes(rank) || !SUITS.includes(suit)) {
    throw new Error('Engine returned an unsupported card');
  }
  return { rank, suit };
}

/** The only production boundary that knows the rules library's state and API. */
export class EngineAdapter {
  private engine: PokerEngine;
  private smallBlindSeat: number | null = null;
  private lastBettingStreet: Street | null = null;

  constructor(players: readonly EnginePlayer[], options: EngineOptions) {
    this.engine = new PokerEngine({
      smallBlind: options.smallBlind,
      bigBlind: options.bigBlind,
      maxPlayers: options.maxSeats,
      randomProvider: options.randomProvider,
      validateIntegrity: true,
      rakePercent: 0,
    });
    for (const player of players) this.sit(player);
  }

  sit(player: EnginePlayer): void {
    this.engine.sit(player.seat, player.id, player.name, player.stack);
  }

  /**
   * `sittingOut` lists the seats to leave out of this hand. The library keeps a
   * sit-out flag per player and decides what it means for cards, blinds and the
   * button; it offers no request that sets the flag between hands, so the flags
   * are written into its own snapshot before the deal.
   */
  deal(sittingOut: readonly number[] = []): void {
    const snapshot = this.engine.snapshot;
    // The live undo graph recursively retains prior hands despite its root cap.
    // Start each hand with only its current state through supported APIs. Keep
    // this snapshot in memory: JSON would discard the injected randomProvider.
    const next = PokerEngine.restore({
      ...snapshot,
      previousStates: [],
      players: snapshot.players.map((player) => player && { ...player, isSittingOut: sittingOut.includes(player.seat) }),
    });
    if (!next.validate({ type: ActionType.DEAL }).valid) {
      throw new RejectedRequest('cannot-deal', 'A new hand cannot be dealt now.');
    }
    next.deal();
    this.engine = PokerEngine.restore({ ...next.snapshot, previousStates: [] });
    const state = this.engine.state;
    // Posted blinds identify positions without recalculating the engine's rules.
    // In an immediate heads-up all-in runout, bets are already paid out. When
    // only the big blind is posted, the small blind seat is sitting out or empty.
    const posted = [...state.currentBets.keys()];
    this.smallBlindSeat = posted.find((seat) => seat !== state.bigBlindSeat)
      ?? (posted.length === 0 && state.players.filter((player) => player?.hand?.length === 2).length === 2
        ? state.buttonSeat : null);
    this.lastBettingStreet = 'preflop';
  }

  act(seat: number, action: PlayerAction): void {
    const state = this.engine.state;
    if (state.actionTo !== seat || state.winners !== null) {
      throw new RejectedRequest('not-your-turn', 'It is not your turn.');
    }
    if (action.kind === 'raise') {
      const player = state.players[seat]!;
      // The library clamps excessive BET/RAISE totals to all-in. Our protocol
      // requires the requested total itself to fit the advertised stack limit.
      if (!Number.isSafeInteger(action.to) || action.to < 0 || action.to > player.stack + player.betThisStreet) {
        throw new RejectedRequest('illegal-action', 'Choose a legal whole-chip amount within your stack.');
      }
    }
    const request = this.action(seat, action);
    if (!this.engine.validate(request).valid) {
      throw new RejectedRequest('illegal-action', 'That action is not legal for this turn.');
    }
    this.lastBettingStreet = this.engine.state.street.toLowerCase() as Street;
    this.engine.act(request);
  }

  view(viewerSeat: number | null): EngineView {
    const state = this.engine.state;
    const handStatus = state.handNumber === 0 ? 'waiting' : state.winners === null ? 'playing' : 'complete';
    const contested = state.winners?.some((winner) => winner.hand !== null) ?? false;
    const complete = handStatus === 'complete';
    const actingSeat = handStatus === 'playing' ? state.actionTo : null;
    return {
      handStatus,
      maxSeats: state.maxPlayers,
      mySeat: viewerSeat !== null && state.players[viewerSeat] ? viewerSeat : null,
      seats: state.players.map((player, index) => {
        if (!player) return { index, player: null };
        // A seat left out of the deal has no hand; the library marks it folded.
        const dealtOut = handStatus !== 'waiting' && !player.hand;
        const folded = player.status === EngineStatus.FOLDED && !dealtOut;
        const own = index === viewerSeat;
        const shown = own || (!folded && complete && contested);
        const cards: PokerPlayer['cards'] = !player.hand || (folded && !own)
          ? { kind: 'none' }
          : shown
            ? { kind: 'shown', cards: [card(player.hand[0]!), card(player.hand[1]!)] }
            : { kind: 'hidden' };
        // ALL_IN is a betting status the library retains after payout, not a
        // completed-hand status. Preserve folds and distinguish busted players.
        const sittingOut = dealtOut || player.status === EngineStatus.SITTING_OUT || player.status === EngineStatus.BUSTED
          || (complete && player.stack === 0);
        const status: PokerPlayer['status'] = folded ? 'folded'
          : sittingOut ? 'sitting-out'
            : !complete && player.status === EngineStatus.ALL_IN ? 'all-in' : 'active';
        return { index, player: { stack: player.stack, bet: state.currentBets.get(index) ?? 0, status, cards } };
      }),
      buttonSeat: state.buttonSeat,
      smallBlindSeat: this.smallBlindSeat,
      bigBlindSeat: state.bigBlindSeat,
      blinds: { small: state.smallBlind, big: state.bigBlind },
      street: handStatus === 'waiting' ? null
        : complete && contested ? 'showdown'
          : state.street === EngineStreet.SHOWDOWN ? this.lastBettingStreet
            : state.street.toLowerCase() as Street,
      board: state.board.map(card),
      pots: state.pots.map((pot) => ({ amount: pot.amount, eligibleSeats: [...pot.eligibleSeats] })),
      currentBet: this.currentBet(),
      turn: actingSeat === null ? null : { seat: actingSeat, clock: null },
      legalActions: viewerSeat !== null && viewerSeat === actingSeat ? this.legalActions(viewerSeat) : null,
      winners: this.winners(),
    };
  }

  private currentBet(): number {
    const state = this.engine.state;
    if (state.currentBets.size === 0) return 0;
    // minRaise is the engine's raise-to amount, not an increment. This also
    // preserves its full bring-in when a big blind posts short.
    return Math.max(...state.currentBets.values(), state.minRaise - state.lastRaiseAmount);
  }

  private action(seat: number, action: PlayerAction): Action {
    const playerId = this.engine.state.players[seat]!.id;
    switch (action.kind) {
      case 'fold': return { type: ActionType.FOLD, playerId };
      case 'check': return { type: ActionType.CHECK, playerId };
      case 'call': return { type: ActionType.CALL, playerId };
      case 'raise': return { type: this.currentBet() === 0 ? ActionType.BET : ActionType.RAISE, playerId, amount: action.to };
    }
  }

  private legalActions(seat: number): LegalActions {
    const state = this.engine.state;
    const player = state.players[seat]!;
    const call = this.action(seat, { kind: 'call' });
    let callAmount = 0;
    if (this.engine.validate(call).valid) {
      // The supported preview records the actual stack-capped call, even when
      // that call immediately progresses streets or pays out the hand.
      const preview = this.engine.optimisticAct({ ...call, timestamp: state.timestamp });
      const record = preview.actionHistory.findLast((entry) => entry.seat === seat && entry.action.type === ActionType.CALL);
      if (record?.action.type === ActionType.CALL) callAmount = record.action.amount ?? 0;
    }
    const max = player.stack + player.betThisStreet;
    const canRaise = this.engine.validate(this.action(seat, { kind: 'raise', to: max })).valid;
    return {
      canFold: this.engine.validate(this.action(seat, { kind: 'fold' })).valid,
      canCheck: this.engine.validate(this.action(seat, { kind: 'check' })).valid,
      callAmount,
      minRaiseTo: canRaise ? Math.min(state.minRaise, max) : null,
      maxRaiseTo: canRaise ? max : null,
    };
  }

  private winners(): Winner[] {
    const winners = new Map<number, Winner>();
    for (const result of this.engine.state.winners ?? []) {
      const existing = winners.get(result.seat);
      winners.set(result.seat, {
        seat: result.seat,
        amount: (existing?.amount ?? 0) + result.amount,
        handLabel: result.handRank ?? '',
        bestCards: result.hand?.map(card) ?? [],
      });
    }
    return [...winners.values()].sort((a, b) => a.seat - b.seat);
  }
}

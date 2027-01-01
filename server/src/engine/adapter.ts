import {
  ActionType, auditChipConservation, calculateTotalChips, PlayerStatus as EngineStatus, PokerEngine, Street as EngineStreet,
} from '@pokertools/engine';
import type { Action, Player, Snapshot } from '@pokertools/engine';
import { RANKS, SUITS } from '@deadpan/shared';
import type { Card, LegalActions, PlayerAction, PlayerView, Street, TableSettings, TableSnapshot, Winner } from '@deadpan/shared';
import { nextButtonSeat } from './button';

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

/**
 * Everything needed to rebuild the adapter. The contents belong to the adapter
 * and the rules library. It survives JSON, except for an injected random
 * function; the room stores it inside the saved table document (#9).
 */
export interface EngineSave {
  engine: Snapshot;
  benched: Player[];
  smallBlindSeat: number | null;
  lastBettingStreet: Street | null;
}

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

  /**
   * Players seated with chips but left out of the hand in progress (away
   * seats). They are kept here, outside the library, for the length of the
   * hand: the library counts every seated player with chips when it decides
   * whether a hand is heads-up, so an away third player would otherwise switch
   * off its heads-up blinds and action order.
   */
  private benched = new Map<number, Player>();

  sit(player: EnginePlayer): void {
    if (this.benched.has(player.seat)) throw new Error(`Seat ${player.seat} is taken`);
    this.engine.sit(player.seat, player.id, player.name, player.stack);
  }

  /** A copy of the adapter's whole state, safe to keep while play continues. */
  save(): EngineSave {
    return {
      engine: { ...this.engine.snapshot, previousStates: [] },
      benched: [...this.benched.values()],
      smallBlindSeat: this.smallBlindSeat,
      lastBettingStreet: this.lastBettingStreet,
    };
  }

  /**
   * Rebuilds an adapter from a save, which may have been through JSON (#9).
   * JSON drops the random function, so tests that need known cards after a
   * restore pass theirs again; the running server leaves it out and gets the
   * library's secure randomness.
   */
  static restore(save: EngineSave, options: Pick<EngineOptions, 'randomProvider'> = {}): EngineAdapter {
    const { smallBlind, bigBlind, maxPlayers } = save.engine;
    const adapter = new EngineAdapter([], { smallBlind, bigBlind, maxSeats: maxPlayers });
    const randomProvider = options.randomProvider ?? save.engine.config.randomProvider;
    adapter.engine = PokerEngine.restore({ ...save.engine, config: { ...save.engine.config, randomProvider } });
    adapter.benched = new Map(save.benched.map((player) => [player.seat, player]));
    adapter.smallBlindSeat = save.smallBlindSeat;
    adapter.lastBettingStreet = save.lastBettingStreet;
    return adapter;
  }

  /** Every chip at the table: stacks, bets and pots in the library, and the stacks of benched players. */
  totalChips(): number {
    return calculateTotalChips(this.engine.state)
      + [...this.benched.values()].reduce((sum, player) => sum + player.stack, 0);
  }

  /**
   * Throws when the hand's chips do not add up to what the library recorded
   * at the deal. The library runs this same check after every action, so a
   * restored hand that fails it could never be played on.
   */
  audit(): void {
    const state = this.engine.state;
    if (typeof state.initialChips === 'number') auditChipConservation(state, state.initialChips);
  }

  /** Every seated player, benched ones included: who owns which seat, for a room rebuilding itself from a save. */
  seated(): { id: string; seat: number }[] {
    return [...this.engine.state.players, ...this.benched.values()]
      .flatMap((player) => (player ? [{ id: player.id, seat: player.seat }] : []));
  }

  /**
   * `sittingOut` lists the seats to leave out of this hand. The hand is dealt
   * to every other seated player with chips; the library is handed only those
   * players, and the rest wait on the bench until the next deal.
   *
   * `leaving` lists seats to empty as the hand is dealt (#10: players who are
   * out of chips). A refused deal empties none.
   */
  deal(sittingOut: readonly number[] = [], leaving: readonly number[] = []): void {
    const snapshot = this.engine.snapshot;
    const seated = snapshot.players.map((player, seat) =>
      (leaving.includes(seat) ? null : player ?? this.benched.get(seat) ?? null));
    const benched = new Map<number, Player>();
    for (const player of seated) {
      if (player && player.stack > 0 && sittingOut.includes(player.seat)) benched.set(player.seat, player);
    }
    const players = seated.map((player) => (player && !benched.has(player.seat) ? { ...player, isSittingOut: false } : null));
    const dealtIn = players.flatMap((player) => (player && player.stack > 0 ? [player.seat] : []));
    // The live undo graph recursively retains prior hands despite its root cap.
    // Start each hand with only its current state through supported APIs. Keep
    // this snapshot in memory: JSON would discard the injected randomProvider.
    const next = PokerEngine.restore({
      ...snapshot,
      previousStates: [],
      players,
      buttonSeat: this.seatBeforeButton(dealtIn, snapshot.maxPlayers) ?? snapshot.buttonSeat,
    });
    if (dealtIn.length < 2 || !next.validate({ type: ActionType.DEAL }).valid) {
      throw new RejectedRequest('cannot-deal', 'A new hand cannot be dealt now.');
    }
    next.deal();
    this.engine = PokerEngine.restore({ ...next.snapshot, previousStates: [] });
    this.benched = benched;
    const state = this.engine.state;
    // Posted blinds identify positions without recalculating the engine's rules.
    // A heads-up hand the blinds already settle (a short stack all in on its
    // blind, the other covering it or all in too) is run out by the library as
    // it deals: bets are already paid out, and the button posted the small blind.
    // Three-handed or more the button has posted nothing, so a deal never ends there.
    const posted = [...state.currentBets.keys()];
    this.smallBlindSeat = posted.find((seat) => seat !== state.bigBlindSeat)
      ?? (posted.length === 0 && dealtIn.length === 2 ? state.buttonSeat : null);
    this.lastBettingStreet = 'preflop';
  }

  /**
   * Where to leave the library's button marker so that its own one-seat move
   * at the deal puts the button, and so the blinds, on dealt-in players (#43).
   *
   * The library moves its marker one seat index per hand whatever is in the
   * seat. Three-handed or more it then takes the small blind from the very
   * next seat index, posted or not, and the big blind from the next dealt-in
   * seat after that. So the marker must end on the seat index just before the
   * small blind: the button holder's own seat when the next seat is dealt in,
   * otherwise the last empty seat after the holder. No dealt-in seat lies
   * between the holder and the marker, so blinds, action order and odd chips
   * are exactly what they would be with the marker on the holder.
   *
   * Heads-up the library makes the button the small blind and may itself pass
   * the button to the last big blind, so the marker goes on the holder.
   */
  private seatBeforeButton(dealtIn: readonly number[], maxSeats: number): number | null {
    const holder = nextButtonSeat(this.buttonSeat(), dealtIn);
    if (holder === null) return null;
    const marker = dealtIn.length === 2 ? holder : nextButtonSeat(holder, dealtIn)! - 1;
    return (marker - 1 + 2 * maxSeats) % maxSeats;
  }

  /**
   * The seat holding the button: the library's marker, or when that rests on
   * an empty seat, the nearest seat before it that was dealt into the hand.
   */
  private buttonSeat(): number | null {
    const { buttonSeat, players, maxPlayers } = this.engine.state;
    if (buttonSeat === null) return null;
    for (let back = 0; back < maxPlayers; back++) {
      const seat = (buttonSeat - back + maxPlayers) % maxPlayers;
      if (players[seat]?.hand) return seat;
    }
    return buttonSeat;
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
      mySeat: viewerSeat !== null && (state.players[viewerSeat] || this.benched.has(viewerSeat)) ? viewerSeat : null,
      seats: state.players.map((player, index) => {
        const waiting = this.benched.get(index);
        if (waiting) return { index, player: { stack: waiting.stack, bet: 0, status: 'sitting-out', cards: { kind: 'none' } } };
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
      buttonSeat: this.buttonSeat(),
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

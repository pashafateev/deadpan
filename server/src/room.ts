import type { DatabaseSync } from 'node:sqlite';
import { validateTableSettings } from '@deadpan/shared';
import type {
  ClientMessage, HelloMessage, RequestErrorCode, SeatMode, ServerMessage, TableSettings, TableSnapshot,
} from '@deadpan/shared';
import { openDb } from './db';
import { EngineAdapter, RejectedRequest } from './engine/adapter';
import { findPlayer, getPlayerById, savePlayer } from './players';
import {
  actsAtOnce, adminSetMode, isDealtIn, modeAfterMissedTurn, modeAfterReconnect, modeAtDeal, PLAYING, seatModeOf, sitIn, sitOut,
  type SeatModes, type SeatModeState,
} from './seatModes';
import { RejectedTableState, TABLE_STATE_VERSION, writeTableState, type TableStateDocument } from './tableState';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';
import {
  chargedTimeBanks, systemTurnTimer, timeBankAtDeal, timeBankOf, timerDelayMs, turnBudgetMs, turnClockView,
  type TimeBanks, type TurnClockState, type TurnTimer,
} from './turnClock';

export interface Connection {
  send(message: ServerMessage): void;
  /** Close an unusable view/transport so the client cannot keep acting stale. */
  close(): void;
}

export interface RoomOptions {
  db?: DatabaseSync;
  /** The rules this table plays under; #10 passes the open night's settings here. Defaults when omitted. */
  settings?: TableSettings;
  /** Optional per-seat starting stacks for deterministic tests. */
  stacks?: readonly number[];
  randomProvider?: () => number;
  /** Seat modes to start from, keyed by player id; #9 passes the saved ones. */
  seatModes?: SeatModes;
  /** Saved turn-clock state (#9). Only its time banks are read; call `rearmTurnClock` once the hand is restored. */
  turnClock?: TurnClockState;
  /** Time for the turn clock. Replaceable so tests run on fake time. */
  turnTimer?: TurnTimer;
  /**
   * A saved table to continue from (#9); `openTable` passes it at startup. It
   * replaces `seatModes` and `turnClock`. The constructor throws
   * `RejectedTableState` when the document does not fit `settings` or the
   * players in `db`, or cannot be restored. Call `rearmTurnClock` afterwards.
   */
  restore?: TableStateDocument;
}

export class TableRoom {
  private readonly db: DatabaseSync;
  private readonly settings: Readonly<TableSettings>;
  private readonly stacks?: readonly number[];
  private readonly engine: EngineAdapter;
  private readonly seats = new Map<string, number>();
  private readonly seatOwners = new Map<number, string>();
  private readonly identities = new Map<Connection, string>();
  private readonly controllers = new Map<string, Connection>();
  /** Plain JSON keyed by player id; only non-`playing` seats have an entry. Saved with the table by #9. */
  private modes: SeatModes;
  private seq = 0;
  private readonly timer: TurnTimer;
  /** Plain JSON keyed by player id; only players who have used some of their time bank have an entry. */
  private timeBanks: TimeBanks;
  /** The one clock: who is being timed and when their turn began, in the timer's own milliseconds. */
  private running: { playerId: string; seat: number; startedAt: number } | null = null;
  /** Cancels the one scheduled deadline; null when none is scheduled. */
  private cancelDeadline: (() => void) | null = null;
  /** Identifies the deadline scheduled last, so a callback from any earlier one does nothing. */
  private armed = 0;
  private closed = false;
  /** The document last written to the database, as text, so an unchanged table is not written again. */
  private lastSaved: string | null = null;
  /** The revision of that document; null until this room has written one. */
  private savedSeq: number | null = null;
  /** Set while writes are failing: when the first one failed (time of day) and how many have. */
  private failing: { since: number; failedWrites: number } | null = null;

  constructor(options: RoomOptions = {}) {
    this.db = options.db ?? openDb(':memory:');
    // A frozen copy: the engine fixes its seats here, so later changes to the caller's object must not reach the room.
    this.settings = Object.freeze({ ...(options.settings ?? DEFAULT_TABLE_SETTINGS) });
    const problems = validateTableSettings(this.settings);
    if (problems.length > 0) throw new Error(`Invalid table settings: ${problems.join(' ')}`);
    this.stacks = options.stacks;
    this.modes = structuredClone(options.seatModes ?? {});
    this.timer = options.turnTimer ?? systemTurnTimer;
    this.timeBanks = { ...(options.turnClock?.timeBanks ?? {}) };
    if (!options.restore) {
      this.engine = new EngineAdapter([], { ...this.settings, randomProvider: options.randomProvider });
      return;
    }
    const saved = options.restore;
    this.engine = this.restoredEngine(saved, options.randomProvider);
    this.seq = saved.seq;
    // The database holds this revision already, whatever happens to the first write of this run.
    this.savedSeq = saved.seq;
    this.modes = structuredClone(saved.seatModes);
    this.timeBanks = { ...saved.timeBanks };
    // Seam for #10 and pre-actions: `saved.nightId` and `saved.preActions` are read here once they exist.
  }

  /**
   * The saved hand, checked against this table: the rules library has no
   * validator for its snapshot, so the check is that it restores, agrees with
   * the settings, seats only known players, and renders for every seat.
   * Rebuilds `seats` and `seatOwners` from the save rather than storing them twice.
   */
  private restoredEngine(saved: TableStateDocument, randomProvider?: () => number): EngineAdapter {
    const library = saved.engine.engine;
    for (const [name, was, engineValue] of [
      ['smallBlind', saved.settings.smallBlind, library.smallBlind],
      ['bigBlind', saved.settings.bigBlind, library.bigBlind],
      ['maxSeats', saved.settings.maxSeats, library.maxPlayers],
    ] as const) {
      if (was !== this.settings[name]) {
        throw new RejectedTableState(`The saved table was played with ${name} ${was}; this table's settings say ${this.settings[name]}.`);
      }
      if (engineValue !== was) throw new RejectedTableState(`The saved hand has ${name} ${String(engineValue)}, not the ${was} saved with it.`);
    }
    if (library.players.length !== this.settings.maxSeats) throw new RejectedTableState('The saved hand has the wrong number of seats.');
    let engine: EngineAdapter;
    try {
      engine = EngineAdapter.restore(saved.engine, { randomProvider });
      for (const { id, seat } of engine.seated()) {
        if (!Number.isSafeInteger(seat) || seat < 0 || seat >= this.settings.maxSeats) throw new Error(`Seat ${String(seat)} is not at this table.`);
        if (this.seatOwners.has(seat)) throw new Error(`Seat ${seat} is saved twice.`);
        if (this.seats.has(id)) throw new Error(`Player ${id} is saved in two seats.`);
        if (!getPlayerById(this.db, id)) throw new Error(`Player ${id} in seat ${seat} is not in the players table.`);
        this.seats.set(id, seat);
        this.seatOwners.set(seat, id);
      }
      engine.audit();
      if (engine.totalChips() !== saved.chips) {
        throw new Error(`It holds ${engine.totalChips()} chips; ${saved.chips} were on the table when it was saved.`);
      }
      for (const viewer of [null, ...this.seatOwners.keys()]) {
        for (const seat of engine.view(viewer).seats) {
          if (seat.player && !(Number.isSafeInteger(seat.player.stack) && seat.player.stack >= 0)) {
            throw new Error(`Seat ${seat.index} has a stack of ${String(seat.player.stack)}.`);
          }
        }
      }
    } catch (error) {
      throw new RejectedTableState(`The saved hand could not be restored: ${error instanceof Error ? error.message : String(error)}`);
    }
    return engine;
  }

  /**
   * The whole table as one document, a copy (#9). Time banks are saved as
   * they stood when the turn in progress began, so a restart refunds what
   * that turn had drawn and the document does not change as a clock runs.
   */
  get tableState(): TableStateDocument {
    return {
      version: TABLE_STATE_VERSION,
      seq: this.seq,
      chips: this.engine.totalChips(),
      settings: { ...this.settings },
      engine: this.engine.save(),
      seatModes: structuredClone(this.modes),
      timeBanks: { ...this.timeBanks },
      nightId: null,
      preActions: {},
    };
  }

  /**
   * Writes the table to the database if it changed since the last write.
   * `publish` calls this before any snapshot is sent, so no player ever sees
   * a table that a restart would not bring back. Synchronous on purpose: one
   * small row, and nothing else happens in between.
   *
   * Provisional (docs/decisions.md): when a write fails the game is not
   * stopped. Play continues from memory, the action is still acknowledged,
   * and the next change, or `close`, tries again. `unsaved` reports it, and
   * one error is logged when writes start failing and one line when they work again.
   */
  save(): void {
    if (this.closed) return;
    try {
      const document = this.tableState;
      const text = JSON.stringify(document);
      // An unchanged table is not written again, but it does count as saved: a change whose
      // write failed and that was then undone leaves the database holding the table as it is.
      if (text !== this.lastSaved) {
        writeTableState(this.db, document.seq, text);
        this.lastSaved = text;
        this.savedSeq = document.seq;
      }
    } catch (error) {
      if (this.failing) this.failing.failedWrites++;
      else {
        this.failing = { since: Date.now(), failedWrites: 1 };
        const kept = this.savedSeq === null ? 'no table at all' : `revision ${this.savedSeq}`;
        console.error(`The table is not being saved. Play continues from memory, but a restart now would bring back ${kept}.`, error);
      }
      return;
    }
    if (this.failing) {
      const { since, failedWrites } = this.failing;
      this.failing = null;
      console.log(`The table is saved again at revision ${this.seq}, after ${failedWrites} failed writes since ${new Date(since).toISOString()}.`);
    }
  }

  /**
   * Null while the database holds the table as it is. Otherwise: since when
   * (milliseconds, time of day) writes have failed, how many failed, and the
   * revision a restart would bring back (null if nothing was ever saved).
   * `GET /healthz` reports it.
   */
  get unsaved(): { since: number; failedWrites: number; savedSeq: number | null } | null {
    return this.failing && { ...this.failing, savedSeq: this.savedSeq };
  }

  receive(connection: Connection, message: ClientMessage): void {
    if (message.kind === 'hello') {
      this.hello(connection, message);
      return;
    }
    const playerId = this.identities.get(connection);
    if (!playerId) return this.error(connection, 'not-identified', 'Join the table first.', message.requestId);
    if (message.kind === 'sync') {
      // The table as it is now, for the asker alone: nothing changes, so no revision and no word to the others.
      try {
        connection.send({ kind: 'snapshot', snapshot: this.snapshot(playerId), replyTo: message.requestId });
      } catch (error) {
        console.error('Could not send local table view:', error);
        this.drop(connection);
        this.publish();
      }
      return;
    }
    if (message.kind === 'sit-out' || message.kind === 'sit-in') {
      // Like presence, a seat mode never changes the hand in progress: no revision to match, none advanced.
      const change = (message.kind === 'sit-out' ? sitOut : sitIn)(seatModeOf(this.modes, playerId));
      if (!change.ok) return this.error(connection, 'illegal-action', change.message, message.requestId);
      this.modes = withMode(this.modes, playerId, change.state);
      return this.publish({ connection, requestId: message.requestId });
    }
    if (message.expectedSeq !== this.seq) {
      return this.error(connection, 'stale-state', 'The table changed. Use the latest view and try again.', message.requestId);
    }
    try {
      if (message.kind === 'deal') {
        const view = this.engine.view(null);
        // A playing seat nobody is connected to is sat out here, so one absent player cannot freeze the hand.
        let modes = this.modes;
        for (const [id] of this.seats) {
          modes = withMode(modes, id, modeAtDeal(seatModeOf(modes, id), this.controllers.has(id)));
        }
        const funded = view.seats.filter((seat) => seat.player && seat.player.stack > 0);
        const away = funded.filter((seat) => !isDealtIn(seatModeOf(modes, this.seatOwners.get(seat.index)!)));
        if (view.handStatus === 'playing') {
          return this.error(connection, 'cannot-deal', 'A hand is already in progress.', message.requestId);
        }
        if (funded.length - away.length < 2) {
          // Refused deals change nothing, including the seat modes worked out above.
          return this.error(connection, 'cannot-deal', 'A deal needs at least two players with chips who are connected and not sitting out.', message.requestId);
        }
        this.engine.deal(away.map((seat) => seat.index));
        this.modes = modes;
        this.timeBanks = Object.fromEntries(Object.keys(this.timeBanks).map((id) =>
          [id, timeBankAtDeal(timeBankOf(this.timeBanks, id, this.settings), this.settings)]));
      } else {
        const seat = this.seats.get(playerId);
        if (seat === undefined) return this.error(connection, 'not-identified', 'Join the table first.', message.requestId);
        this.engine.act(seat, message.action);
      }
    } catch (error) {
      if (!(error instanceof RejectedRequest)) throw error;
      this.error(connection, error.code, error.message, message.requestId);
      return;
    }
    // Once applied, nothing can turn the accepted request into a reported
    // rejection: not what the room then does for seats it plays for (which never
    // throws), nor publication. Failed viewers are closed independently; healthy peers advance.
    this.actForAbsentSeats();
    this.handChanged();
    this.publish({ connection, requestId: message.requestId });
  }

  /**
   * The turn clocks as they are now, as a copy: each player's time bank, with
   * the turn in progress charged up to now, and who is on the clock. The saved
   * table (`tableState`) keeps time banks uncharged for the turn in progress instead.
   */
  get turnClockState(): TurnClockState {
    const running = this.running;
    return {
      timeBanks: { ...(running ? this.chargedBanks(running) : this.timeBanks) },
      running: running && { playerId: running.playerId, seat: running.seat },
    };
  }

  /**
   * Gives whoever is to act a fresh turn clock, without charging their time
   * bank for a clock that was running. #9 calls this once after restoring a
   * table mid-hand; between hands it starts nothing. A seat the room plays for
   * gets no clock: a table saved with one to act is moved on first.
   */
  rearmTurnClock(): void {
    this.stopTurnClock(false);
    if (this.actForAbsentSeats()) this.handChanged();
    else this.startTurnClock();
    this.publish();
  }

  /**
   * Saves the table one last time and stops the turn clock for good. Call
   * when the room is discarded, so no timer outlives it; nothing is written afterwards.
   */
  close(): void {
    if (this.closed) return;
    this.save();
    if (this.failing) {
      const kept = this.savedSeq === null ? 'no table at all' : `revision ${this.savedSeq}`;
      console.error(`The table stopped unsaved: the database holds ${kept}, and play had reached revision ${this.seq}. `
        + `${this.failing.failedWrites} writes failed since ${new Date(this.failing.since).toISOString()}.`);
    }
    this.closed = true;
    this.stopTurnClock(false);
  }

  /** The hand changed: one new revision, and the clock moves to whoever acts next. */
  private handChanged(): void {
    this.seq++;
    this.stopTurnClock(true);
    this.startTurnClock();
  }

  private chargedBanks(running: NonNullable<TableRoom['running']>): TimeBanks {
    return chargedTimeBanks(this.timeBanks, running.playerId, this.elapsedMs(running), this.settings);
  }

  /** Whole milliseconds, so time banks and the clocks sent to clients stay whole numbers. */
  private elapsedMs(running: NonNullable<TableRoom['running']>): number {
    return Math.floor(this.timer.now() - running.startedAt);
  }

  private stopTurnClock(charge: boolean): void {
    this.cancelDeadline?.();
    this.cancelDeadline = null;
    this.armed++;
    if (this.running && charge) this.timeBanks = this.chargedBanks(this.running);
    this.running = null;
  }

  /** Only a player with a decision is timed: run-outs, showdowns and the time between hands have no actor. */
  private startTurnClock(): void {
    if (this.closed) return;
    const { handStatus, turn } = this.engine.view(null);
    if (handStatus !== 'playing' || !turn) return;
    const playerId = this.seatOwners.get(turn.seat)!;
    this.running = { playerId, seat: turn.seat, startedAt: this.timer.now() };
    this.armDeadline(turnBudgetMs(timeBankOf(this.timeBanks, playerId, this.settings), this.settings));
  }

  private armDeadline(delayMs: number): void {
    const armed = ++this.armed;
    this.cancelDeadline = this.timer.schedule(() => {
      if (armed === this.armed) this.deadline();
    // Never more than a timer can hold, whatever the settings say: `deadline` waits out the rest.
    }, timerDelayMs(delayMs));
  }

  /** The scheduled deadline arrived for the clock that is still running. */
  private deadline(): void {
    this.cancelDeadline = null;
    const running = this.running;
    if (!running) return;
    const bank = timeBankOf(this.timeBanks, running.playerId, this.settings);
    const left = turnBudgetMs(bank, this.settings) - (this.timer.now() - running.startedAt);
    // A scheduler may run a little early; the player keeps every millisecond.
    if (left > 0) return this.armDeadline(left);
    try {
      this.missedTurn(running.playerId);
    } catch (error) {
      // Thrown into a timer callback this would take the process down.
      console.error('Could not act for a player whose time ran out:', error);
    }
    // Acting for the player moves the clock on; if it could not, do not leave an expired clock running.
    if (this.running === running) {
      this.stopTurnClock(true);
      // The one change that reaches no `publish`: the time bank just charged.
      this.save();
    }
  }

  /** A copy of every seat mode, keyed by player id, for saving (#9). */
  get seatModes(): SeatModes {
    return structuredClone(this.modes);
  }

  /** An admin sets a seat's mode. Nothing in the protocol calls this yet; #19 adds the request. */
  setSeatMode(playerId: string, mode: SeatMode): void {
    this.changeMode(playerId, adminSetMode(mode));
  }

  /**
   * The player let a turn run out; the turn clock calls this when the turn
   * time and the time bank are both spent. If it is that player's turn, the
   * room acts for them (a check when checking is free, otherwise a fold) so the
   * hand moves on; then the seat becomes `away` by `timeout`. A seat that
   * checked is still in the hand, and from then on the room acts for it at
   * once, with no clock, until the player taps "I'm back" (#49).
   */
  missedTurn(playerId: string): void {
    const seat = this.seats.get(playerId);
    if (seat === undefined) throw new Error('That player is not seated.');
    const view = this.engine.view(seat);
    const onTurn = view.handStatus === 'playing' && view.turn?.seat === seat && view.legalActions !== null;
    const acted = onTurn && this.checkOrFold(seat);
    this.changeMode(playerId, modeAfterMissedTurn(seatModeOf(this.modes, playerId)), acted);
  }

  /** The revision advances only if the hand itself changed; a mode alone is published at the same revision. */
  private changeMode(playerId: string, next: SeatModeState, handChanged = false): void {
    if (!this.seats.has(playerId)) throw new Error('That player is not seated.');
    const current = seatModeOf(this.modes, playerId);
    const modeChanged = current.mode !== next.mode || current.reason !== next.reason;
    if (!modeChanged && !handChanged) return;
    this.modes = withMode(this.modes, playerId, next);
    if (this.actForAbsentSeats() || handChanged) this.handChanged();
    this.publish();
  }

  /**
   * Nobody waits for a seat the room plays for (`actsAtOnce`): while the
   * action is on one, the room acts for it right away, so a run of them is
   * settled in one step, under one revision, with no turn clock. An
   * `auto-fold` seat folds even when a check is free; a seat away by timeout
   * or admin checks when checking is free and otherwise folds. Chips are never
   * put in. Returns whether any acted. It runs after a request has already
   * been applied, so it never throws: a failure is logged and the seat is left
   * to its turn clock. It ends because every pass applies an action to a hand
   * that has finitely many.
   */
  private actForAbsentSeats(): boolean {
    let acted = false;
    try {
      for (;;) {
        const { handStatus, turn } = this.engine.view(null);
        if (handStatus !== 'playing' || !turn) return acted;
        const what = actsAtOnce(seatModeOf(this.modes, this.seatOwners.get(turn.seat)!));
        if (!what) return acted;
        if (!(what === 'fold' ? this.actFor(turn.seat, ['fold', 'check']) : this.checkOrFold(turn.seat))) return acted;
        acted = true;
      }
    } catch (error) {
      console.error('Could not act for a seat the room plays for:', error);
      return acted;
    }
  }

  /** A check when checking is free, otherwise a fold. Returns false when the rules library accepts neither. */
  private checkOrFold(seat: number): boolean {
    return this.actFor(seat, this.engine.view(seat).legalActions?.canCheck ? ['check', 'fold'] : ['fold', 'check']);
  }

  /**
   * The room acts for a seat: the first of `kinds` the rules library accepts.
   * Returns false when it accepts none. The second choice matters because the
   * library refuses a fold that would leave a side pot with nobody to win it
   * (the last player who can act, with the rest all in); that player checks.
   */
  private actFor(seat: number, kinds: readonly ('fold' | 'check')[]): boolean {
    for (const kind of kinds) {
      try {
        this.engine.act(seat, { kind });
        return true;
      } catch (error) {
        if (!(error instanceof RejectedRequest)) throw error;
      }
    }
    return false;
  }

  disconnect(connection: Connection): void {
    if (this.remove(connection)) this.publish();
  }

  private remove(connection: Connection): boolean {
    const id = this.identities.get(connection);
    if (!id) return false;
    if (this.controllers.get(id) === connection) this.controllers.delete(id);
    this.identities.delete(connection);
    return true;
  }

  private hello(connection: Connection, message: HelloMessage): void {
    if (this.identities.has(connection)) {
      return this.error(connection, 'invalid-message', 'This connection already controls a player.');
    }
    // Check before writing, so a rejected join changes no player row.
    const existing = findPlayer(this.db, message);
    if (!existing && 'playerId' in message) {
      return this.error(connection, 'unknown-player', 'Player not found. Enter a name to sit down.');
    }
    if (existing && this.controllers.has(existing.id)) {
      return this.error(connection, 'player-in-use', 'That player is already seated in another tab.');
    }
    let openSeat: number | undefined;
    if (!existing || !this.seats.has(existing.id)) {
      openSeat = [...Array(this.settings.maxSeats).keys()].find((index) => !this.seatOwners.has(index));
      if (openSeat === undefined) return this.error(connection, 'table-full', 'The table is full.');
    }
    const player = savePlayer(this.db, message, existing);
    if (openSeat !== undefined) {
      this.engine.sit({ id: player.id, name: player.name, seat: openSeat, stack: this.stacks?.[openSeat] ?? this.settings.startingStack });
      this.seats.set(player.id, openSeat);
      this.seatOwners.set(openSeat, player.id);
    }
    this.identities.set(connection, player.id);
    this.controllers.set(player.id, connection);
    this.modes = withMode(this.modes, player.id, modeAfterReconnect(seatModeOf(this.modes, player.id)));
    this.publish();
  }

  private snapshot(id: string): TableSnapshot {
    const viewerSeat = this.seats.get(id) ?? null;
    const game = this.engine.view(viewerSeat);
    const running = this.running;
    return {
      ...game,
      seq: this.seq,
      // Time left as of now, so every snapshot of the same turn, a reconnect's included, is current when sent.
      turn: game.turn && running?.seat === game.turn.seat ? {
        seat: game.turn.seat,
        clock: turnClockView(
          timeBankOf(this.timeBanks, running.playerId, this.settings), this.elapsedMs(running), this.settings,
        ),
      } : game.turn,
      seats: game.seats.map((seat) => {
        const ownerId = this.seatOwners.get(seat.index);
        const metadata = ownerId ? getPlayerById(this.db, ownerId) : null;
        const mode = ownerId ? seatModeOf(this.modes, ownerId) : PLAYING;
        // An away seat keeps its real status for a hand it was dealt into, until the next deal;
        // otherwise it shows as sitting out, connected or not.
        const sittingOut = mode.mode === 'away' && (game.handStatus === 'waiting' || seat.player?.status === 'sitting-out');
        return {
          index: seat.index,
          player: seat.player && metadata ? {
            id: metadata.id,
            name: metadata.name,
            avatar: metadata.avatar,
            ...seat.player,
            status: sittingOut ? 'sitting-out' : this.controllers.has(metadata.id) ? seat.player.status : 'disconnected',
            seatMode: mode.mode,
            seatModeReason: mode.reason,
          } : null,
        };
      }),
      preAction: null,
      preActionsEnabled: false,
    };
  }

  /** Every change to the table ends here, so this is where it is saved: first the database, then the players. */
  private publish(receipt?: { connection: Connection; requestId: number }): void {
    // A closed room is being discarded: its sockets drop one by one, and the database may already be shut.
    if (this.closed) return;
    this.save();
    while (this.controllers.size > 0) {
      const failed: Connection[] = [];
      for (const [id, controller] of this.controllers) {
        try {
          controller.send({
            kind: 'snapshot', snapshot: this.snapshot(id),
            ...(controller === receipt?.connection ? { replyTo: receipt.requestId } : {}),
          });
        } catch (error) {
          console.error('Could not publish local table view:', error);
          failed.push(controller);
        }
      }
      if (failed.length === 0) return;
      for (const controller of failed) this.drop(controller);
      // Notify surviving peers of lost presence at the same game revision.
      // Each retry removes at least one failed controller, so this is bounded.
      receipt = undefined;
    }
  }

  private drop(connection: Connection): void {
    this.remove(connection);
    try {
      connection.close();
    } catch (error) {
      console.error('Could not close local table connection:', error);
    }
  }

  private error(connection: Connection, code: RequestErrorCode, message: string, replyTo?: number): void {
    try {
      connection.send({ kind: 'error', code, message, ...(replyTo === undefined ? {} : { replyTo }) });
    } catch (error) {
      console.error('Could not send local table error:', error);
      this.drop(connection);
      this.publish();
    }
  }
}

/** Returns a new map; `playing` is stored as no entry, so the saved state stays small. */
function withMode(modes: SeatModes, playerId: string, state: SeatModeState): SeatModes {
  const { [playerId]: _previous, ...rest } = modes;
  return state.mode === 'playing' ? rest : { ...rest, [playerId]: { mode: state.mode, reason: state.reason } };
}

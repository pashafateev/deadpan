import type { DatabaseSync } from 'node:sqlite';
import { validateTableSettings } from '@deadpan/shared';
import type {
  ClientMessage, HelloMessage, RequestErrorCode, SeatMode, ServerMessage, TableSettings, TableSnapshot,
} from '@deadpan/shared';
import { openDb } from './db';
import { EngineAdapter, RejectedRequest } from './engine/adapter';
import { findPlayer, getPlayerById, savePlayer } from './players';
import {
  adminSetMode, isDealtIn, modeAfterMissedTurn, modeAfterReconnect, modeAtDeal, PLAYING, seatModeOf, sitIn, sitOut,
  type SeatModes, type SeatModeState,
} from './seatModes';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

export interface Connection {
  send(message: ServerMessage): void;
  /** Close an unusable view/transport so the client cannot keep acting stale. */
  close(): void;
}

interface RoomOptions {
  db?: DatabaseSync;
  /** The rules this table plays under; #10 passes the open night's settings here. Defaults when omitted. */
  settings?: TableSettings;
  /** Optional per-seat starting stacks for deterministic tests. */
  stacks?: readonly number[];
  randomProvider?: () => number;
  /** Seat modes to start from, keyed by player id; #9 passes the saved ones. */
  seatModes?: SeatModes;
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

  constructor(options: RoomOptions = {}) {
    this.db = options.db ?? openDb(':memory:');
    // A frozen copy: the engine fixes its seats here, so later changes to the caller's object must not reach the room.
    this.settings = Object.freeze({ ...(options.settings ?? DEFAULT_TABLE_SETTINGS) });
    const problems = validateTableSettings(this.settings);
    if (problems.length > 0) throw new Error(`Invalid table settings: ${problems.join(' ')}`);
    this.stacks = options.stacks;
    this.modes = structuredClone(options.seatModes ?? {});
    this.engine = new EngineAdapter([], { ...this.settings, randomProvider: options.randomProvider });
  }

  receive(connection: Connection, message: ClientMessage): void {
    if (message.kind === 'hello') {
      this.hello(connection, message);
      return;
    }
    const playerId = this.identities.get(connection);
    if (!playerId) return this.error(connection, 'not-identified', 'Join the table first.', message.requestId);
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
      } else {
        const seat = this.seats.get(playerId);
        if (seat === undefined) return this.error(connection, 'not-identified', 'Join the table first.', message.requestId);
        this.engine.act(seat, message.action);
      }
      this.foldAutoFoldSeats();
    } catch (error) {
      if (!(error instanceof RejectedRequest)) throw error;
      this.error(connection, error.code, error.message, message.requestId);
      return;
    }
    // Once applied, publication cannot turn the accepted action into a reported
    // rejection. Failed viewers are closed independently; healthy peers advance.
    this.seq++;
    this.publish({ connection, requestId: message.requestId });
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
   * The player let a turn run out. Nothing calls this yet: the turn timer (#42)
   * will, and this is all it needs to call. If it is that player's turn, the
   * room acts for them (a check when checking is free, otherwise a fold) so the
   * hand moves on; then a `playing` seat becomes `away` by `timeout`. A seat
   * that checked is still in the hand, so the timer calls this again each time
   * the action comes back to it.
   */
  missedTurn(playerId: string): void {
    const seat = this.seats.get(playerId);
    if (seat === undefined) throw new Error('That player is not seated.');
    const view = this.engine.view(seat);
    const onTurn = view.handStatus === 'playing' && view.turn?.seat === seat && view.legalActions !== null;
    if (onTurn) this.engine.act(seat, { kind: view.legalActions!.canCheck ? 'check' : 'fold' });
    this.changeMode(playerId, modeAfterMissedTurn(seatModeOf(this.modes, playerId)), onTurn);
  }

  /** The revision advances only if the hand itself changed; a mode alone is published at the same revision. */
  private changeMode(playerId: string, next: SeatModeState, handChanged = false): void {
    if (!this.seats.has(playerId)) throw new Error('That player is not seated.');
    const current = seatModeOf(this.modes, playerId);
    const modeChanged = current.mode !== next.mode || current.reason !== next.reason;
    if (!modeChanged && !handChanged) return;
    this.modes = withMode(this.modes, playerId, next);
    if (this.foldAutoFoldSeats() || handChanged) this.seq++;
    this.publish();
  }

  /** An `auto-fold` seat folds the moment the action reaches it, even when a check is free. Returns whether any did. */
  private foldAutoFoldSeats(): boolean {
    for (let folded = false; ; folded = true) {
      const { handStatus, turn } = this.engine.view(null);
      if (handStatus !== 'playing' || !turn) return folded;
      if (seatModeOf(this.modes, this.seatOwners.get(turn.seat)!).mode !== 'auto-fold') return folded;
      this.engine.act(turn.seat, { kind: 'fold' });
    }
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
    return {
      ...game,
      seq: this.seq,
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

  private publish(receipt?: { connection: Connection; requestId: number }): void {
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

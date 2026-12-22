import type { DatabaseSync } from 'node:sqlite';
import type { ClientMessage, HelloMessage, RequestErrorCode, ServerMessage, TableSnapshot } from '@deadpan/shared';
import { openDb } from './db';
import { EngineAdapter, RejectedRequest } from './engine/adapter';
import { getPlayerById, InvalidPlayerInput, joinPlayer, resumePlayer } from './players';

export interface Connection {
  send(message: ServerMessage): void;
  /** Close an unusable view/transport so the client cannot keep acting stale. */
  close(): void;
}

interface RoomOptions {
  db?: DatabaseSync;
  maxSeats?: number;
  startingStack?: number;
  /** Optional per-seat starting stacks for deterministic tests. */
  stacks?: readonly number[];
  randomProvider?: () => number;
}

export class TableRoom {
  private readonly db: DatabaseSync;
  private readonly maxSeats: number;
  private readonly startingStack: number;
  private readonly stacks?: readonly number[];
  private readonly engine: EngineAdapter;
  private readonly seats = new Map<string, number>();
  private readonly seatOwners = new Map<number, string>();
  private readonly identities = new Map<Connection, string>();
  private readonly controllers = new Map<string, Connection>();
  private seq = 0;

  constructor(options: RoomOptions = {}) {
    this.db = options.db ?? openDb(':memory:');
    this.maxSeats = options.maxSeats ?? 9;
    this.startingStack = options.startingStack ?? 1000;
    this.stacks = options.stacks;
    this.engine = new EngineAdapter([], { maxSeats: this.maxSeats, randomProvider: options.randomProvider });
  }

  receive(connection: Connection, message: ClientMessage): void {
    if (message.kind === 'hello') {
      this.hello(connection, message);
      return;
    }
    const playerId = this.identities.get(connection);
    if (!playerId) return this.error(connection, 'not-identified', 'Join the table first.', message.requestId);
    if (message.expectedSeq !== this.seq) {
      return this.error(connection, 'stale-state', 'The table changed. Use the latest view and try again.', message.requestId);
    }
    try {
      if (message.kind === 'deal') {
        const view = this.engine.view(null);
        const readyCount = view.seats.filter((seat) => {
          const ownerId = this.seatOwners.get(seat.index);
          return seat.player !== null && seat.player.stack > 0 && ownerId !== undefined && this.controllers.has(ownerId);
        }).length;
        if (readyCount < 2 || view.handStatus === 'playing') {
          return this.error(connection, 'cannot-deal', 'At least two connected players with chips are required to deal, with no hand in progress.', message.requestId);
        }
        this.engine.deal();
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
    // Once applied, publication cannot turn the accepted action into a reported
    // rejection. Failed viewers are closed independently; healthy peers advance.
    this.seq++;
    this.publish({ connection, requestId: message.requestId });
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
    let record;
    try {
      record = 'name' in message
        ? joinPlayer(this.db, { name: message.name, avatar: message.avatar })
        : resumePlayer(this.db, { playerId: message.playerId, avatar: message.avatar });
    } catch (error) {
      if (error instanceof InvalidPlayerInput) {
        return this.error(connection, 'invalid-message', error.message);
      }
      throw error;
    }
    if (!record) {
      return this.error(connection, 'unknown-player', 'Player not found. Enter a name to sit down.');
    }
    if (this.controllers.has(record.id)) {
      return this.error(connection, 'player-in-use', 'That player is already seated in another tab.');
    }
    if (!this.seats.has(record.id)) {
      let openSeat: number | null = null;
      for (let index = 0; index < this.maxSeats; index++) {
        if (!this.seatOwners.has(index)) {
          openSeat = index;
          break;
        }
      }
      if (openSeat === null) {
        return this.error(connection, 'table-full', 'The table is full.');
      }
      const stack = this.stacks?.[openSeat] ?? this.startingStack;
      this.engine.sit({ id: record.id, name: record.name, seat: openSeat, stack });
      this.seats.set(record.id, openSeat);
      this.seatOwners.set(openSeat, record.id);
    }
    this.identities.set(connection, record.id);
    this.controllers.set(record.id, connection);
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
        return {
          index: seat.index,
          player: seat.player && metadata ? {
            id: metadata.id,
            name: metadata.name,
            avatar: metadata.avatar,
            ...seat.player,
            status: this.controllers.has(metadata.id) ? seat.player.status : 'disconnected',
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

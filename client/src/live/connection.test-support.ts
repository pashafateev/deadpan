import type { ServerMessage, TableSnapshot } from '@deadpan/shared';
import { vi } from 'vitest';
import { createConnection, type LifecycleEvent, type LiveSocket, type PageLifecycle, type TokenStorage } from './connection';

export const TEST_PLAYERS = [
  { id: 'player-alex', name: 'Alex', avatar: '🦊', seat: 0 },
  { id: 'player-sam', name: 'Sam', avatar: '🐼', seat: 1 },
] as const;

export class FakeSocket implements LiveSocket {
  readyState = 0;
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onerror: LiveSocket['onerror'] = null;
  onclose: LiveSocket['onclose'] = null;
  sent: string[] = [];
  send = vi.fn((data: string) => this.sent.push(data));
  close = vi.fn(() => { this.readyState = 3; });

  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }

  message(message: ServerMessage) {
    this.receive(JSON.stringify(message));
  }

  closed(code?: number) {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }

  fail() {
    this.onerror?.(new Event('error'));
  }

  messages() {
    return this.sent.map((data) => JSON.parse(data));
  }
}

export function snapshot(patch: Partial<TableSnapshot> = {}): TableSnapshot {
  return {
    seq: 0,
    handStatus: 'waiting',
    maxSeats: 2,
    seats: TEST_PLAYERS.map(({ id, name, avatar, seat }) => ({
      index: seat,
      player: { id, name, avatar, stack: 1000, bet: 0, status: 'active', seatMode: 'playing', seatModeReason: null, cards: { kind: 'none' } },
    })),
    mySeat: 0,
    buttonSeat: null,
    smallBlindSeat: null,
    bigBlindSeat: null,
    blinds: { small: 5, big: 10 },
    street: null,
    board: [],
    pots: [],
    currentBet: 0,
    turn: null,
    legalActions: null,
    preActionsEnabled: false,
    preAction: null,
    winners: [],
    ...patch,
  };
}

export function playing(patch: Partial<TableSnapshot> = {}): TableSnapshot {
  return snapshot({
    seq: 1,
    handStatus: 'playing',
    street: 'preflop',
    turn: { seat: 0, clock: null },
    legalActions: { canFold: true, canCheck: false, callAmount: 5, minRaiseTo: 20, maxRaiseTo: 1000 },
    ...patch,
  });
}

/** Stands in for the page's visibility and network events. */
export function fakeLifecycle() {
  const listeners = new Set<(event: LifecycleEvent) => void>();
  const lifecycle: PageLifecycle = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { lifecycle, listeners, emit: (event: LifecycleEvent) => [...listeners].forEach((listener) => listener(event)) };
}

export function setup(url?: string, options: { storage?: TokenStorage | null; buildVersion?: string } = {}) {
  const sockets: FakeSocket[] = [];
  const createSocket = vi.fn(() => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  const page = fakeLifecycle();
  const connection = createConnection({
    url, createSocket, storage: options.storage ?? null, lifecycle: page.lifecycle, buildVersion: options.buildVersion,
    // No test reaches the network: a page that mounts asks the server about its password gate (#36).
    fetchImpl: () => Promise.reject(new Error('No network in tests.')),
  });
  return { connection, sockets, createSocket, page };
}

export function connected(initial = snapshot(), options: Parameters<typeof setup>[1] = {}) {
  const result = setup(undefined, options);
  result.connection.connect({ name: 'Alex', avatar: '🦊' });
  result.sockets[0]!.open();
  result.sockets[0]!.message({ kind: 'snapshot', snapshot: initial });
  return { ...result, socket: result.sockets[0]! };
}

import type { PlayerAction } from './actions';
import type { TableSnapshot } from './table';

/**
 * Single initial WebSocket handshake message (coordinated with #11): carries
 * optional auth token, join (name + avatar) or resume (playerId + optional avatar),
 * and optional reconnect/deploy fields (`lastSeq`, `buildVersion`).
 */
export type HelloMessage =
  | {
      kind: 'hello';
      token?: string;
      name: string;
      avatar: string;
      lastSeq?: number;
      buildVersion?: string;
    }
  | {
      kind: 'hello';
      token?: string;
      playerId: string;
      avatar?: string;
      lastSeq?: number;
      buildVersion?: string;
    };

export type ClientMessage =
  | HelloMessage
  | { kind: 'deal'; requestId: number; expectedSeq: number }
  | { kind: 'act'; requestId: number; expectedSeq: number; action: PlayerAction };

export const REQUEST_ERROR_CODES = [
  'unauthorized', 'invalid-message', 'not-identified', 'player-in-use', 'table-full',
  'unknown-player', 'stale-state', 'not-your-turn', 'illegal-action', 'cannot-deal',
  'internal-error',
] as const;
export type RequestErrorCode = (typeof REQUEST_ERROR_CODES)[number];

/** replyTo is present only for a response to that connection's game request.
 * Handshake and unsolicited table/presence messages have no replyTo. */
export type ServerMessage =
  | { kind: 'snapshot'; snapshot: TableSnapshot; replyTo?: number }
  | { kind: 'error'; code: RequestErrorCode; message: string; replyTo?: number };

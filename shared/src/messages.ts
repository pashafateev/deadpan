import type { PlayerAction } from './actions';
import type { TableSnapshot } from './table';

/**
 * Single initial WebSocket handshake message (coordinated with #11): carries
 * optional auth token, join by name or resume by remembered playerId, the
 * avatar, and optional reconnect/deploy fields (`lastSeq`, `buildVersion`).
 */
export type HelloMessage = {
  kind: 'hello';
  token?: string;
  avatar: string;
  lastSeq?: number;
  buildVersion?: string;
} & ({ name: string } | { playerId: string });

export type ClientMessage =
  | HelloMessage
  | { kind: 'deal'; requestId: number; expectedSeq: number }
  | { kind: 'act'; requestId: number; expectedSeq: number; action: PlayerAction }
  /**
   * Sit out from the next hand (seat mode `away`, reason `self`). Seat mode
   * requests carry no `expectedSeq`: they never change the hand in progress,
   * so they cannot be stale and do not advance the table revision.
   */
  | { kind: 'sit-out'; requestId: number }
  /** "I'm back": return to `playing` from the next hand. */
  | { kind: 'sit-in'; requestId: number }
  /**
   * Asks for the table as it is now. Only the asker is answered, with a
   * snapshot at the current revision; nothing changes. A page sends it when it
   * is shown again: a snapshot it handled late would otherwise show a turn
   * clock with more time than is left (#42).
   */
  | { kind: 'sync'; requestId: number };

export const REQUEST_ERROR_CODES = [
  'unauthorized', 'invalid-message', 'not-identified', 'player-in-use', 'table-full',
  'unknown-player', 'stale-state', 'not-your-turn', 'illegal-action', 'cannot-deal',
  'internal-error', 'version-mismatch',
] as const;
export type RequestErrorCode = (typeof REQUEST_ERROR_CODES)[number];

/** A connected player with no seat. */
export interface Watcher {
  id: string;
  name: string;
  avatar: string;
}

/** replyTo is present only for a response to that connection's game request.
 * Handshake and unsolicited table/presence messages have no replyTo. */
export type ServerMessage =
  /**
   * `watching` is present only when the viewer has no seat (`snapshot.mySeat`
   * is null): a player who lost all their chips is out for the night and
   * watches (#10). It tells the page who it is, which it otherwise reads from its seat.
   */
  | { kind: 'snapshot'; snapshot: TableSnapshot; replyTo?: number; watching?: Watcher }
  | { kind: 'error'; code: RequestErrorCode; message: string; replyTo?: number }
  /** Sent on every server ping (#11) so the page can tell a live socket from a silently dead one. */
  | { kind: 'heartbeat' };

/**
 * WebSocket close codes that tell the client to stop reconnecting (#11).
 * Any other close is treated as a dropped connection and retried.
 * - `unauthorized`: the session token is missing or no longer valid; show the password prompt.
 * - `nightOver`: the night has ended (#10); show a Rejoin button. Rejoining opens a new night.
 * - `versionMismatch`: the client's build differs from the server's; ask for a reload.
 */
export const CLOSE_CODES = { unauthorized: 4401, nightOver: 4410, versionMismatch: 4426 } as const;

/** The one rule for a build version, shared by the client build, the hello parser and the server's reader. */
export const BUILD_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
export function isValidBuildVersion(value: unknown): value is string {
  return typeof value === 'string' && BUILD_VERSION_PATTERN.test(value);
}

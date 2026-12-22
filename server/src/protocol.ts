import { isValidAvatar, normalizePlayerName } from '@deadpan/shared';
import type { ClientMessage, HelloMessage, PlayerAction } from '@deadpan/shared';

export class InvalidMessage extends Error {
  constructor(public readonly replyTo?: number) {
    super('Invalid message.');
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fields = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const revision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const requestId = (value: unknown): value is number => revision(value) && value > 0;

const HELLO_KEYS = new Set(['kind', 'token', 'name', 'avatar', 'playerId', 'lastSeq', 'buildVersion']);

function hello(value: Record<string, unknown>): HelloMessage {
  if (!Object.keys(value).every((key) => HELLO_KEYS.has(key))) {
    throw new InvalidMessage();
  }
  let token: string | undefined;
  if (value.token !== undefined) {
    if (typeof value.token !== 'string' || value.token.length === 0 || value.token.length > 2048) {
      throw new InvalidMessage();
    }
    token = value.token;
  }
  let lastSeq: number | undefined;
  if (value.lastSeq !== undefined) {
    if (!revision(value.lastSeq)) throw new InvalidMessage();
    lastSeq = value.lastSeq;
  }
  let buildVersion: string | undefined;
  if (value.buildVersion !== undefined) {
    if (typeof value.buildVersion !== 'string' || value.buildVersion.length === 0 || value.buildVersion.length > 64) {
      throw new InvalidMessage();
    }
    buildVersion = value.buildVersion;
  }
  const common = {
    ...(token !== undefined ? { token } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(buildVersion !== undefined ? { buildVersion } : {}),
  };

  const hasName = value.name !== undefined;
  const hasPlayerId = value.playerId !== undefined;
  if (hasName === hasPlayerId) throw new InvalidMessage();

  if (hasName) {
    if (typeof value.name !== 'string' || normalizePlayerName(value.name) === null || !isValidAvatar(value.avatar)) {
      throw new InvalidMessage();
    }
    return { kind: 'hello', ...common, name: value.name, avatar: value.avatar };
  }

  if (typeof value.playerId !== 'string' || value.playerId.length === 0 || value.playerId.length > 128) {
    throw new InvalidMessage();
  }
  if (value.avatar !== undefined && !isValidAvatar(value.avatar)) {
    throw new InvalidMessage();
  }
  return {
    kind: 'hello',
    ...common,
    playerId: value.playerId,
    ...(value.avatar !== undefined ? { avatar: value.avatar } : {}),
  };
}

function action(value: unknown, replyTo?: number): PlayerAction {
  if (record(value)) {
    switch (value.kind) {
      case 'fold':
      case 'check':
      case 'call':
        if (fields(value, ['kind'])) return { kind: value.kind };
        break;
      case 'raise':
        if (fields(value, ['kind', 'to']) && revision(value.to) && value.to > 0) {
          return { kind: 'raise', to: value.to };
        }
    }
  }
  throw new InvalidMessage(replyTo);
}

/** Decode into fresh allowlisted values, never forward raw client objects. */
export function parseClientMessage(raw: string): ClientMessage {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new InvalidMessage();
  }
  if (record(value)) {
    const replyTo = requestId(value.requestId) ? value.requestId : undefined;
    if (value.kind === 'hello') {
      return hello(value);
    } else if (value.kind === 'deal' && fields(value, ['kind', 'expectedSeq', 'requestId'])
      && revision(value.expectedSeq) && replyTo !== undefined) {
      return { kind: 'deal', expectedSeq: value.expectedSeq, requestId: replyTo };
    } else if (value.kind === 'act' && fields(value, ['kind', 'expectedSeq', 'requestId', 'action'])
      && revision(value.expectedSeq) && replyTo !== undefined) {
      return { kind: 'act', expectedSeq: value.expectedSeq, requestId: replyTo, action: action(value.action, replyTo) };
    }
    throw new InvalidMessage(replyTo);
  }
  throw new InvalidMessage();
}

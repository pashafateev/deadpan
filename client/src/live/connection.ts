import {
  isValidAvatar, normalizePlayerName, PLAYER_AVATARS,
  type ClientMessage, type PlayerAction, type RequestErrorCode, type TableSnapshot,
} from '@deadpan/shared';
import { tableControls } from '../table/display';
import { readServerMessage } from './messages';

/** The browser WebSocket subset needed by the controller, injectable in tests. */
export interface LiveSocket {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

export const SESSION_STORAGE_KEY = 'deadpan.sessionToken';
export const PLAYER_ID_STORAGE_KEY = 'deadpan.playerId';
export const AVATAR_STORAGE_KEY = 'deadpan.avatar';

export type ConnectTarget =
  | { name: string; avatar: string }
  | { playerId: string; avatar?: string };

export interface ConnectionError {
  code: RequestErrorCode | 'connection-error' | 'invalid-response';
  message: string;
}

export interface ConnectionState {
  status: 'disconnected' | 'connecting' | 'joining' | 'connected';
  playerId: string | null;
  avatar: string;
  snapshot: TableSnapshot | null;
  pending: { kind: 'deal' | 'act'; expectedSeq: number; requestId: number } | null;
  error: ConnectionError | null;
  authRequired: boolean;
}

export type TokenStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * The configured address (VITE_SERVER_URL) wins. Otherwise use /ws on the page's
 * own origin: the server serves the built client on the same port, and in
 * development Vite proxies /ws to it.
 */
export function getServerUrl(
  configured?: string,
  page: { protocol: string; host: string } | undefined = globalThis.location,
): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  if (page && (page.protocol === 'http:' || page.protocol === 'https:')) {
    return `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}/ws`;
  }
  return 'ws://127.0.0.1:3001/ws';
}

/** Derives the HTTP password-gate endpoint from the configured WebSocket URL. */
export function getSessionUrl(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
  parsed.pathname = '/api/session';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function defaultStorage(): TokenStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readStorage(storage: TokenStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(storage: TokenStorage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    // Storage may be unavailable in private browsing; keep state in memory.
  }
}

function clearStorage(storage: TokenStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Ignore storage errors when clearing stale keys.
  }
}

const CONNECTION_ERROR: ConnectionError = {
  code: 'connection-error',
  message: 'Connection unavailable. Check that the local game server is running, then reconnect manually.',
};
const INVALID_RESPONSE: ConnectionError = {
  code: 'invalid-response',
  message: 'The server sent an unexpected response. Reconnect before continuing.',
};
const OPEN = 1;
type RequestIntent =
  | Omit<Extract<ClientMessage, { kind: 'deal' }>, 'requestId'>
  | Omit<Extract<ClientMessage, { kind: 'act' }>, 'requestId'>;

/**
 * Owns transport state, not poker state. Only incoming snapshots change the
 * table; requests carry the revision actually displayed by their caller.
 */
export function createConnection(options: {
  url?: string;
  createSocket?: (url: string) => LiveSocket;
  storage?: TokenStorage | null;
  fetchImpl?: typeof fetch;
} = {}) {
  const url = getServerUrl(options.url);
  const createSocket = options.createSocket ?? ((address: string) => new WebSocket(address));
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const storedPlayerId = readStorage(storage, PLAYER_ID_STORAGE_KEY);
  const storedAvatar = readStorage(storage, AVATAR_STORAGE_KEY);
  let state: ConnectionState = {
    status: 'disconnected',
    playerId: storedPlayerId || null,
    avatar: isValidAvatar(storedAvatar) ? storedAvatar : PLAYER_AVATARS[0],
    snapshot: null,
    pending: null,
    error: null,
    authRequired: false,
  };
  let socket: LiveSocket | null = null;
  let sessionToken: string | null = null;
  let activeTarget: ConnectTarget | null = null;
  let disposed = false;
  let requestCounter = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ConnectionState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const releaseSocket = () => {
    const previous = socket;
    socket = null;
    if (!previous) return;
    previous.onopen = previous.onmessage = previous.onerror = previous.onclose = null;
    try {
      previous.close();
    } catch {
      // The socket is already invalidated, even if the browser cannot close it.
    }
  };

  const stop = (error: ConnectionError | null, extra: Partial<ConnectionState> = {}) => {
    releaseSocket();
    // Retain the last private snapshot for a read-only disconnected display.
    update({ status: 'disconnected', pending: null, error, ...extra });
  };

  const send = (message: ClientMessage): boolean => {
    if (!socket || socket.readyState !== OPEN) {
      stop(CONNECTION_ERROR);
      return false;
    }
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      stop(CONNECTION_ERROR);
      return false;
    }
  };

  const samePlayerAsSnapshot = (target: ConnectTarget): boolean => {
    const currentMe = state.snapshot && state.snapshot.mySeat !== null
      ? state.snapshot.seats[state.snapshot.mySeat]?.player ?? null
      : null;
    if (!currentMe) return false;
    if ('playerId' in target) return currentMe.id === target.playerId;
    const targetKey = normalizePlayerName(target.name)?.nameKey;
    const currentKey = normalizePlayerName(currentMe.name)?.nameKey;
    return targetKey !== undefined && targetKey === currentKey;
  };

  const connect = (target: ConnectTarget) => {
    if (disposed) return;
    releaseSocket();
    activeTarget = target;
    const nextAvatar = target.avatar && isValidAvatar(target.avatar) ? target.avatar : state.avatar;
    update({
      status: 'connecting',
      avatar: nextAvatar,
      pending: null,
      error: null,
      snapshot: samePlayerAsSnapshot(target) ? state.snapshot : null,
    });
    let current: LiveSocket;
    try {
      current = createSocket(url);
    } catch {
      stop(CONNECTION_ERROR);
      return;
    }
    socket = current;

    // Identity checks protect against events already queued before detaching
    // handlers from a replaced, disconnected, or disposed socket.
    current.onopen = () => {
      if (socket !== current || state.status !== 'connecting') return;
      if (!sessionToken) {
        const stored = readStorage(storage, SESSION_STORAGE_KEY);
        if (stored) sessionToken = stored;
      }
      update({ status: 'joining' });
      const tokenPart = sessionToken ? { token: sessionToken } : {};
      if ('name' in target) {
        send({ kind: 'hello', ...tokenPart, name: target.name, avatar: target.avatar });
      } else {
        send({
          kind: 'hello',
          ...tokenPart,
          playerId: target.playerId,
          ...(target.avatar !== undefined ? { avatar: target.avatar } : {}),
        });
      }
    };
    current.onmessage = (event) => {
      if (socket !== current || (state.status !== 'joining' && state.status !== 'connected')) return;
      const message = readServerMessage(event.data);
      if (!message) {
        stop(INVALID_RESPONSE);
        return;
      }
      if (message.kind === 'error') {
        const error = { code: message.code, message: message.message };
        if (message.code === 'unauthorized') {
          sessionToken = null;
          clearStorage(storage, SESSION_STORAGE_KEY);
          stop(error, { authRequired: true });
        } else if (message.code === 'unknown-player') {
          clearStorage(storage, PLAYER_ID_STORAGE_KEY);
          stop(error, { playerId: null });
        } else if (state.status === 'joining') {
          stop(error);
        } else if (state.pending) {
          if (message.replyTo === state.pending.requestId) update({ error, pending: null });
        } else if (message.replyTo === undefined) update({ error });
        return;
      }

      const view = message.snapshot;
      const me = view.mySeat !== null ? view.seats[view.mySeat]?.player ?? null : null;
      if (!me) {
        stop(INVALID_RESPONSE);
        return;
      }
      if (activeTarget && 'playerId' in activeTarget && me.id !== activeTarget.playerId) {
        stop(INVALID_RESPONSE);
        return;
      }
      if (state.status === 'connected' && state.playerId !== null && me.id !== state.playerId) {
        stop(INVALID_RESPONSE);
        return;
      }
      const initial = state.status === 'joining';
      const acknowledged = state.pending !== null && message.replyTo === state.pending.requestId;
      // A deliberate new connection may see seq reset after a server restart.
      if (!initial && state.snapshot && view.seq < state.snapshot.seq) {
        if (acknowledged) update({ pending: null });
        return;
      }
      writeStorage(storage, PLAYER_ID_STORAGE_KEY, me.id);
      writeStorage(storage, AVATAR_STORAGE_KEY, me.avatar);
      update({
        status: 'connected',
        playerId: me.id,
        avatar: me.avatar,
        snapshot: view,
        error: null,
        authRequired: false,
        pending: acknowledged ? null : state.pending,
      });
    };
    current.onerror = () => {
      if (socket === current) stop(CONNECTION_ERROR);
    };
    current.onclose = () => {
      if (socket === current) stop(CONNECTION_ERROR);
    };
  };

  const authenticate = async (password: string): Promise<{ ok: true } | { ok: false; message: string }> => {
    if (disposed) return { ok: false, message: 'Connection is closed.' };
    let response: Response;
    try {
      response = await fetchImpl(getSessionUrl(url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
    } catch {
      return { ok: false, message: 'Could not reach the server. Try again.' };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // Fall through to status-based error handling.
    }
    const record = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? body as Record<string, unknown>
      : null;
    if (!response.ok) {
      const message = typeof record?.error === 'string' && record.error.length > 0
        ? record.error
        : 'Could not verify the password.';
      return { ok: false, message };
    }
    const token = record?.token;
    if (typeof token !== 'string' || token.length === 0) {
      return { ok: false, message: 'The server sent an invalid session token.' };
    }
    sessionToken = token;
    writeStorage(storage, SESSION_STORAGE_KEY, token);
    update({ authRequired: false, error: null });
    return { ok: true };
  };

  const submit = (message: RequestIntent): boolean => {
    const view = state.snapshot;
    if (disposed || state.status !== 'connected' || !view || state.pending || message.expectedSeq !== view.seq) {
      return false;
    }
    if (message.kind === 'deal' ? view.handStatus === 'playing' : tableControls(view) !== 'actions') {
      return false;
    }
    const requestId = ++requestCounter;
    update({ pending: { kind: message.kind, expectedSeq: message.expectedSeq, requestId }, error: null });
    return send({ ...message, requestId });
  };

  return {
    url,
    getState: () => state,
    subscribe: (listener: () => void) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    connect,
    authenticate,
    disconnect: () => { if (!disposed) stop(null); },
    deal: (expectedSeq: number) => submit({ kind: 'deal', expectedSeq }),
    act: (action: PlayerAction, expectedSeq: number) => submit({ kind: 'act', expectedSeq, action }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stop(null);
      listeners.clear();
    },
  };
}

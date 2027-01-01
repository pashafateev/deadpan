import {
  isValidAvatar, normalizePlayerName, PLAYER_AVATARS,
  type ClientMessage, type PlayerAction, type RequestErrorCode, type TableSnapshot, type Watcher,
} from '@deadpan/shared';
import { tableControls } from '../table/display';
import type { AuthFailure, GateKnowledge } from './gateText';
import { readServerMessage } from './messages';
import {
  ATTEMPT_TIMEOUT_MS, classifyLoss, QUIET_TIMEOUT_MS, reconnectStep, REQUEST_TIMEOUT_MS, STALE_AFTER_HIDDEN_MS,
  type ReconnectEvent, type ReconnectState,
} from './reconnect';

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

export type ConnectTarget = { avatar: string } & ({ name: string } | { playerId: string });

export interface ConnectionError {
  code: RequestErrorCode | 'connection-error' | 'invalid-response';
  message: string;
}

export interface ConnectionState {
  /** `reconnecting` covers the whole automatic retry loop: waiting, opening and resuming. */
  status: 'disconnected' | 'connecting' | 'joining' | 'connected' | 'reconnecting';
  playerId: string | null;
  avatar: string;
  snapshot: TableSnapshot | null;
  pending: { kind: 'deal' | 'act' | 'sit-out' | 'sit-in'; expectedSeq: number; requestId: number } | null;
  error: ConnectionError | null;
  /** Whether the server asks for the table password; see `checkGate`. */
  gate: GateKnowledge;
  /** The password prompt is showing. */
  authRequired: boolean;
  /** The prompt is showing because the server refused a session this browser had stored, not on a first visit. */
  sessionRejected: boolean;
  /**
   * Why reconnecting stopped: the night ended or the server stayed unreachable
   * (offer Rejoin), or this page is out of date (offer Reload).
   */
  stopped: 'night-over' | 'reload' | 'unreachable' | null;
  /**
   * Set while this player has no seat: they lost all their chips and are out
   * for the night (#10). The snapshot then has no seat to read them from.
   */
  watching: Watcher | null;
}

export type LifecycleEvent = 'hidden' | 'visible' | 'online';
/** The page's visibility and network events, injectable in tests. */
export interface PageLifecycle {
  subscribe(listener: (event: LifecycleEvent) => void): () => void;
}

function browserLifecycle(): PageLifecycle | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  return {
    subscribe: (listener) => {
      const visibility = () => listener(document.visibilityState === 'hidden' ? 'hidden' : 'visible');
      const online = () => listener('online');
      document.addEventListener('visibilitychange', visibility);
      window.addEventListener('online', online);
      return () => {
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('online', online);
      };
    },
  };
}

export type TokenStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The configured address (VITE_SERVER_URL) wins. Otherwise use /ws on the page's
 * own origin: the server serves the built client on the same port, and in
 * development Vite proxies /ws to it. An http(s) address is read as ws(s), and
 * from an HTTPS page plain ws:// becomes wss://, which browsers would otherwise
 * block (loopback is exempt, for a local server behind a secure page).
 */
export function getServerUrl(
  configured?: string,
  page: { protocol: string; host: string } | undefined = globalThis.location,
): string {
  const trimmed = configured?.trim();
  if (trimmed) {
    const address = trimmed.replace(/^http(s?):/i, 'ws$1:');
    if (page?.protocol === 'https:' && /^ws:/i.test(address)) {
      try {
        if (!LOOPBACK_HOSTS.has(new URL(address).hostname)) return address.replace(/^ws:/i, 'wss:');
      } catch {
        // Leave an unparsable address for the WebSocket constructor to refuse.
      }
    }
    return address;
  }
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
  message: 'Could not reach the game server. Check your connection and try again.',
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
  /** This build's version, sent in hello so a newer server can ask for a reload. */
  buildVersion?: string;
  lifecycle?: PageLifecycle | null;
} = {}) {
  const url = getServerUrl(options.url);
  const createSocket = options.createSocket ?? ((address: string) => new WebSocket(address));
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const buildVersion = options.buildVersion?.trim() || undefined;
  const lifecycle = options.lifecycle === undefined ? browserLifecycle() : options.lifecycle;
  const storedPlayerId = readStorage(storage, PLAYER_ID_STORAGE_KEY);
  const storedAvatar = readStorage(storage, AVATAR_STORAGE_KEY);
  let state: ConnectionState = {
    status: 'disconnected',
    playerId: storedPlayerId || null,
    avatar: isValidAvatar(storedAvatar) ? storedAvatar : PLAYER_AVATARS[0],
    snapshot: null,
    pending: null,
    error: null,
    gate: 'unknown',
    authRequired: false,
    sessionRejected: false,
    stopped: null,
    watching: null,
  };
  let socket: LiveSocket | null = null;
  /** Where the current socket is in its handshake; `state.status` is what the player sees. */
  let phase: 'closed' | 'connecting' | 'joining' | 'open' = 'closed';
  let machine: ReconnectState = { phase: 'idle' };
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Guards the current socket: the attempt timeout while it opens, the quiet timeout once joined. */
  let socketTimer: ReturnType<typeof setTimeout> | null = null;
  let requestTimer: ReturnType<typeof setTimeout> | null = null;
  /** The latest `sync` still waiting for its answer, and the timer that gives the socket up if none comes. */
  let syncRequestId: number | null = null;
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptStartedAt = 0;
  let stopListening: (() => void) | null = null;
  let connectedAt = 0;
  let hiddenAt: number | null = null;
  let sessionToken: string | null = null;
  /** Whether the current socket's hello carried a session token: a refusal then means the session was rejected. */
  let helloHadToken = false;
  let gateCheck: Promise<void> | null = null;
  let disposed = false;
  let requestCounter = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ConnectionState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const clearRequestTimer = () => {
    if (requestTimer !== null) clearTimeout(requestTimer);
    requestTimer = null;
  };

  const clearSync = () => {
    if (syncTimer !== null) clearTimeout(syncTimer);
    syncTimer = null;
    syncRequestId = null;
  };

  const releaseSocket = () => {
    const previous = socket;
    socket = null;
    phase = 'closed';
    if (socketTimer !== null) clearTimeout(socketTimer);
    socketTimer = null;
    clearRequestTimer();
    clearSync();
    if (!previous) return;
    previous.onopen = previous.onmessage = previous.onerror = previous.onclose = null;
    try {
      previous.close();
    } catch {
      // The socket is already invalidated, even if the browser cannot close it.
    }
  };

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  /** Advance the reconnect state machine and return what it asks for. */
  const step = (event: ReconnectEvent) => {
    const result = reconnectStep(machine, event);
    machine = result.state;
    clearTimer();
    return result.effect;
  };

  const ignoreLifecycle = () => {
    stopListening?.();
    stopListening = null;
    hiddenAt = null;
  };

  /** The user (or disposal) ends the session: no socket, no timer, no listeners. */
  const halt = () => {
    step({ type: 'disconnect' });
    ignoreLifecycle();
    releaseSocket();
    // Retain the last private snapshot for a read-only disconnected display.
    update({ status: 'disconnected', pending: null, error: null });
  };

  /**
   * The current socket is gone or was refused. Depending on why, and on whether
   * a connection had been established, this retries with backoff or stops.
   */
  const lose = (cause: { closeCode?: number; error?: ConnectionError } = {}) => {
    const uptimeMs = phase === 'open' ? Date.now() - connectedAt : 0;
    releaseSocket();
    const outcome = classifyLoss({ closeCode: cause.closeCode, errorCode: cause.error?.code });
    const effect = step({ type: 'lost', outcome, uptimeMs, hidden: hiddenAt !== null });
    if (effect.kind === 'schedule') {
      timer = setTimeout(() => {
        timer = null;
        if (step({ type: 'timer' }).kind === 'open') resume();
      }, effect.delayMs);
      // Retain the last private snapshot for a read-only display while retrying.
      update({ status: 'reconnecting', pending: null, error: null });
      return;
    }
    const patch: Partial<ConnectionState> = { status: 'disconnected', pending: null };
    if (machine.phase === 'stopped' && machine.reason === 'unreachable') {
      // Keep listening to the page: coming back to it is worth one more try.
      update({ ...patch, error: null, stopped: 'unreachable' });
      return;
    }
    ignoreLifecycle();
    if (outcome === 'unauthorized') {
      sessionToken = null;
      clearStorage(storage, SESSION_STORAGE_KEY);
      // No error to show: the password prompt says why it is there, in the page's own words.
      update({ ...patch, error: null, gate: 'required', authRequired: true, sessionRejected: helloHadToken });
    } else if (outcome === 'night-over' || outcome === 'reload') {
      // An out-of-date page cannot use a password prompt; the reloaded one asks again if needed.
      update({ ...patch, error: null, stopped: outcome, ...(outcome === 'reload' ? { authRequired: false } : {}) });
    } else if (cause.error?.code === 'unknown-player') {
      clearStorage(storage, PLAYER_ID_STORAGE_KEY);
      update({ ...patch, error: cause.error, playerId: null });
    } else {
      update({ ...patch, error: cause.error ?? CONNECTION_ERROR });
    }
  };

  const send = (message: ClientMessage): boolean => {
    if (!socket || socket.readyState !== OPEN) {
      lose();
      return false;
    }
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      lose();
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

  /** Opens one socket and runs the hello handshake; `visible` shows its progress in `status`. */
  const open = (target: ConnectTarget, visible: boolean) => {
    releaseSocket();
    phase = 'connecting';
    helloHadToken = false;
    attemptStartedAt = Date.now();
    let current: LiveSocket;
    try {
      current = createSocket(url);
    } catch {
      lose();
      return;
    }
    socket = current;
    /** (Re)arms the one timer watching this socket; when it fires the socket is given up as lost. */
    const watch = (ms: number) => {
      if (socketTimer !== null) clearTimeout(socketTimer);
      socketTimer = setTimeout(() => {
        socketTimer = null;
        if (socket === current) lose();
      }, ms);
    };
    // A connect or hello that hangs must not block the next attempt.
    watch(ATTEMPT_TIMEOUT_MS);

    // Identity checks protect against events already queued before detaching
    // handlers from a replaced, disconnected, or disposed socket.
    current.onopen = () => {
      if (socket !== current || phase !== 'connecting') return;
      if (!sessionToken) {
        const stored = readStorage(storage, SESSION_STORAGE_KEY);
        if (stored) sessionToken = stored;
      }
      phase = 'joining';
      helloHadToken = sessionToken !== null;
      if (visible) update({ status: 'joining' });
      // One message carries everything, so a phone waking up pays one round trip.
      // lastSeq is the revision still on screen; the reply is the latest snapshot.
      send({
        kind: 'hello',
        ...(sessionToken ? { token: sessionToken } : {}),
        ...target,
        ...(state.snapshot ? { lastSeq: state.snapshot.seq } : {}),
        ...(buildVersion ? { buildVersion } : {}),
      });
    };
    current.onmessage = (event) => {
      if (socket !== current || (phase !== 'joining' && phase !== 'open')) return;
      const message = readServerMessage(event.data);
      if (!message) {
        lose({ error: INVALID_RESPONSE });
        return;
      }
      // Browsers hide the server's pings from the page, so the server also sends
      // a heartbeat message. Anything heard proves the socket alive; silence
      // past the quiet timeout means it died without a close event.
      if (phase === 'open') watch(QUIET_TIMEOUT_MS);
      if (message.kind === 'heartbeat') return;
      const syncAnswered = syncRequestId !== null && message.replyTo === syncRequestId;
      if (syncAnswered) clearSync();
      if (message.kind === 'error') {
        // A refused sync still proves the socket alive; the snapshot on screen stays.
        if (syncAnswered) return;
        const error = { code: message.code, message: message.message };
        if (phase === 'joining' || message.code === 'unauthorized' || message.code === 'version-mismatch'
          || message.code === 'unknown-player') {
          lose({ error });
        } else if (state.pending) {
          if (message.replyTo === state.pending.requestId) {
            clearRequestTimer();
            update({ error, pending: null });
          }
        } else if (message.replyTo === undefined) update({ error });
        return;
      }

      const view = message.snapshot;
      // A seated player is read from their seat; one who is out for the night is named by the server.
      const seated = view.mySeat !== null ? view.seats[view.mySeat]?.player ?? null : null;
      const me = seated ?? message.watching ?? null;
      if (!me) {
        lose({ error: INVALID_RESPONSE });
        return;
      }
      if (('playerId' in target && me.id !== target.playerId) || (phase === 'open' && me.id !== state.playerId)) {
        lose({ error: INVALID_RESPONSE });
        return;
      }
      const initial = phase === 'joining';
      const acknowledged = state.pending !== null && message.replyTo === state.pending.requestId;
      if (acknowledged) clearRequestTimer();
      // The reply to hello replaces whatever is on screen, even with a lower
      // revision: a restarted server resumes at the revision it saved, and one
      // whose table was reset starts counting again. Missed revisions are
      // skipped, not replayed.
      if (!initial && state.snapshot && view.seq < state.snapshot.seq) {
        if (acknowledged) update({ pending: null });
        return;
      }
      if (initial) {
        phase = 'open';
        connectedAt = Date.now();
        step({ type: 'joined' });
        watch(QUIET_TIMEOUT_MS);
      }
      writeStorage(storage, PLAYER_ID_STORAGE_KEY, me.id);
      writeStorage(storage, AVATAR_STORAGE_KEY, me.avatar);
      update({
        status: 'connected',
        playerId: me.id,
        avatar: me.avatar,
        snapshot: view,
        error: null,
        // A gated server accepts no hello without a session, so this one is not gated.
        ...(initial && !helloHadToken ? { gate: 'open' as const } : {}),
        authRequired: false,
        sessionRejected: false,
        stopped: null,
        watching: seated ? null : { id: me.id, name: me.name, avatar: me.avatar },
        pending: acknowledged ? null : state.pending,
      });
    };
    current.onerror = () => {
      if (socket === current) lose();
    };
    current.onclose = (event) => {
      if (socket === current) lose({ closeCode: event?.code });
    };
  };

  /** An automatic attempt: resume the remembered player without changing what is on screen. */
  const resume = () => {
    if (!state.playerId) {
      // Unreachable after a join; refuse rather than retry with nobody to resume.
      lose({ error: { code: 'unknown-player', message: 'Enter a name to sit down.' } });
      return;
    }
    open({ playerId: state.playerId, avatar: state.avatar }, false);
  };

  const onLifecycle = (event: LifecycleEvent) => {
    if (disposed) return;
    if (event === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    // A socket can die without a close event while the page is frozen or the
    // network changes, so after a long absence it is replaced, not trusted.
    const stale = event === 'online' || (hiddenAt !== null && Date.now() - hiddenAt >= STALE_AFTER_HIDDEN_MS);
    hiddenAt = null;
    const attemptAgeMs = phase === 'connecting' || phase === 'joining' ? Date.now() - attemptStartedAt : undefined;
    if (step({ type: 'wake', stale, attemptAgeMs }).kind !== 'open') {
      if (event === 'visible') sync();
      return;
    }
    if (state.status !== 'reconnecting') {
      releaseSocket();
      update({ status: 'reconnecting', pending: null, error: null, stopped: null });
    }
    resume();
  };

  /**
   * Asks the server for the table as it is now, on the socket already open. A
   * frozen page handles the snapshots it was sent only when it runs again, and
   * a turn clock counts from the moment it is handled, so one handled late
   * shows more time than is left. The device cannot tell how late that was;
   * the server can simply say what is left now. Every return to the page asks
   * again, and only the answer to the latest ask counts: an earlier answer may
   * itself have waited in a frozen page. No answer means the socket is dead.
   * Nothing on screen changes while waiting, so a quick tab switch shows nothing.
   */
  const sync = () => {
    if (phase !== 'open' || state.status !== 'connected') return;
    clearSync();
    const requestId = ++requestCounter;
    if (!send({ kind: 'sync', requestId })) return;
    syncRequestId = requestId;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (syncRequestId === requestId) lose();
    }, REQUEST_TIMEOUT_MS);
  };

  const connect = (target: ConnectTarget) => {
    if (disposed) return;
    step({ type: 'connect' });
    releaseSocket();
    update({
      status: 'connecting',
      avatar: target.avatar,
      pending: null,
      error: null,
      stopped: null,
      snapshot: samePlayerAsSnapshot(target) ? state.snapshot : null,
    });
    stopListening ??= lifecycle?.subscribe(onLifecycle) ?? null;
    open(target, true);
  };

  /**
   * Asks the server whether it wants the table password (`GET /api/session`),
   * so the page can say which kind of table this is and prompt a first-time
   * visitor before they try to sit down. The answer is kept for the page's
   * lifetime; while the server cannot say, the gate stays unknown and the next
   * call asks again. A stored session is not judged here: the first hello tries it.
   */
  const checkGate = (): Promise<void> => {
    if (disposed || state.gate !== 'unknown') return Promise.resolve();
    gateCheck ??= (async () => {
      let required: unknown;
      try {
        const response = await fetchImpl(getSessionUrl(url), { method: 'GET' });
        if (!response.ok) return;
        required = (await response.json() as { passwordRequired?: unknown } | null)?.passwordRequired;
      } catch {
        return;
      }
      // A hello answered in the meantime has already settled it.
      if (disposed || state.gate !== 'unknown' || typeof required !== 'boolean') return;
      if (!required) {
        update({ gate: 'open' });
        return;
      }
      const hasSession = sessionToken !== null || Boolean(readStorage(storage, SESSION_STORAGE_KEY));
      // Prompt only a page that is idle with nothing else to say. One that is connecting hears
      // from its hello; one told to reload or that the night is over has its own button, and
      // is asked after that if the server still wants a password.
      const idle = state.status === 'disconnected' && state.stopped === null;
      update({ gate: 'required', authRequired: state.authRequired || (idle && !hasSession) });
    })().finally(() => { gateCheck = null; });
    return gateCheck;
  };

  const authenticate = async (password: string): Promise<{ ok: true } | { ok: false; failure: AuthFailure }> => {
    if (disposed) return { ok: false, failure: 'failed' };
    let response: Response;
    try {
      response = await fetchImpl(getSessionUrl(url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
    } catch {
      return { ok: false, failure: 'unreachable' };
    }
    if (response.status === 404) {
      // The server has no password gate (any more): nothing to unlock, so the prompt goes.
      update({ gate: 'open', authRequired: false, sessionRejected: false, error: null });
      return { ok: true };
    }
    if (!response.ok) {
      return { ok: false, failure: response.status === 401 ? 'wrong-password' : response.status === 429 ? 'rate-limited' : 'failed' };
    }
    let token: unknown;
    try {
      token = (await response.json() as { token?: unknown } | null)?.token;
    } catch {
      // Not JSON: no token.
    }
    if (typeof token !== 'string' || token.length === 0) return { ok: false, failure: 'failed' };
    sessionToken = token;
    writeStorage(storage, SESSION_STORAGE_KEY, token);
    update({ gate: 'required', authRequired: false, sessionRejected: false, error: null });
    return { ok: true };
  };

  const submit = (message: RequestIntent): boolean => {
    const view = state.snapshot;
    if (disposed || state.status !== 'connected' || !view || state.pending || message.expectedSeq !== view.seq) {
      return false;
    }
    // Only a seated player with chips deals or acts; one who is out for the night watches.
    if (view.mySeat === null || view.seats[view.mySeat]?.player?.status === 'out') return false;
    if (message.kind === 'deal' ? view.handStatus === 'playing' : tableControls(view) !== 'actions') {
      return false;
    }
    return dispatch(message.kind, message.expectedSeq, (requestId) => ({ ...message, requestId }));
  };

  /**
   * Seat mode requests carry no revision: they never change the hand in
   * progress, so another player's action cannot make them stale. Whether the
   * change is allowed is the server's decision; the client needs only a seat.
   */
  const submitSeatMode = (kind: 'sit-out' | 'sit-in'): boolean => {
    const view = state.snapshot;
    if (disposed || state.status !== 'connected' || !view || state.pending || view.mySeat === null) return false;
    if (view.seats[view.mySeat]?.player?.status === 'out') return false;
    return dispatch(kind, view.seq, (requestId) => ({ kind, requestId }));
  };

  /** One request at a time: mark it pending, send it, and give up on the connection if no reply comes. */
  const dispatch = (
    kind: NonNullable<ConnectionState['pending']>['kind'], seq: number, build: (requestId: number) => ClientMessage,
  ): boolean => {
    const requestId = ++requestCounter;
    // For a seat mode request `expectedSeq` is only the revision on screen when it was sent.
    update({ pending: { kind, expectedSeq: seq, requestId }, error: null });
    if (!send(build(requestId))) return false;
    clearRequestTimer();
    requestTimer = setTimeout(() => {
      requestTimer = null;
      if (state.pending?.requestId === requestId) lose();
    }, REQUEST_TIMEOUT_MS);
    return true;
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
    checkGate,
    authenticate,
    disconnect: () => { if (!disposed) halt(); },
    deal: (expectedSeq: number) => submit({ kind: 'deal', expectedSeq }),
    act: (action: PlayerAction, expectedSeq: number) => submit({ kind: 'act', expectedSeq, action }),
    sitOut: () => submitSeatMode('sit-out'),
    sitIn: () => submitSeatMode('sit-in'),
    dispose: () => {
      if (disposed) return;
      halt();
      disposed = true;
      listeners.clear();
    },
  };
}

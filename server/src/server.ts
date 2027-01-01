import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { CLOSE_CODES, type ServerMessage } from '@deadpan/shared';
import { createRateLimiter, signSessionToken, verifyPassword, verifySessionToken } from './auth';
import { InvalidMessage, parseClientMessage } from './protocol';
import { TableRoom, type Connection } from './room';
import { isAllowedOrigin } from './origin';
import { send, serveStatic } from './static';

/** The WebSocket endpoint; every other path is HTTP. */
export const WEBSOCKET_PATH = '/ws';
/**
 * Password gate endpoint. POST exchanges the shared password for a signed session
 * token; GET tells anyone whether a password is required, and nothing else.
 */
const SESSION_PATH = '/api/session';
const MAX_JSON_BODY_BYTES = 4096;
/** Short enough that proxies do not close a quiet table as idle. */
const PING_INTERVAL_MS = 25_000;
/** A connection that leaves this many pings unanswered is dropped at the next one. */
const MISSED_PINGS_ALLOWED = 2;

interface ServerOptions {
  /** Interface to listen on; defaults to loopback. */
  host?: string;
  port?: number;
  room?: TableRoom;
  /** SQLite database checked by GET /healthz. */
  db?: DatabaseSync;
  /** The built client (client/dist). Without one, only /healthz and /ws work. */
  staticDir?: string;
  /** Exact browser origins for the WebSocket; null or omitted keeps the loopback default. */
  allowedOrigins?: readonly string[] | null;
  /** Refuses WebSocket connections that send no Origin header. */
  production?: boolean;
  /** Shared table password; when set alongside sessionSecret, enables the password gate. */
  tablePassword?: string | null;
  /** HMAC signing key for stateless session tokens. */
  sessionSecret?: string | null;
  /** Optional custom rate limiter for POST /api/session (defaults to 10/min per IP). */
  rateLimiter?: ReturnType<typeof createRateLimiter>;
  /**
   * Runs the heartbeat: calls `tick` every 25 seconds until the returned
   * function is called. Replaceable so tests can fire ticks by hand.
   */
  heartbeatTimer?: (tick: () => void) => () => void;
  /**
   * The built client's version, or a function returning it, called at each
   * hello. A hello carrying a different one is told to reload; null skips the check.
   */
  buildVersion?: string | null | (() => string | null);
}

function rejectUpgrade(socket: Duplex, status: 401 | 404, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function pathOf(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One process: the built client, GET /healthz, GET and POST /api/session, and the
 * table WebSocket at /ws, all on one port.
 */
export async function startServer({
  host = '127.0.0.1',
  port = 3001,
  db,
  room = new TableRoom({ db }),
  staticDir,
  allowedOrigins = null,
  production = false,
  tablePassword = null,
  sessionSecret = null,
  rateLimiter = createRateLimiter(),
  heartbeatTimer = (tick) => {
    const interval = setInterval(tick, PING_INTERVAL_MS);
    interval.unref();
    return () => clearInterval(interval);
  },
  buildVersion = null,
}: ServerOptions = {}) {
  if ((tablePassword !== null) !== (sessionSecret !== null)) {
    throw new Error('tablePassword and sessionSecret must be configured together.');
  }
  const authEnabled = tablePassword !== null && sessionSecret !== null;

  const http = createServer((request, response) => {
    const pathname = pathOf(request);
    if (pathname === null) return send(response, 400, 'Bad request.');

    if (pathname === SESSION_PATH) {
      const origin = request.headers.origin;
      const originAllowed = isAllowedOrigin(origin, allowedOrigins, production);
      const cors: Record<string, string> = origin && originAllowed
        ? { 'access-control-allow-origin': origin, vary: 'Origin' }
        : {};
      if (request.method === 'OPTIONS') {
        if (!originAllowed) return sendJson(response, 403, { error: 'Forbidden.' });
        response.writeHead(204, {
          ...cors,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
        });
        return void response.end();
      }
      if (request.method === 'GET') {
        // The page asks this before it has a session, to know whether to prompt for the
        // password (#36). A same-origin GET carries no Origin header, so only a foreign
        // Origin is refused. The answer is no secret: a POST would reveal the same.
        if (origin && !originAllowed) return sendJson(response, 403, { error: 'Forbidden.' });
        return sendJson(response, 200, { passwordRequired: authEnabled }, cors);
      }
      if (request.method !== 'POST') {
        return send(response, 405, 'Method not allowed.', { allow: 'GET, POST, OPTIONS', ...cors });
      }
      if (!originAllowed) return sendJson(response, 403, { error: 'Forbidden.' });
      if (!authEnabled) return sendJson(response, 404, { error: 'Password gate is not enabled.' }, cors);

      void readBody(request, MAX_JSON_BODY_BYTES).then((raw) => {
        if (raw === null) return sendJson(response, 413, { error: 'Request too large.' }, cors);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return sendJson(response, 400, { error: 'Invalid JSON.' }, cors);
        }
        if (
          typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
          || Object.keys(parsed).length !== 1
          || typeof (parsed as Record<string, unknown>).password !== 'string'
        ) {
          return sendJson(response, 400, { error: 'Password is required.' }, cors);
        }
        // shortcut: keys on socket.remoteAddress; read fly-client-ip behind Fly proxy in #13
        const clientIp = request.socket.remoteAddress ?? 'unknown';
        const rate = rateLimiter.check(clientIp);
        if (!rate.allowed) {
          return sendJson(
            response,
            429,
            { error: 'Too many password attempts. Try again later.' },
            { ...cors, 'retry-after': String(rate.retryAfterSec) },
          );
        }
        const password = (parsed as { password: string }).password;
        if (!verifyPassword(password, tablePassword)) {
          rateLimiter.record(clientIp);
          return sendJson(response, 401, { error: 'Incorrect password.' }, cors);
        }
        const token = signSessionToken({ issuedAt: Date.now() }, sessionSecret);
        return sendJson(response, 200, { token }, cors);
      }).catch((error: unknown) => {
        console.error('Session request failed:', error);
        if (!response.headersSent) sendJson(response, 500, { error: 'Internal error.' }, cors);
        else response.destroy();
      });
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return send(response, 405, 'Method not allowed.', { allow: 'GET, HEAD' });
    }
    if (pathname === '/healthz') {
      let ok = true;
      if (db) {
        try {
          db.prepare('SELECT 1').get();
        } catch (error) {
          ok = false;
          console.error('Database health check failed:', error);
        }
      }
      // A table that cannot be saved is reported but still answers 200: failing the check would
      // have the host restart the machine, which loses exactly the play that is not saved.
      const unsaved = ok ? room.unsaved : null;
      const body = JSON.stringify(unsaved ? {
        status: 'degraded',
        unsavedTable: { since: new Date(unsaved.since).toISOString(), failedWrites: unsaved.failedWrites, savedSeq: unsaved.savedSeq },
      } : { status: ok ? 'ok' : 'error' });
      response.writeHead(ok ? 200 : 503, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      });
      return void response.end(request.method === 'HEAD' ? undefined : body);
    }
    if (pathname === WEBSOCKET_PATH) return send(response, 426, 'Upgrade required.', { upgrade: 'websocket' });
    if (!staticDir) return send(response, 404, 'The client is not served by this process. Use `pnpm dev`.');
    void serveStatic(staticDir, request, response, pathname).catch((error: unknown) => {
      console.error('Static file request failed:', error);
      if (!response.headersSent) send(response, 500, 'Internal error.');
      else response.destroy();
    });
  });
  const server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  http.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (pathOf(request) !== WEBSOCKET_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    if (!isAllowedOrigin(request.headers.origin, allowedOrigins, production)) return rejectUpgrade(socket, 401, 'Unauthorized');
    server.handleUpgrade(request, socket, head, (ws) => server.emit('connection', ws, request));
  });
  // Heartbeat: phones that slept, lost signal, or closed the lid leave sockets
  // that never say goodbye. Pinging frees their players for a new tab and keeps
  // proxies from timing out a quiet table. Browsers answer pings by themselves.
  const missedPings = new WeakMap<WebSocket, number>();
  // The page cannot see pings, so each one is followed by a heartbeat message
  // that lets the client notice a socket that has gone quiet.
  const HEARTBEAT = JSON.stringify({ kind: 'heartbeat' } satisfies ServerMessage);
  const stopHeartbeat = heartbeatTimer(() => {
    for (const socket of server.clients) {
      const missed = missedPings.get(socket) ?? 0;
      if (missed >= MISSED_PINGS_ALLOWED) {
        socket.terminate();
        continue;
      }
      missedPings.set(socket, missed + 1);
      if (socket.readyState !== WebSocket.OPEN) continue;
      socket.ping();
      socket.send(HEARTBEAT, (error) => { if (error) socket.terminate(); });
    }
  });
  server.on('connection', (socket) => {
    socket.on('pong', () => missedPings.set(socket, 0));
    let authenticated = !authEnabled;
    const sendMessage = (message: ServerMessage) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message), (error) => { if (error) socket.terminate(); });
      }
    };
    const connection: Connection = {
      send: sendMessage,
      close: (code = 1011, reason = 'Table view unavailable.') => socket.close(code, reason),
    };
    socket.on('error', () => socket.terminate());
    socket.on('close', () => room.disconnect(connection));
    socket.on('message', (data, binary) => {
      let replyTo: number | undefined;
      try {
        if (binary) throw new InvalidMessage();
        const message = parseClientMessage(data.toString());
        if (message.kind === 'hello') {
          // Before the password check: a page from an older build should reload,
          // not be asked for a password by JavaScript that is about to be replaced.
          // lastSeq needs no handling: every hello is answered with the latest snapshot.
          const expected = typeof buildVersion === 'function' ? buildVersion() : buildVersion;
          if (expected !== null && message.buildVersion !== undefined && message.buildVersion !== expected) {
            sendMessage({ kind: 'error', code: 'version-mismatch', message: 'A new version is available. Reload to continue.' });
            socket.close(CLOSE_CODES.versionMismatch, 'Reload required');
            return;
          }
          if (authEnabled && !authenticated) {
            if (!message.token || verifySessionToken(message.token, sessionSecret) === null) {
              sendMessage({ kind: 'error', code: 'unauthorized', message: 'Session expired or invalid. Enter the table password.' });
              socket.close(CLOSE_CODES.unauthorized, 'Unauthorized');
              return;
            }
            authenticated = true;
          }
          room.receive(connection, message);
          return;
        }
        if (!authenticated) {
          sendMessage({ kind: 'error', code: 'unauthorized', message: 'Authentication required.' });
          socket.close(CLOSE_CODES.unauthorized, 'Unauthorized');
          return;
        }
        replyTo = message.requestId;
        room.receive(connection, message);
      } catch (error) {
        if (error instanceof InvalidMessage) {
          if (!authenticated) {
            sendMessage({ kind: 'error', code: 'unauthorized', message: 'Authentication required.' });
            socket.close(CLOSE_CODES.unauthorized, 'Unauthorized');
          } else {
            sendMessage({
              kind: 'error', code: 'invalid-message', message: 'Invalid message.',
              ...(error.replyTo === undefined ? {} : { replyTo: error.replyTo }),
            });
          }
        } else {
          // Never send an engine exception (which may include private state)
          // back over the connection.
          console.error('Table request failed:', error);
          sendMessage({
            kind: 'error', code: 'internal-error', message: 'The table could not process that request.',
            ...(replyTo === undefined ? {} : { replyTo }),
          });
        }
      }
    });
  });
  server.on('error', (error) => console.error('WebSocket server error:', error));
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => {
      http.off('error', reject);
      http.on('error', (error) => console.error('HTTP server error:', error));
      resolve();
    });
  });
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  let closing: Promise<void> | undefined;
  return {
    host,
    port: address.port,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      stopHeartbeat();
      // Stops the turn clock, so no deadline fires into a server that is gone.
      room.close();
      for (const socket of server.clients) socket.terminate();
      server.close();
      http.close((error) => error ? reject(error) : resolve());
      http.closeAllConnections();
    }),
  };
}

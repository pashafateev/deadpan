import { createServer, type IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import type { ServerMessage } from '@deadpan/shared';
import { InvalidMessage, parseClientMessage } from './protocol';
import { TableRoom, type Connection } from './room';
import { isAllowedOrigin } from './origin';
import { send, serveStatic } from './static';

/** The WebSocket endpoint; every other path is HTTP. */
export const WEBSOCKET_PATH = '/ws';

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

/**
 * One process: the built client, GET /healthz, and the table WebSocket at
 * /ws, all on one port. Unauthenticated until the gate (#5).
 */
export async function startServer({
  host = '127.0.0.1', port = 3001, room = new TableRoom(), db, staticDir, allowedOrigins = null, production = false,
}: ServerOptions = {}) {
  const http = createServer((request, response) => {
    const pathname = pathOf(request);
    if (pathname === null) return send(response, 400, 'Bad request.');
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
      const body = JSON.stringify({ status: ok ? 'ok' : 'error' });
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
  server.on('connection', (socket) => {
    const send = (message: ServerMessage) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message), (error) => { if (error) socket.terminate(); });
      }
    };
    const connection: Connection = { send, close: () => socket.close(1011, 'Table view unavailable.') };
    socket.on('error', () => socket.terminate());
    socket.on('close', () => room.disconnect(connection));
    socket.on('message', (data, binary) => {
      let replyTo: number | undefined;
      try {
        if (binary) throw new InvalidMessage();
        const message = parseClientMessage(data.toString());
        if (message.kind !== 'identify') replyTo = message.requestId;
        room.receive(connection, message);
      } catch (error) {
        if (error instanceof InvalidMessage) {
          send({
            kind: 'error', code: 'invalid-message', message: 'Invalid message.',
            ...(error.replyTo === undefined ? {} : { replyTo: error.replyTo }),
          });
        } else {
          // Never send an engine exception (which may include private state)
          // back over the connection.
          console.error('Table request failed:', error);
          send({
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
      for (const socket of server.clients) socket.terminate();
      server.close();
      http.close((error) => error ? reject(error) : resolve());
      http.closeAllConnections();
    }),
  };
}

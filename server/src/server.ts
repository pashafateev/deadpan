import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import type { ServerMessage } from '@deadpan/shared';
import { InvalidMessage, parseClientMessage } from './protocol';
import { TableRoom, type Connection } from './room';
import { isLocalDevelopmentOrigin } from './origin';

export interface ServerOptions {
  host?: string;
  port?: number;
  /** Exact browser origins allowed to connect; null keeps the loopback-only development check. */
  allowedOrigins?: readonly string[] | null;
  /** The built client to serve; omitted in development, where Vite serves it. */
  clientDir?: string;
  room?: TableRoom;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function reply(response: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'content-type': type });
  response.end(body);
}

async function handleHttp(request: IncomingMessage, response: ServerResponse, clientDir: string | undefined) {
  if (request.method !== 'GET') return reply(response, 405, 'Method not allowed.');
  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  // shortcut: healthy once listening, #4 adds "database open".
  if (pathname === '/healthz') return reply(response, 200, 'ok');
  if (clientDir === undefined) return reply(response, 404, 'Not found.');
  const root = path.resolve(clientDir);
  let file: string;
  try {
    file = path.resolve(root, `.${decodeURIComponent(pathname)}`);
  } catch {
    return reply(response, 400, 'Bad request.');
  }
  if (file !== root && !file.startsWith(root + path.sep)) return reply(response, 404, 'Not found.');
  const isFile = await stat(file).then((info) => info.isFile(), () => false);
  if (!isFile) {
    // Client routes like /live have no extension and get the app; missing assets stay 404.
    if (path.extname(pathname) !== '') return reply(response, 404, 'Not found.');
    file = path.join(root, 'index.html');
  }
  reply(response, 200, await readFile(file), CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream');
}

/** One process: the built client, /healthz, and the table WebSocket at /ws on a single port. */
export async function startServer({
  host = '127.0.0.1', port = 3001, allowedOrigins = null, clientDir, room = new TableRoom(),
}: ServerOptions = {}) {
  const httpServer = createServer((request, response) => {
    handleHttp(request, response, clientDir).catch((error: unknown) => {
      console.error('HTTP request failed:', error);
      if (!response.headersSent) reply(response, 500, 'Server error.');
      else response.destroy();
    });
  });
  const server = new WebSocketServer({
    server: httpServer, path: '/ws', maxPayload: 16 * 1024,
    verifyClient: ({ origin }: { origin?: string }) => allowedOrigins === null
      ? isLocalDevelopmentOrigin(origin)
      : origin !== undefined && allowedOrigins.includes(origin),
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
  // ws re-emits the HTTP server's errors here; startup failures reject below instead.
  server.on('error', (error) => { if (httpServer.listening) console.error('Server error:', error); });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  let closing: Promise<void> | undefined;
  return {
    host,
    port: address.port,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      for (const socket of server.clients) socket.terminate();
      server.close();
      httpServer.close((error) => error ? reject(error) : resolve());
      httpServer.closeAllConnections();
    }),
  };
}

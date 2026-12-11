import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

/**
 * Maps a request path to a file inside `root`, or null if it would escape it.
 * Paths without an extension are client routes (like /live) and fall back to
 * index.html; a missing file with an extension is a real 404.
 */
export function resolveStaticPath(root: string, pathname: string): { file: string; fallback: string | null } | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const base = resolve(root);
  const file = resolve(join(base, decoded.endsWith('/') ? `${decoded}index.html` : decoded));
  const inside = relative(base, file);
  if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..' || resolve(base, inside) !== file) return null;
  const index = join(base, 'index.html');
  return { file, fallback: extname(decoded) === '' ? index : null };
}

async function regularFile(path: string) {
  try {
    const info = await stat(path);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

/** Serves the built client from `root`. Caller handles /healthz and methods. */
export async function serveStatic(root: string, request: IncomingMessage, response: ServerResponse, pathname: string) {
  const target = resolveStaticPath(root, pathname);
  if (!target) return send(response, 404, 'Not found.');

  let file = target.file;
  let info = await regularFile(file);
  if (!info && target.fallback) {
    file = target.fallback;
    info = await regularFile(file);
    if (!info) {
      return send(response, 404, 'The client is not built. Run `pnpm build`, or use `pnpm dev` for development.');
    }
  }
  if (!info) return send(response, 404, 'Not found.');

  const isHtml = extname(file) === '.html';
  const hashedAsset = relative(resolve(root), file).startsWith(`assets${sep}`);
  response.writeHead(200, {
    'content-type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': hashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    ...(isHtml ? { 'referrer-policy': 'same-origin' } : {}),
  });
  if (request.method === 'HEAD') return void response.end();
  try {
    await pipeline(createReadStream(file), response);
  } catch {
    response.destroy();
  }
}

export function send(response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) {
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

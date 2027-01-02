import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '@deadpan/shared';
import { openDb } from './db';
import { TableRoom } from './room';
import { createRateLimiter, verifySessionToken } from './auth';
import { startServer } from './server';

const INDEX = '<!doctype html><title>deadpan</title><div id="root"></div>';
let staticDir: string;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  staticDir = await mkdtemp(join(tmpdir(), 'deadpan-static-'));
  await mkdir(join(staticDir, 'assets'));
  await writeFile(join(staticDir, 'index.html'), INDEX);
  await writeFile(join(staticDir, 'assets', 'app-abc123.js'), 'console.log("app");');
  await writeFile(join(staticDir, 'assets', 'app-abc123.css'), 'body{}');
  await writeFile(join(staticDir, 'favicon.svg'), '<svg/>');
  cleanups.push(() => rm(staticDir, { recursive: true, force: true }));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function start(options: Parameters<typeof startServer>[0] = {}) {
  const server = await startServer({ port: 0, staticDir, ...options });
  cleanups.push(server.close);
  return { ...server, url: `http://127.0.0.1:${server.port}` };
}

describe('HTTP on the WebSocket port', () => {
  test('GET /healthz returns 200 and is never answered by the client fallback', async () => {
    const server = await start();
    const response = await fetch(`${server.url}/healthz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok' });
    expect((await fetch(`${server.url}/healthz`, { method: 'HEAD' })).status).toBe(200);
  });

  test('GET /healthz stays 200 while the table cannot be saved, and says so in its body', async () => {
    // A failing health check would have the host restart the machine, losing exactly the unsaved play.
    const room = new TableRoom();
    const server = await start({ room });
    vi.spyOn(room, 'unsaved', 'get').mockReturnValue({ since: Date.UTC(2026, 11, 27, 20, 0, 0), failedWrites: 6, savedSeq: 1 });
    const response = await fetch(`${server.url}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'degraded',
      unsavedTable: { since: '2026-12-27T20:00:00.000Z', failedWrites: 6, savedSeq: 1 },
    });
    expect((await fetch(`${server.url}/healthz`, { method: 'HEAD' })).status).toBe(200);
  });

  test('GET /healthz queries the database and returns 503 if it fails', async () => {
    const db = openDb(':memory:');
    cleanups.push(async () => { if (db.isOpen) db.close(); });
    const server = await start({ db });
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.close();
    const failed = await fetch(`${server.url}/healthz`);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(await failed.json()).toEqual({ status: 'error' });
    expect((await fetch(`${server.url}/healthz`, { method: 'HEAD' })).status).toBe(503);
    expect(log).toHaveBeenCalledWith('Database health check failed:', expect.any(Error));
  });

  test('serves the built client and its assets with content types', async () => {
    const server = await start();
    const index = await fetch(`${server.url}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(index.headers.get('cache-control')).toBe('no-cache');
    expect(await index.text()).toBe(INDEX);

    const script = await fetch(`${server.url}/assets/app-abc123.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(script.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await script.text()).toBe('console.log("app");');

    expect((await fetch(`${server.url}/assets/app-abc123.css`)).headers.get('content-type'))
      .toBe('text/css; charset=utf-8');
    expect((await fetch(`${server.url}/favicon.svg`)).headers.get('content-type')).toBe('image/svg+xml');
  });

  test('client routes such as /live fall back to index.html, but missing files do not', async () => {
    const server = await start();
    for (const path of ['/live', '/live/', '/some/deep/route', '/live?x=1']) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toBe(INDEX);
    }
    expect((await fetch(`${server.url}/assets/missing-123.js`)).status).toBe(404);
    expect((await fetch(`${server.url}/missing.png`)).status).toBe(404);
  });

  test('never serves files outside the client folder', async () => {
    await writeFile(join(staticDir, '..', 'deadpan-secret.txt'), 'secret');
    cleanups.push(() => rm(join(staticDir, '..', 'deadpan-secret.txt'), { force: true }));
    const server = await start();
    for (const path of ['/../deadpan-secret.txt', '/%2e%2e/deadpan-secret.txt', '/assets/%2e%2e%2f..%2fdeadpan-secret.txt', '/%00', '/%E0%A4%A']) {
      const response = await fetch(`${server.url}${path}`);
      const body = await response.text();
      expect(body, path).not.toContain('secret');
      expect([200, 400, 404], path).toContain(response.status);
    }
  });

  test('only GET and HEAD are accepted', async () => {
    const server = await start();
    const response = await fetch(`${server.url}/`, { method: 'POST', body: 'x' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  test('without a built client the server still answers /healthz and says the client is missing', async () => {
    const server = await start({ staticDir: join(staticDir, 'does-not-exist') });
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
    const page = await fetch(`${server.url}/live`);
    expect(page.status).toBe(404);
    expect(await page.text()).toMatch(/pnpm build/);
  });
});

describe('WebSocket on the same port as the client', () => {
  function open(url: string, origin?: string) {
    const socket = new WebSocket(url, origin === undefined ? {} : { origin });
    cleanups.push(async () => { socket.terminate(); });
    return new Promise<WebSocket>((resolve, reject) => {
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
    });
  }

  test('a page served by this server connects to /ws on its own origin and plays', async () => {
    const server = await start();
    const page = await fetch(`${server.url}/live`);
    expect(page.status).toBe(200);
    const socket = await open(`ws://127.0.0.1:${server.port}/ws`, server.url);
    const message = new Promise<ServerMessage>((resolve) => {
      socket.once('message', (raw) => resolve(JSON.parse(raw.toString())));
    });
    socket.send(JSON.stringify({ kind: 'hello', name: 'Alex', avatar: '🦊' }));
    expect(await message).toMatchObject({ kind: 'snapshot', snapshot: { mySeat: 0 } });
  });

  test('upgrades on any other path are refused, including /healthz and client routes', async () => {
    const server = await start();
    for (const path of ['/', '/live', '/healthz', '/ws/extra']) {
      await expect(open(`ws://127.0.0.1:${server.port}${path}`), path).rejects.toThrow('Unexpected server response: 404');
    }
  });

  test('ALLOWED_ORIGINS replaces the loopback default', async () => {
    const server = await start({ allowedOrigins: ['https://deadpan.example'] });
    const ws = `ws://127.0.0.1:${server.port}/ws`;
    await expect(open(ws, 'https://deadpan.example')).resolves.toBeInstanceOf(WebSocket);
    await expect(open(ws, server.url)).rejects.toThrow('Unexpected server response: 401');
    await expect(open(ws, 'https://evil.example')).rejects.toThrow('Unexpected server response: 401');
  });

  test('in development a connection without an Origin header is accepted', async () => {
    const server = await start();
    await expect(open(`ws://127.0.0.1:${server.port}/ws`)).resolves.toBeInstanceOf(WebSocket);
  });

  test('production listens on the configured host and refuses a connection without an Origin header', async () => {
    const server = await start({ host: '0.0.0.0', production: true, allowedOrigins: ['https://deadpan.example'] });
    expect(server.host).toBe('0.0.0.0');
    const ws = `ws://127.0.0.1:${server.port}/ws`;
    await expect(open(ws, 'https://deadpan.example')).resolves.toBeInstanceOf(WebSocket);
    await expect(open(ws)).rejects.toThrow('Unexpected server response: 401');
  });
});

describe('POST /api/session password gate', () => {
  const SECRET = 's'.repeat(32);

  test('issues a signed session token for the right password and rejects wrong or malformed attempts', async () => {
    const server = await start({ tablePassword: 'river', sessionSecret: SECRET });
    const ok = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const body = await ok.json() as { token: string };
    expect(verifySessionToken(body.token, SECRET)).toMatchObject({ issuedAt: expect.any(Number) });

    const wrong = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(wrong.status).toBe(401);

    const bad = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river', extra: 1 }),
    });
    expect(bad.status).toBe(400);

    const malformed = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);

    const nonString = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 123 }),
    });
    expect(nonString.status).toBe(400);

    const oversized = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(5000) }),
    });
    expect(oversized.status).toBe(413);

    expect((await fetch(`${server.url}/api/session`)).status).toBe(405);
  });

  test('rate limits repeated failed password attempts per IP without counting valid logins', async () => {
    const server = await start({
      tablePassword: 'river',
      sessionSecret: SECRET,
      rateLimiter: createRateLimiter({ limit: 2, windowMs: 60_000 }),
    });
    const post = (password: string) => fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect((await post('river')).status).toBe(200);
    expect((await post('river')).status).toBe(200);
    expect((await post('wrong')).status).toBe(401);
    expect((await post('wrong')).status).toBe(401);
    const limited = await post('wrong');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  test('uses fly-client-ip for rate limiting in production only, falling back to remoteAddress', async () => {
    const prod = await start({
      tablePassword: 'river',
      sessionSecret: SECRET,
      allowedOrigins: ['https://deadpan.fly.dev'],
      production: true,
      rateLimiter: createRateLimiter({ limit: 1, windowMs: 60_000 }),
    });
    const postProd = (flyIp?: string) => fetch(`${prod.url}/api/session`, {
      method: 'POST',
      headers: {
        origin: 'https://deadpan.fly.dev',
        'content-type': 'application/json',
        ...(flyIp === undefined ? {} : { 'fly-client-ip': flyIp }),
      },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect((await postProd('203.0.113.10')).status).toBe(401);
    expect((await postProd('203.0.113.10')).status).toBe(429);
    expect((await postProd('203.0.113.11')).status).toBe(401);
    expect((await postProd('  ')).status).toBe(401);
    expect((await postProd()).status).toBe(429);

    const dev = await start({
      tablePassword: 'river',
      sessionSecret: SECRET,
      rateLimiter: createRateLimiter({ limit: 1, windowMs: 60_000 }),
    });
    const postDev = (flyIp: string) => fetch(`${dev.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'fly-client-ip': flyIp },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect((await postDev('203.0.113.10')).status).toBe(401);
    expect((await postDev('203.0.113.11')).status).toBe(429);
  });

  test('returns 404 when the password gate is not configured, and enforces allowed origins', async () => {
    const openServer = await start();
    expect((await fetch(`${openServer.url}/api/session`, {
      method: 'POST',
      body: JSON.stringify({ password: 'river' }),
    })).status).toBe(404);

    const locked = await start({
      tablePassword: 'river',
      sessionSecret: SECRET,
      allowedOrigins: ['https://deadpan.example'],
    });
    const preflight = await fetch(`${locked.url}/api/session`, {
      method: 'OPTIONS',
      headers: { origin: 'https://deadpan.example' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://deadpan.example');

    const foreign = await fetch(`${locked.url}/api/session`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    expect(foreign.status).toBe(403);

    const foreignPreflight = await fetch(`${locked.url}/api/session`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    });
    expect(foreignPreflight.status).toBe(403);

    const prod = await start({
      tablePassword: 'river',
      sessionSecret: SECRET,
      allowedOrigins: ['https://deadpan.example'],
      production: true,
    });
    const missingOrigin = await fetch(`${prod.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'river' }),
    });
    expect(missingOrigin.status).toBe(403);
  });

  test('refuses to start if only one of tablePassword or sessionSecret is configured', async () => {
    await expect(start({ tablePassword: 'river' })).rejects.toThrow(/configured together/);
    await expect(start({ sessionSecret: SECRET })).rejects.toThrow(/configured together/);
  });
});

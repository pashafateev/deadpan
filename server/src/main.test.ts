import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import WebSocket from 'ws';

const ORIGIN = 'https://deadpan.example';

// Runs the real entry point with production config: env parsing, DATA_DIR, SQLite and the gate together.
test('the production process serves /healthz, gates /ws behind a password session, and refuses foreign origins', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'deadpan-main-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: '0',
      DATA_DIR: dataDir,
      TABLE_PASSWORD: 'river',
      SESSION_SECRET: 's'.repeat(32),
      ALLOWED_ORIGINS: ORIGIN,
    },
  });
  const exited = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve); });
  try {
    let output = '';
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 15_000);
      const read = (chunk: Buffer) => {
        output += chunk;
        const match = /http:\/\/[^:\s]+:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Server exited early:\n${output}`)); });
    });
    const http = `http://127.0.0.1:${port}`;

    expect((await fetch(`${http}/healthz`)).status).toBe(200);
    const session = await fetch(`${http}/api/session`, {
      method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ password: 'river' }),
    });
    expect(session.status).toBe(200);
    const { token } = await session.json() as { token: string };

    const open = (origin: string) => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
    });
    const anonymous = await open(ORIGIN);
    const anonymousReply = new Promise<{ kind: string; code: string }>((resolve) => {
      anonymous.once('message', (raw) => resolve(JSON.parse(raw.toString())));
    });
    anonymous.send(JSON.stringify({ kind: 'identify', playerId: 'dev-a' }));
    expect(await anonymousReply).toMatchObject({ kind: 'error', code: 'unauthorized' });

    const socket = await open(ORIGIN);
    const replies: { kind: string }[] = [];
    socket.on('message', (raw) => replies.push(JSON.parse(raw.toString())));
    socket.send(JSON.stringify({ kind: 'auth', token }));
    socket.send(JSON.stringify({ kind: 'identify', playerId: 'dev-a' }));
    await expect.poll(() => replies.map((reply) => reply.kind)).toEqual(['authenticated', 'snapshot']);
    socket.close();

    await expect(open('https://evil.example')).rejects.toThrow('401');
  } finally {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);

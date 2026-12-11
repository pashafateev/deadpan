import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ConfigError, parseConfig } from './config';
import { startServer, WEBSOCKET_PATH } from './server';

// Both src/main.ts (tsx) and dist/index.js (built) sit two levels below the repo root.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

async function main() {
  let config;
  try {
    config = parseConfig(process.env, { dataDir: `${repoRoot}.data` });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  // Nothing is stored yet; #4 puts the SQLite database here.
  await mkdir(config.dataDir, { recursive: true });

  const server = await startServer({
    host: config.host,
    port: config.port,
    staticDir: `${repoRoot}client/dist`,
    allowedOrigins: config.allowedOrigins,
    production: config.production,
  });
  console.log(`deadpan server: http://${server.host}:${server.port} (WebSocket ${WEBSOCKET_PATH}, health /healthz)`);
  if (!config.production) console.log('Unauthenticated, in-memory development only. Restarting resets the table.');

  // Later work (#9) saves the table here before exit.
  const stop = () => {
    void server.close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error('Cannot start the deadpan server:', error);
  process.exitCode = 1;
});

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildVersion } from './buildVersion';
import { ConfigError, parseConfig } from './config';
import { openDb } from './db';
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
  await mkdir(config.dataDir, { recursive: true });
  const db = openDb(join(config.dataDir, 'deadpan.db'));

  const staticDir = `${repoRoot}client/dist`;
  let server;
  try {
    server = await startServer({
      host: config.host,
      port: config.port,
      db,
      staticDir,
      buildVersion: () => readBuildVersion(staticDir),
      allowedOrigins: config.allowedOrigins,
      production: config.production,
      tablePassword: config.tablePassword,
      sessionSecret: config.sessionSecret,
    });
  } catch (error) {
    db.close();
    throw error;
  }
  console.log(`deadpan server: http://${server.host}:${server.port} (WebSocket ${WEBSOCKET_PATH}, health /healthz)`);
  if (!config.tablePassword) console.log('Unauthenticated, in-memory development only. Restarting resets the table.');

  // Later work (#9) saves the table here before exit.
  const stop = () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    void server.close()
      .catch((error: unknown) => { console.error(error); process.exitCode = 1; })
      .finally(() => {
        if (!db.isOpen) return;
        try {
          db.close();
        } catch (error) {
          console.error(error);
          process.exitCode = 1;
        }
      });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error('Cannot start the deadpan server:', error);
  process.exitCode = 1;
});

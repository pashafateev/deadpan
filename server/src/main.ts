import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildVersion } from './buildVersion';
import { ConfigError, parseConfig } from './config';
import { openDb } from './db';
import { openTable } from './restoreTable';
import { startServer, WEBSOCKET_PATH } from './server';
import { readTableState } from './tableState';
import { DEFAULT_TABLE_SETTINGS } from './tableSettings';

/** Fly stops a machine 10 seconds after SIGTERM (`kill_timeout`); a shutdown that hangs gives up well before that. */
const SHUTDOWN_LIMIT_MS = 5_000;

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

  // The table saved by the last run, continued where it stopped; an empty one when there is none (#9).
  // A night that is still open continues; one whose idle window ran out while stopped ends here (#10).
  let room;
  try {
    if (config.nightIdleMs !== null) console.log(`Development only: a night ends after ${config.nightIdleMs / 1000} seconds with no hand.`);
    room = openTable({ db, settings: DEFAULT_TABLE_SETTINGS, ...(config.nightIdleMs === null ? {} : { nightIdleMs: config.nightIdleMs }) });
    // Only a restored room has a saved table by now; one that replaced a rejected save has not.
    if (readTableState(db) !== null) console.log(`Continuing the saved table at revision ${room.tableState.seq}.`);
    else if (room.nightId !== null) console.log('Tonight is still open, with nobody seated: players sit back down with the stacks they had.');
  } catch (error) {
    db.close();
    throw error;
  }

  const staticDir = `${repoRoot}client/dist`;
  let server;
  try {
    server = await startServer({
      host: config.host,
      port: config.port,
      db,
      room,
      staticDir,
      buildVersion: () => readBuildVersion(staticDir),
      allowedOrigins: config.allowedOrigins,
      production: config.production,
      tablePassword: config.tablePassword,
      sessionSecret: config.sessionSecret,
    });
  } catch (error) {
    room.close();
    db.close();
    throw error;
  }
  console.log(`deadpan server: http://${server.host}:${server.port} (WebSocket ${WEBSOCKET_PATH}, health /healthz)`);
  if (!config.tablePassword) console.log('Development only: no table password is set.');

  const stop = () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    // First, and synchronously: the table is saved after every change already, so this
    // only matters if an earlier write failed. Nothing is written once the room is closed.
    room.close();
    // Closing sockets and the database normally takes milliseconds. If something hangs, leave anyway.
    setTimeout(() => {
      console.error('Shutdown did not finish in time; exiting.');
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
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

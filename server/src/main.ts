import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config';
import { startServer } from './server';

const config = loadConfig(process.env);
mkdirSync(config.dataDir, { recursive: true });

startServer({
  host: config.host,
  port: config.port,
  allowedOrigins: config.allowedOrigins,
  // In development Vite serves the client; the same relative path works from src/ and dist/.
  clientDir: config.production ? fileURLToPath(new URL('../../client/dist', import.meta.url)) : undefined,
}).then((server) => {
  console.log(`Poker server: http://${server.host}:${server.port} (WebSocket at /ws)`);
  if (!config.production) {
    console.log('Unauthenticated, in-memory development only. Restarting resets the table.');
  }
  const stop = () => {
    // #9 saves the table here, before connections close.
    void server.close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}).catch((error: unknown) => {
  console.error('Cannot start the poker server:', error);
  process.exitCode = 1;
});

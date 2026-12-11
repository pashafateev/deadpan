import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The game server's port; `PORT=3002 pnpm dev` moves both the server and this proxy.
const serverPort = process.env.PORT ?? '3001';
const vitePort = 5173;
if (Number(serverPort) === vitePort) {
  // Tools that launch "the app" often set PORT for the web page. Here PORT is
  // the game server's, and sharing Vite's port would shadow one with the other.
  throw new Error(`PORT=${serverPort} is the game server's port and cannot be Vite's ${vitePort}. Unset PORT or pick another.`);
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export default defineConfig({
  plugins: [react()],
  server: {
    port: vitePort,
    // Listen on the local network too, so the playground can be opened from a phone.
    host: true,
    proxy: {
      // The live table's WebSocket, on the page's own origin as in production.
      '^/ws(\\?|$)': {
        target: `ws://127.0.0.1:${serverPort}`,
        ws: true,
        // The game server is unauthenticated until the password gate (#5), so
        // only proxy for this computer, not for devices on the network.
        bypass: (req) => (LOOPBACK.has(req.socket.remoteAddress ?? '') ? undefined : false),
      },
    },
  },
});

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { resolveBuildVersion } from './src/buildVersion';

// The game server's port; `PORT=3002 pnpm dev` moves both the server and this proxy.
const serverPort = process.env.PORT ?? '3001';
const vitePort = 5173;
if (Number(serverPort) === vitePort) {
  // Tools that launch "the app" often set PORT for the web page. Here PORT is
  // the game server's, and sharing Vite's port would shadow one with the other.
  throw new Error(`PORT=${serverPort} is the game server's port and cannot be Vite's ${vitePort}. Unset PORT or pick another.`);
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Stamps a production build with a version (see `resolveBuildVersion`). The client sends it in hello, and the server reads the same value
 * from `dist/version.json`, so a page left open across a deploy is told to
 * reload. The dev server has no version and the server skips the check.
 */
function buildVersionPlugin(): Plugin {
  let version = '';
  return {
    name: 'deadpan-build-version',
    apply: 'build',
    config: () => {
      // Resolved here, not at load, so only a production build can fail on a bad BUILD_VERSION.
      version = resolveBuildVersion(process.env.BUILD_VERSION, Date.now());
      return { define: { 'import.meta.env.VITE_BUILD_VERSION': JSON.stringify(version) } };
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify({ buildVersion: version })}\n` });
    },
  };
}

export default defineConfig({
  plugins: [react(), buildVersionPlugin()],
  server: {
    port: vitePort,
    // Listen on the local network too, so the playground can be opened from a phone.
    host: true,
    proxy: {
      // The live table's WebSocket, on the page's own origin as in production.
      '^/ws(\\?|$)': {
        target: `ws://127.0.0.1:${serverPort}`,
        ws: true,
        // Keep dev proxy loopback-only unless the user intentionally deploys.
        bypass: (req) => (LOOPBACK.has(req.socket.remoteAddress ?? '') ? undefined : false),
      },
      '^/api(/|$)': {
        target: `http://127.0.0.1:${serverPort}`,
        bypass: (req) => (LOOPBACK.has(req.socket.remoteAddress ?? '') ? undefined : false),
      },
    },
  },
});

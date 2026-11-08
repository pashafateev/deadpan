import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // Listen on the local network too, so the dev server can be opened from a phone.
    host: true,
    // The dev game server's default port; for another PORT, set VITE_SERVER_URL instead.
    proxy: { '/ws': { target: 'ws://127.0.0.1:3001', ws: true } },
  },
});

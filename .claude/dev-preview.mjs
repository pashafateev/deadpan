// Runs `pnpm dev` for the Claude desktop preview without the PORT it sets.
// The launcher sets PORT to the preview's port (5173), but in this repo PORT is
// the game server's port. Unsetting it in Node works on macOS, Linux and Windows,
// unlike `env -u`.
import { spawn } from 'node:child_process';

const env = { ...process.env };
delete env.PORT;
const child = spawn('pnpm', ['dev'], { stdio: 'inherit', env, shell: process.platform === 'win32' });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

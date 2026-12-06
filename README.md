# deadpan

A private Texas Hold'em table for playing with friends, on phones and desktop.

Planning notes are in [docs/](docs/README.md), starting with
[decisions.md](docs/decisions.md). `CLAUDE.md` has the conventions for working here.

## Running it

Needs Node 26 and pnpm (the repo pins pnpm 10.32.1).

```bash
pnpm install
pnpm dev
```

This starts the game server and opens the playground at http://localhost:5173:
a table filled with fake data, with controls to switch between game states and
player counts. The dev
server also listens on your local network, so you can open the "Network" address
it prints on your phone.

## Local two-player game

This is **unauthenticated local development**, not a version to expose publicly.
The rules engine runs on the server; browsers receive only their private table
views. The fake-data playground remains available without the server.

After `pnpm install`, one command starts the game server and the Vite client:

```bash
pnpm dev
```

1. Open http://localhost:5173/live in two browser tabs on the **same computer**.
   Vite proxies the table's WebSocket (`/ws`) to the game server at
   `127.0.0.1:3001`.
2. Choose Alex in one tab and Sam in the other, then connect both. Each fixed
   player can have only one active controlling tab.
3. Deal the first hand. Use the real betting controls in whichever tab has the
   turn; the other tab receives the resulting private snapshot automatically.
4. After a fold or showdown, deal another hand manually. Stacks carry forward
   and the button moves. If someone busts, restart `pnpm dev` to reset the
   development fixture, then deliberately reconnect both tabs.

Both players must be connected and have chips before a deal. If a tab disconnects,
its controls are disabled; reconnect manually to recover its current in-memory
view. The other tab sees the disconnected seat without changing chips or turns.
There are no turn deadlines, automatic reconnects, pre-actions, database,
or new step-by-step animations. Restarting the server loses the game.

The game server binds only `127.0.0.1`, and the Vite proxy refuses `/ws` for
anything but this computer, so phones cannot join this live fixture over the
network. Test phone layout by resizing a browser to 375x812. The
network-accessible fake-data playground is unaffected.

Browser WebSocket connections must originate from loopback HTTP/HTTPS pages
(`localhost`, `127.0.0.1`, or `::1`). Use Vite's **Local** address, not its
**Network** address. Native local tools can connect without an Origin header;
this is not authentication.

### The built server

`pnpm build` builds the client and the server. `pnpm start` then serves the
built client, `GET /healthz` and the WebSocket on one port: open
http://localhost:3001/live in two tabs and play as above.

### Server settings

The server reads these environment variables. None is required yet, but one
that is set must be valid, or the server exits at startup with a list of the
problems.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3001` | Port for the client, `/healthz` and `/ws`. `pnpm dev` proxies to it. |
| `DATA_DIR` | `.data/` at the repo root (gitignored) | Where local data goes. Created at startup; nothing is stored yet (#4). |
| `TABLE_PASSWORD` | unset | The shared password. Unused until the password gate (#5), which makes it required. |
| `SESSION_SECRET` | unset | At least 32 characters. Unused until #5, which makes it required. |
| `ALLOWED_ORIGINS` | loopback pages | Comma-separated browser origins allowed to open `/ws`, such as `https://deadpan.example`. Replaces the loopback default. |

Never commit real values. To move the local server, `PORT=3002 pnpm dev` moves
both the server and Vite's proxy; `PORT=3002 pnpm dev:server` runs the server
alone. `VITE_SERVER_URL` (for example `ws://127.0.0.1:3002/ws`) still overrides
the client's default of `/ws` on the page's own origin.

Production password/session access, persistent recovery, hosting, and automatic
sleep/wake are later work in issues #5, #9, #11, and #13.

Other commands:

- `pnpm test` runs the tests.
- `pnpm typecheck` checks types in every package.
- `pnpm build` builds the client and the server.
- `pnpm start` runs the built server.
- `pnpm dev:client` runs only Vite (the playground needs no server);
  `pnpm dev:server` runs only the game server.
- `pnpm --filter @deadpan/server build` typechecks and bundles just the server.

## Layout

- `shared/` holds types used by both sides. `table.ts` defines the table snapshot
  the server will send each player; components render only from it.
- `client/` is the React app.
  - `src/table/` has the table components and the layout and betting helpers.
  - `src/playground/` has the playground page and the fake tables it shows.
  - `src/styles/tokens.css` holds the colors and sizes to change when restyling.
- `server/` is one Node process (`node:http` + `ws`): the built client,
  `GET /healthz` and the table WebSocket at `/ws` on one loopback port, plus
  env config, the engine adapter and the in-memory table room. It uses
  `@pokertools/engine@2.1.0`, not the upstream API application.

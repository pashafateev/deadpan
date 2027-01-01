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
   and the button moves. The table is saved after every change, so restarting
   `pnpm dev` resumes it where it stopped.
5. A night starts when the first player sits down and ends after three hours
   with no hand; then every page is told the night is over and shows Rejoin,
   and the next player to sit down starts a new night with fresh stacks. A
   player who loses all their chips is out until then and watches. To see a
   night end without waiting, run `NIGHT_IDLE_SECONDS=120 pnpm dev`
   (development only). To start again from an empty table at once, stop the
   server, delete `.data/deadpan.db`, and start it again.

A deal needs at least two players with chips who are connected and not sitting
out. A player can tap "Sit out" and later "I'm back"; a player who is not
connected when a hand is dealt sits out until they tap "I'm back". If a tab loses its
connection, its controls are disabled while it reconnects by itself (0.5s
doubling to 10s between tries) and resumes its seat with the server's latest
view. The other tab sees the disconnected seat without changing chips or turns.
There are no pre-actions
or new step-by-step animations. Restarting the server, or a crash, resumes the
live game at the last action with the same cards, stacks and button; whoever is
to act gets a fresh turn clock.

In development the game server binds only `127.0.0.1`, and the Vite proxy
refuses `/ws` for anything but this computer, so phones cannot join this live
fixture over the network. Test phone layout by resizing a browser to 375x812. The
network-accessible fake-data playground is unaffected.

In development, browser WebSocket connections must originate from loopback
HTTP/HTTPS pages (`localhost`, `127.0.0.1`, or `::1`), unless `ALLOWED_ORIGINS`
is set. Use Vite's **Local** address, not its **Network** address. Native local
tools can connect without an Origin header; this is not authentication.

### The built server

`pnpm build` builds the client and the server (`server/dist/index.js`). `pnpm start`
then serves the built client, `GET /healthz` and the WebSocket on one port: open
http://localhost:3001/live in two tabs and play as above. The built client is
served in every mode, not only production.

### Server settings

The server reads these environment variables. In development none is required,
but one that is set must be valid, or the server exits at startup with a list of
the problems. In production mode all five are required (see below).

| Variable | Development default | In production |
|---|---|---|
| `PORT` | `3001` | Required. Digits only. The port for the client, `/healthz` and `/ws`; `pnpm dev` proxies to it. |
| `DATA_DIR` | `.data/` at the repo root (gitignored) | Required. Holds `deadpan.db` (SQLite, WAL mode). Created and migrated at startup. |
| `TABLE_PASSWORD` | unset | Required, not blank. Shared table password checked by `POST /api/session`. In development, must be paired with `SESSION_SECRET` if set. |
| `SESSION_SECRET` | unset | Required, at least 32 characters. HMAC key for stateless session tokens; rotating it logs everyone out. |
| `ALLOWED_ORIGINS` | loopback pages | Required. Comma-separated browser origins allowed to open `/ws`, such as `https://deadpan.example`. In development, if set, it replaces the loopback default. |

Never commit real values. To move the local server, `PORT=3002 pnpm dev` moves
both the server and Vite's proxy; `PORT=3002 pnpm dev:server` runs the server
alone. `VITE_SERVER_URL` (for example `ws://127.0.0.1:3002/ws`) still overrides
the client's default of `/ws` on the page's own origin.

`pnpm build` stamps the client with a build version: `BUILD_VERSION` if set,
otherwise the build time (1 to 64 characters of `A-Z a-z 0-9 . _ + -`, such as
a git SHA). The server reads it from `client/dist/version.json`
and tells a page left open from an older build to reload. `ALLOWED_ORIGINS` may
also list a Capacitor app origin such as `capacitor://localhost`.

### Production mode

Set `NODE_ENV=production` and run `node server/dist/index.js` (or `pnpm start`)
after `pnpm build`. Production mode differs from development in four ways:

- The server listens on `0.0.0.0`, so a container or Fly's proxy can reach it.
  Development listens on `127.0.0.1` only.
- All five variables above are required. A missing or invalid one stops startup
  with every problem listed in one error; secret values are never printed.
- `ALLOWED_ORIGINS` is enforced by exact match, and a WebSocket connection with
  no `Origin` header is refused.
- The password gate is active (`POST /api/session` + first-message WebSocket
  token auth), with a per-IP rate limit on password attempts.

Hosting and automatic sleep/wake are later work in issue #13.

Other commands:

- `pnpm test` runs the tests.
- `pnpm typecheck` checks types in every package.
- `pnpm build` builds the client and the server.
- `pnpm start` runs the built server.
- `pnpm dev:client` runs only Vite (the playground needs no server);
  `pnpm dev:server` runs only the game server.
- `pnpm --filter @deadpan/server build` typechecks and bundles just the server.

### Docker image

```bash
docker build -t deadpan .
scripts/docker-smoke.sh deadpan
```

The image runs the server in production mode on port 8080 with its data in
`/data`, so a run needs the three remaining variables and a volume:

```bash
docker run --rm -p 8080:8080 -v deadpan-data:/data -e TABLE_PASSWORD=... -e SESSION_SECRET=... -e ALLOWED_ORIGINS=http://localhost:8080 deadpan
```

## Layout

- `shared/` holds types used by both sides. `table.ts` defines the table snapshot
  the server will send each player; components render only from it.
- `client/` is the React app.
  - `src/table/` has the table components and the layout and betting helpers.
  - `src/playground/` has the playground page and the fake tables it shows.
  - `src/styles/tokens.css` holds the colors and sizes to change when restyling.
- `server/` is one Node process (`node:http` + `ws` + `node:sqlite`): the built
  client, `GET /healthz`, SQLite storage (`$DATA_DIR/deadpan.db`) and the table
  WebSocket at `/ws` on one port, plus env config, the engine adapter and the
  table room, which is saved to SQLite after every change. It uses `@pokertools/engine@2.1.2`, not the upstream
  API application.

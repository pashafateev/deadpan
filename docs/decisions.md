# Decisions

Last updated 2026-12-06.

## What deadpan is

A private poker site for one group of friends. Standard no-limit Texas Hold'em,
play chips only, one table of 2–9 players. Friends open a shared link and enter
a shared password.

## Decided

- **Platform:** a website that works on a phone held upright and on desktop,
  installable to the home screen. Keep it ready to wrap with Capacitor later
  (configurable server address, standard web APIs only). No app stores for now.
- **Rendering:** regular DOM elements animated with Motion, plus a thin effects
  layer for things like confetti. No canvas game engine, no 3D.
- **Stack:** TypeScript everywhere, React + Vite, CSS Modules with CSS variables
  for theming, Vitest. A pnpm workspace with `shared/` and `client/` now and
  `server/` later.
- **Access:** one shared password for the table, remembered by the browser.
  No individual accounts.
- **Chips:** stacks reset each game night. Comparing nights is post-MVP, but the
  server should save each night's results to a file from day one so there is
  history to compare later.
- **Rules:** use `@pokertools/engine@2.1.0`, wrapped on the server, rather than
  writing poker rules ourselves. The user approved switching after `poker-ts`
  failed short-all-in and side-pot tests. Keep those scenarios, heads-up blinds,
  split pots, uncalled returns, and recovery as regression tests.
- **Engine, not upstream application:** use the published engine package only.
  Keep our one Node server and WebSocket message format; do not adopt the
  upstream API's authentication, database, workers, or financial architecture.
- **First live milestone:** two fixed development players on one computer,
  manual dealing, private snapshots, and no turn deadlines. Login, persistence,
  deployment, automatic reconnect, and new event-driven animations come later.
- **Gameplay extras:** turn timers, a time bank, and pre-action buttons
  (check/fold, check, call X, call any).
- **Mockups:** made in Claude Design; components here get restyled to match.
- **PR review:** a GitHub Actions workflow runs Claude's code-review plugin on
  each new pull request, using the owner's Claude subscription token. Built-in
  Code Review and Approvals need a Team or Enterprise plan, so they are not
  available here. Reviews are comments only, not a merge gate.
- **Server shell (#3):** one Node process on `node:http` + `ws` serves the
  built client, `GET /healthz` and the table WebSocket at `/ws` on one port.
  Paths without a file extension fall back to `index.html` (client routes such
  as `/live`); `/healthz` and `/ws` never do. The client's default server
  address is `/ws` on the page's own origin, so `pnpm dev` proxies it through
  Vite; `VITE_SERVER_URL` still overrides it.
- **Server config:** `PORT`, `DATA_DIR`, `TABLE_PASSWORD`, `SESSION_SECRET`
  and `ALLOWED_ORIGINS` come from the environment, parsed by one pure function.
  None is required until something uses it: the password gate (#5) makes
  `TABLE_PASSWORD` and `SESSION_SECRET` required. A variable that is set but
  blank or malformed stops startup with every problem listed, without echoing
  secrets. `SESSION_SECRET` must be at least 32 characters. `ALLOWED_ORIGINS`
  is a list of exact origins and replaces the loopback default.
- **Local data:** `DATA_DIR` defaults to `.data/` at the repo root, which is
  gitignored.
- **Bind address:** the server still binds only `127.0.0.1`, and Vite proxies
  `/ws` only for loopback callers. Listening on other addresses (phones, Fly)
  waits for the password gate (#5) and hosting (#13).

## Architecture direction

- The server is the only authority. Clients send requests and display what the
  server tells them.
- After every change the server sends each player a list of events (what
  happened, for animation) and a snapshot of the table as that player is allowed
  to see it. Components render from that snapshot type
  (`shared/src/table.ts`); for now the playground fills it with fake data.
- An event player on the client plays events back one at a time so animations
  have room to land.

## Deferred

- Timer lengths, timeout behavior, and pauses between streets.
- Showdown rules (proposed: everyone still in shows their cards) and whether the
  next hand starts automatically (proposed: yes).
- Reconnection details and hosting.
- Comparing results across nights.

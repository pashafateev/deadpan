# Handoff

Implementation state after the Docker image (#12), connection resilience (#11)
and table settings (#7), which follow stable player IDs behind lobby names
(#6), the password gate and session tokens (#5), SQLite storage (#4), the
server skeleton (#3), and `local-playable-hand` from
[PR #24](https://github.com/pashafateev/deadpan/pull/24). This is still a
local-development milestone rather than the production launch. Update this file
in the same PR as the change.

## Summary

- **Built:** the existing table/playground plus a live screen with a name/avatar
  lobby backed by SQLite `players` rows (NFKC-normalized names, case-insensitive
  `name_key`, stable UUIDs, remembered `playerId` + `avatar` in `localStorage`,
  single-message `hello` WebSocket handshake combining optional auth token and
  join/resume), server-only rules adapter, in-memory room (2–9 dynamic seats),
  SQLite storage at `$DATA_DIR/deadpan.db` (`node:sqlite`, WAL mode,
  transactional migrations), password gate (`POST /api/session` with
  constant-time SHA-256 comparison, per-IP rate limiting, stateless HMAC-SHA256
  session tokens in `localStorage` sent in the first `/ws` `hello` message), and
  one server process that serves the built client, `GET /healthz` (with a
  database check), `POST /api/session`, and the WebSocket at `/ws` on one port,
  with env config and a production mode (`NODE_ENV=production`). `pnpm dev` runs
  server and client together. `/` remains fake data; `/live` runs real hands in
  multiple tabs on one computer.
- **Table settings (#7):** blinds, starting stack and seat count come from one
  `TableSettings` object (`shared/src/settings.ts`). The defaults are in
  `server/src/tableSettings.ts`, and the room receives its settings through
  the `settings` option of `new TableRoom({ settings })`, the seam #10 will
  feed from the open night. Nothing writes `nights.settings_json` yet.
- **Rules:** the user approved `@pokertools/engine@2.1.0`, engine only, after
  `poker-ts@1.5.0` failed short-all-in and side-pot tests. No rules fork and no
  upstream API/authentication/database/worker application was adopted.
- **Connection resilience (#11):** the server pings every WebSocket every 25
  seconds and drops one that misses two pings. The client reconnects by itself
  (0.5s doubling to a 10s cap, and at once when the page becomes visible or the
  network returns), resuming the remembered player in one `hello` and jumping to
  the server's latest snapshot. A build-version mismatch asks for a reload; an
  `unauthorized` / `4401` close shows the password prompt; a night-over close
  (`4410`, to be sent by #10) shows Rejoin. See
  [Connection resilience](#connection-resilience-11) below.
- **Not built:** seat modes (#8), live table save/restore (#9),
  end of night (#10), timers/pre-actions, event playback, hosting (#13), and
  sleep/wake. The Docker image (#12) is built but not deployed anywhere.
- **Checks in this worktree:** `pnpm test` passes 524 tests in 28 files
  (239 client, 285 server);
  `pnpm typecheck`, `pnpm build` (client and server), and
  `pnpm --filter @deadpan/server build` pass.
- **CI:** `.github/workflows/checks.yml` (the "Checks" workflow) runs
  `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` and
  `pnpm build` on Node 26 for every pull request and every push to `main`.
  A new push to a pull request cancels its older run. The Fly deploy workflow
  and the optional Playwright smoke test from #14 are not built; the deploy
  waits for #13 and a `FLY_API_TOKEN` repo secret.

PR #24 review follow-up adds strict over-stack rejection, correlated request
replies, same-version peer presence with visible offline status, isolated
post-commit publication failures, local browser-origin checks, bounded engine
history, settled status/own-folded-card fixes, and deep client decoding.
Production access/reconnect/storage work remains deferred.

## Local playable-hand milestone

Players sit down by name in seats 0–8 with 1,000 chips and 5/10 blinds, the
default table settings. Dealing
is manual and needs at least two players with chips, all of them connected, so
a seated player who leaves blocks the deal until they return or the server
restarts (#8 makes them `away` instead). Seats are never released before a
restart. Stacks carry forward and the button rotates. All-ins run out
automatically; a busted player is skipped, and the table stops when only one
player has chips.
Restart the server to reset, then reconnect manually. See
[the archived tasks](../openspec/changes/archive/2026-10-24-local-playable-hand/tasks.md)
for the completed milestone, [the gameplay spec](../openspec/specs/table-gameplay/spec.md)
for current requirements, and [the recovery boundary](architecture.md#selected-engine-and-recovery-boundary)
for the selected engine's supported APIs and remaining persistence work.

The scope remains in-memory for table state. When `TABLE_PASSWORD` and
`SESSION_SECRET` are set (required in `NODE_ENV=production`), the password gate
protects `/ws` via `POST /api/session` and first-message token auth; local dev
without those variables remains unauthenticated. Do not adopt the upstream API's
database/authentication/worker architecture.

## Connection resilience (#11)

- **Close codes** live in `CLOSE_CODES` in `shared/src/messages.ts`:
  `unauthorized` 4401, `nightOver` 4410, `versionMismatch` 4426. The client
  stops reconnecting on these three and retries after any other close.
  **#10 only has to close sockets with `CLOSE_CODES.nightOver`**; the client
  already stops and shows a Rejoin button, with tests.
- **Client:** `client/src/live/reconnect.ts` holds the pure parts: the backoff
  schedule, the classification of a lost connection, and the reconnect state
  machine (`reconnectStep`). `connection.ts` owns the socket and the timer and
  carries out what the state machine returns. A connection the user starts by
  hand is reported, not retried, when it fails; only an established connection
  reconnects by itself.
- **Stale sockets:** a page hidden for 30 seconds or more, or one that gets the
  browser's `online` event, replaces its socket when it returns instead of
  trusting it, because a frozen phone's socket can be dead without a close
  event.
- **Silent drops while the page is visible:** browsers hide WebSocket pings
  from JavaScript, so with each ping the server also sends
  `{ kind: 'heartbeat' }`. The client replaces a socket it has heard nothing
  from for 60 seconds, or that leaves a deal/act request unanswered for 10.
- **Attempts that hang:** a connect or hello that takes over 8 seconds is
  abandoned and retried, and returning to the page restarts an attempt that has
  been going for 2 seconds or more.
- **Giving up:** after 5 minutes of failed attempts (2 while the page is
  hidden) the client stops and shows Rejoin, so a forgotten tab does not keep a
  sleeping host awake. Returning to the page tries once more by itself. These
  numbers are placeholders in `reconnect.ts`.
- **`player-in-use` while reconnecting** is retried for up to 90 seconds, which
  covers the 75 seconds the server can take to notice the dead socket. After
  that the seat is held by another live tab and the client stops with the error.
- **Build version:** the Vite build stamps `BUILD_VERSION` (default: the build
  time) into the client and into `client/dist/version.json`; the server reads
  that file at each `hello` (`server/src/buildVersion.ts`), so it follows a
  client rebuilt under a running server. A `hello` with a different version
  gets `version-mismatch` and a 4426 close, before the password check. The dev
  server sends no version and an unbuilt server has none, so both skip the
  check. One rule, `isValidBuildVersion` in `shared/src/messages.ts` (1 to 64
  of `A-Z a-z 0-9 . _ + -`), is used by the build, the `hello` parser and the
  reader; a `BUILD_VERSION` that breaks it fails `pnpm build`.
- **Heartbeat tests** pass their own `heartbeatTimer` to `startServer` and fire
  ticks by hand, so they do not depend on real time.
- **`lastSeq`** is sent on every resume. The server answers every `hello` with
  the full latest snapshot, which is how missed animations are skipped; the
  event player will use `lastSeq` when it exists.
- **Not done here:** the page does not connect by itself when it loads (the
  player presses Reconnect after a refresh), how long a disconnected player
  keeps their seat is still undecided, and a disconnected funded player still
  blocks the deal until #8.

## Picking up

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
pnpm dev
```

`pnpm dev` starts the game server and Vite together; open
http://localhost:5173/live in two tabs, selecting Alex in one and Sam in the
other. `pnpm start` runs the built server, which serves the same thing at
http://localhost:3001. See the
[README walkthrough](../README.md#local-two-player-game) for commands, env
variables, and connection limitations.

`pnpm dev` also serves the playground at http://localhost:5173. Its menu switches
between my turn, waiting, all-in run-out, showdown and not seated, for 2 to 9
players. Read `CLAUDE.md` for conventions and `docs/decisions.md` for what's
settled.

## What's in the code

Tool versions: Node 26.10, pnpm 10.32.1, TypeScript 7.0.2, React 19.3.1,
Vite 8.3.5, Vitest 5.0.5, Motion 14.5.0.

- **`shared/src/`**
  - `table.ts`: `TableSnapshot`, the per-player view with explicit hand status
    and acting seat/optional clock.
  - `actions.ts`: `PlayerAction`, a player's request on their turn.
  - `cards.ts`: card types.
  - `messages.ts`: the request/snapshot/error format and `CLOSE_CODES`.
  - `settings.ts`: `TableSettings` (blinds, starting stack, seats, turn time,
    time bank) and the pure `validateTableSettings`, which lists every problem
    with a settings object and is meant for the setup screen (#17) to reuse.
    `shared/` has no test runner, so its tests are in
    `server/src/tableSettings.test.ts`.
- **`server/src/`**
  - `engine/adapter.ts`: the only production module importing the rules library.
    Builds private allowlisted views; legal calls/raises and payouts remain
    library decisions.
  - `tableSettings.ts`: `DEFAULT_TABLE_SETTINGS`, the only place the launch
    rules (5/10, 1,000 chips, 9 seats) are written. Turn time and time bank
    there are placeholders that nothing reads yet.
  - `room.ts`: takes `settings` in its constructor (the defaults when
    omitted), keeps a frozen copy, refuses settings that fail validation, and passes them to the
    adapter, which no longer has defaults of its own. Fixed player metadata, controller bindings, manual hands, and
    synchronous version checking/application/publication.
  - `protocol.ts`: runtime validation of untrusted JSON.
  - `auth.ts`: constant-time password comparison (`crypto.timingSafeEqual` on
    SHA-256 digests), stateless HMAC-SHA256 session tokens (`{ issuedAt, playerId? }`),
    and an in-memory per-IP rate limiter (10/min).
  - `db.ts`: `openDb` using Node 26's built-in `node:sqlite`, WAL mode, foreign
    keys, transactional numbered migrations (`PRAGMA user_version`), and the
    initial five-table schema (`players`, `nights`, `night_results`, `buy_ins`,
    `table_state`).
  - `server.ts`: `startServer`, one `node:http` server (`127.0.0.1` in
    development, `0.0.0.0` in production) with the WebSocket at `/ws`,
    `GET /healthz` (runs `SELECT 1` against the database when provided and
    returns 503 on failure), and the built client via `static.ts` (index.html
    fallback for extensionless paths, nothing outside `client/dist`).
  - `origin.ts`: the WebSocket/CORS origin checks. `ALLOWED_ORIGINS` accepts
    `capacitor://host` origins as well as http(s) ones.
  - `buildVersion.ts`: reads the built client's version for the reload check.
  - `config.ts`: pure parsing of `PORT`, `DATA_DIR`, `TABLE_PASSWORD`,
    `SESSION_SECRET` and `ALLOWED_ORIGINS`. All five are required when
    `NODE_ENV=production`; none is required in development.
  - `main.ts`: reads config (exits on invalid values), creates `DATA_DIR`
    (default `.data/`, gitignored), opens `deadpan.db`, starts the server, and
    closes both on SIGINT/SIGTERM. #9 hooks table saving into that handler. It
    builds to `server/dist/index.js`.
  - Tests cover deterministic edge hands, 200 generated sample hands, JSON
    recovery feasibility, privacy, rejection behavior, and actual sockets.
- **`client/src/table/`**
  - **Components:** `Table` (picks the phone or desktop layout from its own
    size), `Seat`, `PlayingCard`, `TableCenter` (board and pot), `ActionBar`,
    `PreActionBar`, `TimerRing`, `ChipCount`, `Confetti`.
  - **Pure helpers with tests:** `layout.ts` places seats, `betting.ts` handles
    bet presets and slider snapping, and `format.ts` formats chips and card
    labels.
- **`client/src/playground/`:** the playground page, and `mocks.ts`, which
  builds the fake tables.
- **`client/src/live/`:** connection controller, the pure reconnect state
  machine (`reconnect.ts`), runtime response validation, transport toolbar, and
  snapshot-driven table integration. There is no optimistic game mutation.
- **`Dockerfile`, `.dockerignore`, `scripts/`:** the production image (#12).
  `docker build -t deadpan .` then `scripts/docker-smoke.sh deadpan` builds it
  and checks it: `/healthz` 200, the client and `/live` served, no local
  `.env` file built into the client (CI plants some before building), a password
  session issued, `version.json` matching the bundle, a WebSocket `hello` with
  that build version answered by a snapshot and one with another version
  refused, `deadpan.db` created in the mounted data directory, the
  server not running as root, and a clean exit on SIGTERM. The image supplies
  `NODE_ENV=production`, `PORT=8080` and `DATA_DIR=/data`; pass
  `TABLE_PASSWORD`, `SESSION_SECRET` and `ALLOWED_ORIGINS` and mount a volume
  at `/data`. `--build-arg BUILD_VERSION=<git sha>` stamps the client build
  (#11); without it the build time is used. `scripts/docker-entrypoint.sh` hands `/data` to the `node` user
  and drops root. About 392 MB unpacked (88 MB compressed), of which roughly
  10 MB is deadpan and the rest is `node:26-slim`.
  `.github/workflows/docker.yml` runs the build and smoke test on pull requests
  and on `main`.
- **`client/src/main.tsx`** selects `/live` or the playground by pathname.
- **`client/vite.config.ts`** proxies `/ws` to the game server (`PORT`,
  default 3001) for loopback callers only.
- **Styling** is a placeholder. Colors and sizes live in
  `client/src/styles/tokens.css`, ready for the mockups.

What has been checked, and what hasn't:

- **Logic:** covered by unit and real-WebSocket integration tests, plus one test
  that boots the production entry point (`server/src/main.test.ts`). Component
  tests render static markup; a `*.dom.test.tsx` file opts into jsdom and
  Testing Library with `// @vitest-environment jsdom` when it must type or click.
- **Browser workflow:** automated in local headless Chrome 155 at 375×812 and
  1280×800, with screenshot inspection. Covered separate identities/private
  cards, duplicate-controller rejection, fold/showdown/all-in payout, next
  hands, double taps, stale/out-of-turn errors, server loss, manual reconnect
  after restart/version reset, and the built server's startup.
- **Review regressions:** browser checks additionally cover refused-first-connect
  labeling, requester-only acknowledgements, over-stack rejection without
  mutation, visible peer offline/rejoin state, own folded cards, settled all-in
  labels, and rejection of a foreign browser page's WebSocket connection.
- **Reconnect workflow (#11):** played in the built-in browser with two tabs at
  375×812 and 1280×800: a single tab's socket dropped mid-hand and resumed the
  same seat and private cards; the game server was killed and restarted mid-hand
  and both tabs came back by themselves to a coherent (reset) table; a rotated
  `SESSION_SECRET` produced the password prompt with no retry loop; a rebuild
  with a different `BUILD_VERSION`, without restarting the server, produced the
  reload prompt and Reload connected on the new build; a frozen server process
  (sockets open, nothing answering) was noticed after 60 seconds and both tabs
  resumed the same hand when it thawed. A background
  tab's exit animations pause until it is shown again, so its old cards can
  linger in the DOM until then.
- **Docker image:** the smoke script passes locally, and one hand to showdown
  plus one fold were played against the running container in two browser tabs
  (password gate, sit down, deal, raise, call, checks), one at 375×812 and one
  at 1280×800.
- **Playground:** checked without a game server across all scenarios and 2, 6,
  and 9 players at both viewport sizes.
- **Not checked yet:** a 320px-wide phone (iPhone SE), landscape phones, Safari
  and real devices.

Gaps against `docs/design-brief.md`:

- No time-bank button. Timed playground clocks carry `timeBankMs`, but live
  turns have no deadlines.
- No emoji reactions.
- No join screen.
- No sound.
- No deal-from-the-deck, chips-to-pot or pot-to-winner animations. These need
  the event player.
- Existing confetti particles can extend page scroll bounds during/following
  a showdown burst. This predates the review fixes; static phone/desktop layout
  checks pass. Leave clipping/removal of those particles as visual follow-up.

## Backlog

The issues were written by collaborator `liveandletbri` on 2026-10-22. Each one
states its priority in its first line.

| Priority | Issues |
|---|---|
| Needed for launch | #3 server skeleton, #4 SQLite storage, #5 password gate and session tokens, #6 stable player IDs, #7 table settings, #8 seat modes (away, auto-fold), #9 save and restore the live table, #10 end of night, #11 connection resilience, #12 Dockerfile, #13 Fly.io hosting, #14 CI and deploys |
| Nice to have | #15 Litestream backups, #20 per-player settings and progression |
| Post-launch | #16 roster with PINs, #17 night setup screen, #18 rebuys, #19 admin controls, #21 install to home screen |

Dependencies stated in the issues:

- #9 depends on #4 and on the rules-library pick.
- #19 depends on #16 and #18.
- #20 depends on #16.

#3, #4, #5, #6, #7, #11, and #12 are done. A workable order: #8 to #10, then #13 and #14.

**The core local game shipped in PR #24; its `local-playable-hand` OpenSpec
change is archived.** It implements the adapter, local room, and live client.
Turn timers/pre-actions, the event player, lobby, and production orchestration
still need later work. Several launch issues assume those features; see
`docs/architecture.md` and the change's issue-alignment table before proceeding.

## Where the issues go beyond the docs

The issues make choices the docs don't record yet. Before treating these as
settled, ask the user whether to update `docs/decisions.md` to match.

- **Game night:** #10 defines a night as ending after 3 hours with no hand
  dealt. At launch, a player who busts is out for the night: no rebuys until
  #18.
- **Hosting:** #13 picks Fly.io: exactly one machine in `sjc` that stops
  between nights, plus a volume with daily snapshots. The docs still list
  hosting as open.
- **Players:** #6 gives players stable IDs behind their lobby names from day
  one. #16 adds per-player PINs after launch. `decisions.md` says "no
  individual accounts", which still holds at launch.
- **Snapshot type:** #8 adds `seatMode` and `seatModeReason` to `PlayerView`,
  so `shared/src/table.ts` and the playground mocks will change.
- **Sessions and connections:** #5 keeps the session token in `localStorage`
  and sends it in the first WebSocket message. The server address is
  `VITE_SERVER_URL` (#11).
- **Phone testing:** #21 notes that wake lock and installing to the home screen
  need HTTPS. The README's tip to test on a phone through the dev server's
  network address uses plain HTTP, so those features won't work that way.

## Waiting on the user

- **Mockups:** from Claude Design, using the brief in `docs/design-brief.md`.
- **Deferred decisions:** the open questions at the end of
  `docs/architecture.md`, such as showdown rules, timer lengths and how long a
  disconnected player keeps their seat.

## Working notes

- **Pull requests:** each change goes on a branch with a PR, and the user
  merges. The merged branches `table-components`, `planning-docs` and
  `codex/setup-openspec` are still on GitHub.
- **OpenSpec:** `openspec/` (spec-driven schema) and the Codex skills in
  `.agents/skills/openspec-*` drive a propose, apply, archive workflow.
  `openspec/config.yaml` has no project context yet.
- **Agent instructions:** Codex reads `AGENTS.md`, which doesn't exist; the
  conventions live in `CLAUDE.md`.
- **Claude desktop app:** `.claude/launch.json` defines a `client` preview
  (`pnpm dev` with `PORT` unset, port 5173) and a `built` preview
  (`pnpm start`, port 3001, after `pnpm build`). The preview launcher sets
  `PORT` to the preview's port, which would otherwise move the game server
  onto Vite's port; `client/vite.config.ts` refuses that combination.
- **GitHub accounts:** the repo belongs to `pashafateev`. The planning session
  for this project ran in a different folder (`rlig`), so notes saved there
  don't load here. Everything durable is in this repo.

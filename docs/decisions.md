# Decisions

Last updated 2026-12-27.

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
- **Chips:** stacks reset each game night. Comparing nights is post-MVP, and
  each night's settings, buy-ins, and results go into the SQLite database from
  day one so there is history to compare later.
- **Rules:** use `@pokertools/engine`, wrapped on the server, rather than
  writing poker rules ourselves. The user approved switching after `poker-ts`
  failed short-all-in and side-pot tests. Keep those scenarios, heads-up blinds,
  split pots, uncalled returns, and recovery as regression tests. The version
  is pinned exactly, 2.1.2 since #47 (2.1.0 before).
  - **Upgrading the library (#47):** compare the two published builds file by
    file first, re-pin `server/src/engine/engine.contract.test.ts` with a
    test for each difference, and run the fuzz tests large on both versions
    (`FUZZ_SCALE=20 pnpm test`). A saved table needs a new
    `TABLE_STATE_VERSION` only if the library's snapshot changes shape or an
    old one restores wrongly. 2.1.0 to 2.1.2 did neither, so the version stays
    1 and a 2.1.0 table is restored and played on; tables saved by 2.1.0 are
    kept as a fixture to prove it.
  - **A hand nobody can act in runs out by itself (2.1.2).** When the only
    player with chips has matched every all-in opponent, the library deals
    the rest of the board without asking them, at the deal itself if the
    blinds already settle it (heads-up only). This is the library's rule and
    we accept it: the room has no turn to time, and a seat on `auto-fold` or
    away is not folded out of a pot it cannot lose more in.
- **Engine, not upstream application:** use the published engine package only.
  Keep our one Node server and WebSocket message format; do not adopt the
  upstream API's authentication, database, workers, or financial architecture.
- **First live milestone:** two fixed development players on one computer,
  manual dealing, private snapshots, and no turn deadlines. Login, persistence,
  deployment, automatic reconnect, and new event-driven animations come later.
- **Gameplay extras:** turn timers, a time bank, and pre-action buttons
  (check/fold, check, call X, call any).
- **Mockups:** made in Claude Design; components here get restyled to match.
- **PR review:** the user reviews PRs with the Codex app, not a GitHub Actions
  workflow. The Claude code-review workflow was removed: it only ran on a PR's
  first open, so later pushes went unreviewed. Built-in Claude Code Review and
  Approvals need a Team or Enterprise plan. No merge gate.
- **Server shell (#3):** one Node process on `node:http` + `ws` serves the
  built client, `GET /healthz` and the table WebSocket at `/ws` on one port.
  Paths without a file extension fall back to `index.html` (client routes such
  as `/live`); `/healthz` and `/ws` never do. The client's default server
  address is `/ws` on the page's own origin, so `pnpm dev` proxies it through
  Vite; `VITE_SERVER_URL` still overrides it.
- **Server config:** `PORT`, `DATA_DIR`, `TABLE_PASSWORD`, `SESSION_SECRET`
  and `ALLOWED_ORIGINS` come from the environment, parsed by one pure function.
  A variable that is set but blank or malformed stops startup with every
  problem listed, without echoing secrets. `PORT` is digits only and
  `SESSION_SECRET` must be at least 32 characters. In development none is
  required. `ALLOWED_ORIGINS` is a list of exact origins; if set in
  development it replaces the loopback check.
- **Production mode:** `NODE_ENV=production` switches the server into
  production mode. One switch covers everything that has to differ for hosting
  (#12, #13), so nothing else needs its own flag. The entries below describe
  what it changes; development is the default and needs no setup.
- **Required in production:** in production mode all five variables are
  required and reported together in one error, with the same validation as in
  development. A Fly deploy that is missing `DATA_DIR` would otherwise write the
  database inside the container and lose it on every restart, and the secrets
  get set up before the password gate (#5) needs them.
- **Listen address:** the server listens on `0.0.0.0` in production mode and on
  `127.0.0.1` otherwise. Docker (#12) and Fly's proxy (#13) cannot reach a
  loopback address inside the container; nowhere else should be exposed. Vite
  still proxies `/ws` only for loopback callers. The function is named
  `startServer` because it can now be public.
- **Missing Origin in production:** an allowlisted `Origin` must match exactly,
  and a WebSocket connection with no `Origin` is refused. This is not real
  protection, since any script can send any `Origin` header; it only keeps
  other websites' pages and careless non-browser clients out. Real access
  control is the password gate (#5). In development a missing Origin is still
  accepted, for local tools, and `ALLOWED_ORIGINS` is optional.
- **Built client always served:** the server serves `client/dist` in every
  mode, not only production, so `pnpm build && pnpm start` is a realistic local
  test of the deployed shape without setting five variables. If the client is
  not built, a 404 says to run `pnpm build`.
- **Server build output:** the server builds to `server/dist/index.js`, as the
  Dockerfile issue (#12) expects. `pnpm start` runs that file.
- **Local data:** `DATA_DIR` defaults to `.data/` at the repo root, which is
  gitignored.
- **Storage (#4):** one SQLite database at `$DATA_DIR/deadpan.db` holds
  `players`, `nights`, `night_results`, `buy_ins`, and the single-row live
  `table_state`, replacing the nightly results file. Uses Node 26's built-in
  `node:sqlite` (`DatabaseSync`) instead of `better-sqlite3` so neither local
  dev nor the Docker image (#12) needs native addon compilation. Opens with WAL
  mode, foreign keys, and a 5s busy timeout enabled, running numbered migrations
  in transactions tracked by `PRAGMA user_version`. `GET /healthz` checks the
  database with `SELECT 1` and returns 503 on failure.
- **Password gate and session tokens (#5):** `POST /api/session` verifies
  `TABLE_PASSWORD` using `crypto.timingSafeEqual` on SHA-256 digests, enforces
  an in-memory per-IP rate limit (10 attempts/minute), and returns a stateless
  HMAC-SHA256 token signed with `SESSION_SECRET` carrying `issuedAt` (and later
  `playerId`). Rotating `SESSION_SECRET` logs everyone out; changing
  `TABLE_PASSWORD` alone does not. The client stores the token in `localStorage`
  (Capacitor-ready when the server origin differs) and sends it in the first
  WebSocket `hello` message, never in the URL. In development, `TABLE_PASSWORD`
  and `SESSION_SECRET` are optional but must be set together.
- **Stable player IDs (#6):** players join via a name + avatar lobby; names are
  trimmed, whitespace-collapsed, and NFKC-normalized (1–20 printable chars),
  matched case-insensitively on `players.name_key` so returning names keep the
  same UUID `players.id` and stored display `players.name` while updating
  `avatar` and `last_seen_at`. A rejected join (player in use, table full,
  unknown id) writes nothing. Seats are keyed by `player_id`, preventing the
  same player from sitting twice at once. The browser remembers `playerId` and
  `avatar` in `localStorage`. Auth token and join/resume travel in one `hello`
  WebSocket handshake message (with optional `lastSeq` and `buildVersion` slots
  for #11) that replies directly with a `snapshot`. Resuming by bare `playerId`
  is no weaker than typing the name while there are no PINs; once a player has a
  PIN, resuming as them must require a token carrying that `playerId` (#16).
- **Dealing with dynamic seats (#6):** a deal needs at least two players with
  chips and every one of them connected, because the engine deals in every
  funded seat and nothing times out a missing player yet. Replaced by seat
  modes (#8), below.
- **Seat modes (#8):** whether a seated player takes part in hands is a seat
  mode, separate from their status within a hand: `playing`, `away` (no cards,
  no blinds) or `auto-fold` (dealt in, posts blinds, folds as soon as it is
  their turn, even when a check is free). Each mode other than `playing` has a
  reason: `self`, `timeout` or `admin`. A player can sit out and come back, and
  can clear only modes set by `self` or `timeout`. Sitting out during a hand
  takes effect at the next deal. Coming back deals the player in from the next
  hand with no missed blind to post; revisit if people dodge blinds. Seat mode
  requests carry no table revision and do not advance it, like presence,
  because they never change the hand in progress.
- **Missed turns (#8):** `room.missedTurn` is the single call the turn timer
  (#42) makes: the room checks if checking is free, otherwise folds, then sets
  a `playing` seat `away` by `timeout`. One missed turn is enough
  (provisional, see turn timers below).
- **If you're out you're out (#49, decided by the architect: "there should be
  no waiting"):** a seat that is `away` by `timeout` or `admin` and still in a
  hand is played for by the server the moment the action reaches it: a check
  when checking is free, otherwise a fold, never a call, bet or raise. It gets
  no turn clock and its time bank is not charged, on every later turn of that
  hand, until the player taps "I'm back"; from their next turn they then have
  a normal clock. A run of such seats (and `auto-fold` seats) is settled in
  one step: one table revision, one save, one snapshot to each player. So
  nobody is waited for more than once.
  - **`self` is the exception:** a player who taps "Sit out" during a hand
    still plays the hand they hold, on a normal clock, and tapping it on their
    own turn does nothing to that turn. That is the recorded meaning of the
    button ("You finish this hand, then sit out."), and the architect's rule
    was about a player who has stopped responding. If that player then lets a
    turn run out, the same expiry that checks or folds for them makes them
    away by `timeout`, and the server plays for them from then on.
  - **Confirmed by the architect:** "finish the hand but if a raise is called
    for that is a new action and we can't just automatically continue". The
    server never continues a hand for anyone by putting chips in: a seat it
    plays for is folded the moment a bet or raise faces it, and a player who
    sat out themselves gets a full clock to answer a raise like any other
    turn.
  - **`admin`:** an admin setting a seat `away` is saying the player is gone,
    so it is played for at once, including right then if it is that seat's
    turn.
  - The rule is one function, `actsAtOnce` in `shared/src/table.ts` (the
    server acts by it and the client words its notice by it); the `self` to
    `timeout` change is `modeAfterMissedTurn` in `server/src/seatModes.ts`.
- **Dealing with absent players (#8):** a player who is not connected when a
  hand is dealt becomes `away` with reason `timeout` and is not dealt in. A
  deal needs at least two players with chips who are not `away`; otherwise it
  is refused and nothing changes.
- **Coming back needs a tap (#8, provisional):** reconnecting does not clear
  `away`; the player taps "I'm back", whether they sat out themselves, were
  absent at a deal, or missed a turn (#42). It is one rule for every way of
  becoming away, and the architect may change it: with automatic reconnect
  (#11) a short network drop at the moment of a deal leaves a player sitting
  out until they notice. The rule is one function, `modeAfterReconnect` in
  `server/src/seatModes.ts`.
- **Away seats are kept out of the library's hand (#8, changed by #43):** the
  adapter deals to every seated player with chips who is not `away`, and the
  room folds on behalf of `auto-fold` seats. An `away` player is not handed to
  the rules library for that hand at all (see the next entry for why); the
  adapter holds their seat and chips and shows them sitting out.
- **The moving button is the one poker rule we own (#43):** `nextButtonSeat` in
  `server/src/engine/button.ts` chooses who holds the button, and nothing else.
  It is a simple moving button: before each deal the button advances to the
  next player dealt into that hand (seated, has chips, not `away`; an
  `auto-fold` seat counts), so it never rests on an empty chair or an away
  player. The small blind is the next dealt-in player and the big blind the one
  after, each posted every hand. A player who sits out can therefore miss
  blinds, and there is no missed-blind posting at launch (#8). The rules
  library still decides everything from there: who posts which blind, action
  order, legal actions, pots and payouts. Heads-up keeps the library's own
  rule: the button posts the small blind, and when a table drops to two
  players the library may pass the button to the last big blind so nobody
  posts the big blind twice running.
  This is the single approved exception to "don't write poker rules
  ourselves". The library (`@pokertools/engine` 2.1.0 to 2.1.2) has no
  moving-button or skip-empty-seats option; it moves its button one seat index
  per hand whatever is in the seat, and three-handed or more takes the small
  blind from the next seat index, posted or not. Two things follow, both in
  the adapter's `deal` and both pinned by tests in `engine.contract.test.ts`:
  1. The library's button marker is left where its own one-seat move lands on
     the seat index just before the small blind. When the seat after the
     button holder is empty, that is an empty chair; no dealt-in player sits
     between it and the holder, so blinds, action order and odd chips are the
     same, and the adapter reports the holder as the button.
  2. The library counts every seated player with chips when deciding whether a
     hand is heads-up, so an away third player would switch its heads-up rule
     off. That is why away players are kept out of the library for the hand.
- **Table settings (#7):** the rules a night is played under are one
  `TableSettings` object: small blind, big blind, starting stack, max seats,
  turn time, and time bank. The launch defaults are 5/10 blinds, 1,000 chips,
  and 9 seats, written once in `server/src/tableSettings.ts`. They are game
  rules changed by pull request, not environment variables. The table room is
  handed its settings when it is created (`new TableRoom({ settings })`) and
  never reads the defaults directly: it plays under the open night's copy in
  `nights.settings_json` (#10), and takes the settings it is handed only when
  the next night opens. One pure `validateTableSettings` in `shared/`
  checks them: whole numbers, big blind above small blind, a starting stack of
  at least 10 big blinds, and 2 to 9 seats. Rebuy settings arrive with #18.
- **Turn timers (#42):** the server gives every turn a deadline, and clients
  only draw it. When time is up the room checks if checking is free, otherwise
  folds, and the hand goes on. A disconnected player's clock keeps running. A
  timeout advances the table revision like any action.
- **Turn timer rules (#42), all provisional** until the architect confirms
  them; each is one constant or function:
  - Turn time 30 seconds and time bank 60 seconds (`turnTimeMs`, `timeBankMs`
    in `server/src/tableSettings.ts`).
  - The time bank starts by itself when the turn time runs out, with no tap,
    so the time bank is shown as a readout and not the brief's button
    (`timeBankOnTurn` in `server/src/turnClock.ts`).
  - The time bank is one pool per player that does not refill during the
    night. Time banks are saved with the table (#9), so a restart does not
    refill them; a new night starts with full ones (#10)
    (`timeBankAtDeal` in `server/src/turnClock.ts`).
  - One missed turn sets the player `away` (`modeAfterMissedTurn` in
    `server/src/seatModes.ts`). A player timed out with a free check stays in
    the hand, and the server plays the rest of it for them with no clock (#49,
    above).
- **Timer limits (#42):** table settings allow a turn time of at most 10
  minutes and a time bank of at most one hour (`MAX_TURN_TIME_MS`,
  `MAX_TIME_BANK_MS` in `shared/src/settings.ts`).
- **Clock on the wire (#42):** a snapshot carries the time left when it was
  sent, not a deadline as a time of day, so clients need no clock in step
  with the server. The cost is that a client counts from when the snapshot
  arrived, so its ring runs behind the server by the network delay; the
  server alone decides when time is up.
- **A page asks again when it is shown (#42):** a frozen page (locked phone,
  background tab) handles the snapshots it was sent only when it runs again,
  and would count a turn clock from that moment, showing more time than is
  left. The device's clocks cannot tell a snapshot handled late from one that
  arrived late. So on every return to visible the client sends
  `sync { requestId }` on the open socket and the server answers that
  connection alone with a snapshot at the current revision. It was chosen
  over reconnecting with `hello`: no new socket, no "reconnecting" state, no
  presence change for the others on a quick tab switch. Only the answer to
  the latest `sync` counts, and none within 10 seconds means a dead socket
  and a reconnect. A page hidden for 30 seconds or more still reconnects
  (#11). The sleep correction from the device's clocks stays as the reading
  until the answer arrives.
- **Time bank is saved without clock times (#42):** the saved turn-clock
  state is each player's remaining time bank and who was on the clock. After
  a restore (#9) the player to act gets a fresh turn clock.
- **Save and restore the live table (#9):** the table is one versioned JSON
  document in the single `table_state` row, written synchronously before
  every snapshot is sent and restored at startup. Seat ownership is rebuilt
  from the engine save rather than stored a second time.
  - **Provisional, time bank across a restart:** the interrupted turn starts
    again with the full turn time and the time bank the player had when that
    turn began, so time bank drawn during that turn is refunded. A crash
    cannot know how long the turn had run, and this keeps a crash and a clean
    stop the same. To keep it spent instead, save the charged banks
    (`room.turnClockState.timeBanks`) in `TableRoom.tableState`.
  - **Provisional, a saved table that cannot be restored:** it is moved to
    `table_state_rejected` with the reason, the error is logged, and the
    server starts an empty table rather than failing to start or dealing on
    a damaged one. The night stays open (#10): players sit down again with the
    stacks they had after the last finished hand. A deploy that changes the
    default blinds or seat count does not reset the table, because the open
    night keeps the settings it started with. A table saved before nights
    existed belongs to no night and is set aside the same way.
  - **Provisional, a failed write:** the game keeps running from memory and
    the action is still acknowledged; stopping a friends' game because the
    disk hiccupped is worse than the risk. It is deliberate and visible: the
    next change retries, the room tracks since when the table is unsaved and
    how many writes failed, the server logs once when it starts and once when
    it recovers, and `GET /healthz` stays 200 (a failing check would restart
    the machine and lose the unsaved play) with `status: "degraded"` in its
    body. A restart during that time replays from the last saved revision.
    Telling players is #50.
  - **When the room acts for a seat and a fold is refused, the seat checks.**
    The library refuses a fold that would leave a side pot with no one to win
    it. This is a fallback between two legal actions, not a poker rule of ours.
    Since the library's 2.1.2 (#47) that player is never asked to act, so the
    fallback is reached only by a table saved under 2.1.0; it stays for those.
  - A document from another `version` is set aside, not upgraded. Write an
    upgrade when the first shape change ships after launch.
- **A game night (#10):** a night is the unit stacks and results belong to.
  - It **opens** when someone sits down at a table with no open night. The
    table's settings are copied into `nights.settings_json` at that moment, and
    the night is played under that copy until it ends, whatever the defaults
    become; changed defaults apply from the next night.
  - It **ends** once 3 hours pass with no play (`NIGHT_IDLE_MS` in
    `server/src/tableSettings.ts`, a rule changed by pull request). The window
    runs from the latest of the night's start (`started_at`), the last deal or
    move in a hand (`nights.last_activity_at`) and the end of the last
    finished hand (`last_hand_ended_at`): 2:59:59 is still open, 3:00:00 is
    over. So a hand dealt just inside the window is played out, and a night
    never closes under a hand that is moving. Seats do not hold a night open,
    and nobody can end one by hand.
  - **Stopping the server does not end a night.** Expiry is checked at
    startup, on every `hello`, before any request that changes the table,
    before an overdue turn timeout acts, and once a minute while a night is
    open. A hand that finishes after the window ran out is not recorded and
    does not renew the night. A
    night that ran out while the machine was stopped ends at the next start.
  - **Ending** sets `ended_at` to the end of the last hand, deletes the saved
    table, empties the table, and closes every connection with close code 4410
    (`nightOver`); clients do not reconnect on their own after that. A night
    in which no hand finished is deleted, buy-ins included. The next `hello`
    opens a new night: fresh stacks, full time banks, revision 0.
  - **The books are kept as the night goes.** A player's first sit-down in a
    night writes one `buy_ins` row and their first `night_results` row. Every
    finished hand upserts `night_results` for everyone seated and advances
    `hands_played` and `last_hand_ended_at`, in the same transaction as the
    saved table that shows the hand complete: a crash keeps all of it or none,
    and a hand replayed after a restart is counted once. So between hands a
    night's results always add up to its buy-ins, and ending a night records
    nothing new.
  - **Sitting back down** in the same night gives a player the stack
    `night_results` holds for them, found by player id, with no new buy-in.
    Today this happens only when a saved table could not be restored (there is
    no "leave the table" yet); the night stays open and everyone sits down
    again with what they had after the last finished hand.
  - **When you're out, you're out:** a player who loses all their chips is
    recorded with 0 as the hand ends and cannot sit down again that night.
    There are no rebuys until #18.
  - **Provisional, a hand that has not moved for the whole window is
    abandoned when the night closes.** That is the only hand a night can
    close on: the machine stopped or slept mid-hand and came back after the
    window, or the server could not advance the hand (#51). Results stand as
    of the last finished hand, which is every player's stack as the stuck
    hand began, so the chips in its pot go back to who put them in and the
    night's results still add up to its buy-ins. If it was the night's first
    hand, the night is deleted like any night with no finished hand. One rule
    for every case, so a suspended machine that wakes days later does not
    finish last week's hand and extend the night.
  - **A busted seat is emptied when the next hand is dealt** (accepted by
    the architect), not the moment the hand ends, so the showdown still
    shows the hand that lost. The player is out from the end of the hand
    either way: in between, the seat holds no chips, is not dealt in, pays no
    blind and has nothing to act on, also after a restart.
  - **Decided here, the seat says so in the meantime.** `PlayerStatus` in
    `TableSnapshot` gained `out`: a seat with no chips between hands. Every
    page labels it "Out tonight"; the player's own page shows the
    out-of-chips notice and offers no deal or sit-out, and the server refuses
    those requests from the end of the hand, not only once the seat is gone.
    When no deal is possible (heads-up, the winner is alone) the seat simply
    stays, marked out, until someone else sits and deals or the night ends.
    Emptying it on a timer was considered and left out: it adds a clock and
    hides the losing hand for nothing a label does not already say.
  - **Decided by the architect: a busted player watches.** Only a player
    whose result in the open night is 0 can be a watcher. They
    stay connected, and can reconnect, with a view that has no seat
    (`mySeat` null). `TableSnapshot` is unchanged; the `snapshot` message
    carries `watching: { id, name, avatar }` for a viewer without a seat,
    because a page otherwise reads who it is from its seat. A watcher can ask
    for the table and nothing else: `deal`, `act`, `sit-out` and `sit-in` are
    refused. A watcher sees no hole cards before a showdown, does not count
    towards a deal, is never on the turn clock, gets the night-over close
    like everyone else, and sits down with a fresh stack the next night. A
    page loaded before this change does not know `watching`: it finds no
    seat to read itself from and disconnects with an error. The alternative
    considered was to disconnect a busted player until the next night.
  - **Provisional, the time of day comes from the server's clock**
    (`Date.now()`), since it must mean the same after a restart; the turn
    clock stays on the monotonic clock. A clock set backwards only delays the
    end of a night.
  - **Development only:** `NIGHT_IDLE_SECONDS` shortens the window to try the
    end of a night locally. It is refused in production.
- **Connection resilience (#11):** the server sends a WebSocket ping every 25
  seconds and drops a connection that leaves two unanswered, which also bounds
  how long a dead tab holds its player. The client reconnects with backoff
  (0.5s doubling to a 10s cap, no jitter for nine players) and immediately when
  the page becomes visible or the network returns; a page hidden for 30 seconds
  or more replaces its socket on return rather than trusting it. Only an
  established connection reconnects by itself, and a reconnect that does not
  last 5 seconds does not reset the backoff. Three close codes stop the loop
  (`CLOSE_CODES` in `shared/src/messages.ts`): 4401 unauthorized (password
  prompt), 4410 night over (Rejoin button; sent when a night ends, #10), 4426 version mismatch
  (reload prompt, shown rather than reloading automatically so a cached old page
  cannot loop). A second connection for a player is still refused, not swapped
  in; a reconnecting client retries `player-in-use` for 90 seconds.
- **Client liveness (#11):** the server sends a `heartbeat` message with every
  ping, because a page cannot see pings. The client treats a socket silent for
  60 seconds (two heartbeats plus slack), or a request unanswered for 10
  seconds, as lost. A reconnect attempt is abandoned after 8 seconds.
- **Giving up on reconnecting (#11), placeholder numbers:** after 5 minutes of
  failed attempts, or 2 minutes while the page is hidden, the client stops and
  shows Rejoin; returning to the page tries again by itself. This keeps a
  forgotten tab from waking the host forever once it sleeps between nights
  (#13). The time counted is the waiting between attempts, so a frozen phone
  does not use it up. The architect may change both numbers
  (`GIVE_UP_MS`, `GIVE_UP_HIDDEN_MS` in `client/src/live/reconnect.ts`).
- **Build version (#11):** a production client build carries `BUILD_VERSION`
  (default: the build time) and writes it to `client/dist/version.json`. The
  server reads that file at each `hello`, so the version it enforces is always
  that of the client it serves, with no extra server setting. A version is 1 to
  64 characters of `A-Z a-z 0-9 . _ + -`; the build fails on anything else. A `hello` with a different
  version is refused before the password check. A `hello` with no version (the
  Vite dev server, local tools) is not checked.
- **Capacitor origins (#11):** `ALLOWED_ORIGINS` accepts `capacitor://host`
  (iOS sends `capacitor://localhost`) as well as http(s) origins. Nothing is
  allowed by default; the origin must be listed. `VITE_SERVER_URL` may be given
  as http(s) or ws(s), and from an HTTPS page `ws://` is upgraded to `wss://`
  except for loopback.
- **Docker image (#12):** one multi-stage image on `node:26-slim`. The build
  stage installs with pnpm (through corepack, which Node 26 images no longer
  bundle) and builds client and server; the runtime stage holds only
  `server/dist/index.js`, the server's two production dependencies (from
  `pnpm deploy --prod`) and `client/dist`, laid out under `/app` as in the repo
  because the server finds the client at `../../client/dist`. The image sets
  `NODE_ENV=production`, `PORT=8080` and `DATA_DIR=/data`; the three secrets
  (`TABLE_PASSWORD`, `SESSION_SECRET`, `ALLOWED_ORIGINS`) come from the host.
  The server runs as the unprivileged `node` user: a small entrypoint, started
  as root, gives `DATA_DIR` to `node` and drops privileges, because mounted
  volumes (Docker bind mounts, Fly volumes in #13) arrive owned by root.
  `scripts/docker-smoke.sh` is the check, run by `.github/workflows/docker.yml`
  on every pull request.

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

- Confirming the provisional turn timer rules above, and pauses between
  streets.
- Showdown rules (proposed: everyone still in shows their cards) and whether the
  next hand starts automatically (proposed: yes).
- How long a disconnected player keeps their seat, and hosting.
- Comparing results across nights.

# Handoff

Implementation state after nights (#10), saving and restoring the live table (#9), turn timers (#42), the moving button (#43) and seat modes (#8), which follow the Docker image
(#12), connection resilience (#11) and table settings (#7), stable player IDs
behind lobby names (#6), the password gate and session tokens (#5), SQLite storage (#4), the
server skeleton (#3), and `local-playable-hand` from
[PR #24](https://github.com/pashafateev/deadpan/pull/24). This is still a
local-development milestone rather than the production launch. Update this file
in the same PR as the change.

## Summary

- **Built:** the existing table/playground plus a live screen with a name/avatar
  lobby backed by SQLite `players` rows (NFKC-normalized names, case-insensitive
  `name_key`, stable UUIDs, remembered `playerId` + `avatar` in `localStorage`,
  single-message `hello` WebSocket handshake combining optional auth token and
  join/resume), server-only rules adapter, one table room (2–9 dynamic seats) saved to SQLite (#9),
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
  the `settings` option of `new TableRoom({ settings })`. They are copied into
  `nights.settings_json` when a night opens, and the room plays under the open
  night's copy (#10).
- **Rules:** the user approved `@pokertools/engine`, engine only, after
  `poker-ts@1.5.0` failed short-all-in and side-pot tests. No rules fork and no
  upstream API/authentication/database/worker application was adopted. Pinned
  at 2.1.2 since #47; see "Rules library 2.1.2 (#47)" below.
- **Connection resilience (#11):** the server pings every WebSocket every 25
  seconds and drops one that misses two pings. The client reconnects by itself
  (0.5s doubling to a 10s cap, and at once when the page becomes visible or the
  network returns), resuming the remembered player in one `hello` and jumping to
  the server's latest snapshot. A build-version mismatch asks for a reload; an
  `unauthorized` / `4401` close shows the password prompt; a night-over close
  (`4410`, sent when a night ends, #10) shows Rejoin. See
  [Connection resilience](#connection-resilience-11) below.
- **Seat modes (#8):** every seated player has a `seatMode` (`playing`,
  `away`, `auto-fold`) and a `seatModeReason` (`self`, `timeout`, `admin`),
  separate from their status within a hand. Players sit out and come back with
  "Sit out" / "I'm back" on the live screen; a player who is not connected when
  a hand is dealt becomes `away` by `timeout` and the others play on. See
  [Seat modes](#seat-modes-8) below.
- **Turn timers (#42):** the server times every turn: the table's turn time,
  then the player's time bank, then a check or fold and the seat sits out.
  Snapshots carry the time left, and the live table draws it with `TimerRing`
  and a time-bank readout. See [Turn timers](#turn-timers-42) below.
- **Save and restore (#9):** the whole table is written to SQLite before
  every snapshot goes out and read back at startup, so a crash, deploy or stop
  mid-hand resumes at the last action with the same cards, stacks, button,
  seat modes and time banks. See [Save and restore](#save-and-restore-9) below.
- **Nights (#10):** a night opens at the first sit-down and ends after three
  hours with no play (no deal, no move in a hand). Buy-ins and every hand's results are recorded
  as it goes; a player who loses everything is out for the night and watches;
  ending a night resets the table and closes every connection with 4410. See
  [Nights](#nights-10) below.
- **Not built:**
  pre-actions, pauses between streets, event playback, hosting (#13), and
  sleep/wake. The Docker image (#12) is built but not deployed anywhere.
- **Checks in this worktree:** `pnpm test` passes 1009 tests in 50 files
  (369 client, 640 server);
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
is manual and needs at least two players with chips who are connected and not
sitting out; a seated player who is not connected at the deal sits out as
`away` instead of blocking it (#8). A seat is released only when its player
loses all their chips (at the next deal) or the night ends (#10); seats
survive a restart. Stacks carry forward within a night and the button rotates.
All-ins run out automatically; a busted player is out for the night, and the
table stops when only one player has chips, until someone new sits down or the
night ends.
Restarting the server resumes the saved table (#9) and the same night (#10). See
[the archived tasks](../openspec/changes/archive/2026-10-24-local-playable-hand/tasks.md)
for the completed milestone, [the gameplay spec](../openspec/specs/table-gameplay/spec.md)
for current requirements, and [the recovery boundary](architecture.md#selected-engine-and-recovery-boundary)
for the selected engine's supported APIs.

Table state is saved to SQLite after every change (#9). When `TABLE_PASSWORD` and
`SESSION_SECRET` are set (required in `NODE_ENV=production`), the password gate
protects `/ws` via `POST /api/session` and first-message token auth; local dev
without those variables remains unauthenticated. Do not adopt the upstream API's
database/authentication/worker architecture.

## Connection resilience (#11)

- **Close codes** live in `CLOSE_CODES` in `shared/src/messages.ts`:
  `unauthorized` 4401, `nightOver` 4410, `versionMismatch` 4426. The client
  stops reconnecting on these three and retries after any other close.
  The room closes every socket with `CLOSE_CODES.nightOver` when a night ends
  (#10); the client stops and shows a Rejoin button.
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
  player presses Reconnect after a refresh) and how long a disconnected player
  keeps their seat is still undecided. Since #8 a disconnected funded player no
  longer blocks the deal; they sit out as `away`.

## Seat modes (#8)

- **Types:** `SeatMode` and `SeatModeReason` are in `shared/src/table.ts`, and
  `PlayerView` carries `seatMode` and `seatModeReason` (null exactly when the
  mode is `playing`). `PlayerStatus` stays the per-hand view: `sitting-out`
  means the seat is `away` and not in the current hand, and it wins over
  `disconnected` for such a seat.
- **Rules:** `server/src/seatModes.ts` is pure functions with tests
  (`seatModes.test.ts`): who may set or clear what, what a missed turn does,
  and what happens at deal time. A player can sit out only from `playing`, and
  can clear only modes whose reason is `self` or `timeout`.
- **State:** the room keeps one plain object,
  `SeatModes = Record<playerId, { mode, reason }>`, holding only seats that are
  not `playing`. It is saved in the table document (#9); `room.seatModes`
  returns a copy. The library's own
  sit-out flags are rewritten from this object at every deal, so this object is
  the only thing to save.
- **Away:** the adapter's `deal(sittingOut)` writes the library's
  `isSittingOut` flag into its snapshot before dealing (the library has no
  request that sets it between hands). The library then deals no cards to and
  takes no blinds from those seats. Sitting out during a hand takes effect at
  the next deal: the player still plays the hand they hold. Coming back deals
  the player in from the next hand, with no missed blind to post.
- **Auto-fold:** the seat is dealt in and posts blinds; the room folds for it
  the moment the action reaches it, even when a check is free, inside the same
  table revision as the request that moved the action.
- **Away mid-hand:** see "Away seats still in a hand (#49)" below. A seat away
  by `timeout` or `admin` is played for at once; a seat away by `self` plays
  the hand it holds.
- **Deal time:** a `playing` seat with nobody connected becomes `away` by
  `timeout`. Seats already `away` or `auto-fold` keep their mode and reason. A
  deal that would leave fewer than two players is refused with `cannot-deal`
  and changes nothing, including seat modes.
- **Requests:** `sit-out` and `sit-in` (`shared/src/messages.ts`, validated in
  `server/src/protocol.ts`) carry only a `requestId`. They have no
  `expectedSeq`, so they cannot be stale and cannot invalidate another
  player's in-flight action. A player's own "Sit out" does not change the
  hand in progress: they finish the hand they hold. A mode is not only for
  the next deal, though: since #49 a seat away by `timeout` or `admin` is
  acted for inside the current hand, and so is an `auto-fold` seat. A refused
  request answers `illegal-action`. `seq` advances only when the hand itself
  changed (a fold made for an `auto-fold` seat, or the check-or-fold made
  for an away seat). The table is
  saved on seat-mode changes too (#9), not only when `seq` moves.
- **Status against mode:** a seat dealt into a hand keeps its real per-hand
  status until the next deal even if it is now `away` (a winner is not shown
  as sitting out); a seat not dealt in is `sitting-out`. That is about what
  the seat shows, not about who plays it: a seat away by `self` plays the
  hand it holds, while one away by `timeout` or `admin` is acted for in this
  hand (#49).
- **Not reachable yet:** nothing in the protocol sets `auto-fold` or reason
  `admin`; `room.setSeatMode(playerId, mode)` is the entry point for #19.
- **Missed turns:** the turn clock (#42) calls `room.missedTurn(playerId)`
  when a turn's time is spent. If it is that player's turn the room checks
  when checking is free and otherwise folds, then a `playing` seat becomes
  `away` by `timeout`. A seat that checked is still in the hand; the room
  plays the rest of it for that seat with no clock (#49, below).
- **Reconnecting** alone does not clear `away`; the player taps "I'm back".
  This is provisional and lives in one function, `modeAfterReconnect`.
- **Client:** `seatModeControl` in `client/src/table/display.ts` decides the
  button and the notice (which says the player stays out until they tap);
  a busted seat gets no button. `connection.sitOut()` / `connection.sitIn()`
  send the requests. The button changes meaning in place, so `Live.tsx`
  ignores taps for one second after each flip (`SEAT_MODE_TAP_GUARD_MS`) to
  stop a double tap undoing itself. `seatLabel` picks the seat's label:
  "Sitting out", "In next hand" (back, or newly seated, and waiting for a
  deal), "Out next hand" (finishing a hand before sitting out) or
  "Auto-fold". Styling is a placeholder.
- **Button with empty or away seats:** fixed by #43, next section. The
  library's sit-out flags are no longer used; away seats wait outside the
  library for the hand.

## Moving button (#43)

- **Rule:** the button advances each hand to the next player dealt in (seated,
  has chips, not `away`); small and big blind are the next two dealt-in
  players. It is the one poker rule we own; see `docs/decisions.md`. The
  library has no option for this in 2.1.0, 2.1.1 or 2.1.2.
- **Code:** `nextButtonSeat(current, dealtIn)` in `server/src/engine/button.ts`
  is the pure rule. `EngineAdapter.deal` calls it from one place
  (`seatBeforeButton`), and sets the library's button marker so the library's
  own one-seat move puts the blinds on dealt-in players. `EngineAdapter.view`
  reports the holder as `buttonSeat`, worked out from the library's state
  (the marker, or the nearest seat before it that has cards), so it needs no
  extra saved field.
- **The bench:** `away` players with chips are taken out of the library's
  player list for the hand and kept in `EngineAdapter.benched`, because the
  library counts every funded seat when deciding whether a hand is heads-up.
  `view` shows them as `sitting-out` with their stack; they go back in at the
  next deal they are not away for. `room.ts` is unchanged: it still passes the
  away seats to `deal`.
- **Saving:** `adapter.save()` returns everything needed to rebuild the
  adapter (`EngineSave`: the library's snapshot, the bench, the small blind
  seat and the last betting street) and `EngineAdapter.restore(save)` rebuilds
  it. The save survives JSON and is stored inside the table document (#9);
  only an injected random function is lost, which `restore` takes again as an
  option for tests. `adapter.seated()` lists who owns which seat.
- **Tests:** `button.test.ts` (the rule), `rotation.test.ts` (the issue's
  nine-hand acceptance test, one of four away, joins, busts, away and back,
  three to two players and back, restore, and 300 seeded random tables), and
  two pins in `engine.contract.test.ts` for the library behaviour this works
  around. If those pins fail after a library upgrade, revisit `deal`.
- **Not done:** missed-blind posting (a player who sits out skips blinds for
  free; deferred per #8). The library is on 2.1.2 since #47; both pins
  passed unchanged.

## Turn timers (#42)

- **What happens:** when the turn moves to a player the room starts a clock.
  The turn time (`settings.turnTimeMs`, 30 seconds) runs first; when it is gone
  the player's time bank (`settings.timeBankMs`, 60 seconds) drains by itself;
  when both are gone the room calls `missedTurn`, which checks or folds and
  sets the seat `away` by `timeout`. The timeout advances `seq` like any
  action. A disconnected player's clock keeps running. All-in run-outs,
  showdowns and the time between hands have no actor and so no clock, and
  neither does a seat the room plays for (#49, next section).
- **Provisional rules**, each in one place so the architect can change it
  (see `docs/decisions.md`): the two lengths (`DEFAULT_TABLE_SETTINGS`), the
  time bank starting by itself (`timeBankOnTurn`), one time bank per player
  that never refills (`timeBankAtDeal`), and one missed turn sitting a player
  out (`modeAfterMissedTurn` in `seatModes.ts`). The two time-bank functions
  are in `server/src/turnClock.ts`.
- **On the wire:** the acting seat's `TurnClock` in `TableSnapshot` holds
  time left when the snapshot was sent (`turnRemainingMs`,
  `timeBankRemainingMs`) and the two full lengths for the ring's proportion.
  It holds no time of day, so a client whose clock is wrong draws it
  correctly. It is worked out afresh for every snapshot, so a presence change
  or a reconnect mid-turn carries the current time left.
- **Server:** `TableRoom` takes a `turnTimer` option (`now()` and
  `schedule(fire, delayMs)`, like `heartbeatTimer` in #11); the default uses
  `performance.now()` and an unref'd `setTimeout`. One deadline exists per
  room. Every change to the hand (`handChanged()`) cancels it, charges the
  time bank of whoever was acting, and starts a clock for whoever acts next.
  Each deadline carries a number, so a callback from an earlier turn does
  nothing even if its cancel was missed, and one that fires early re-arms for
  the remainder. `room.close()` cancels it; `startServer().close()` calls
  that. Seat-mode requests, presence and rejected requests leave the clock
  alone. `validateTableSettings` caps the turn time at 10 minutes and the
  time bank at an hour, and `timerDelayMs` keeps any scheduled delay within
  what a Node timer can hold (a longer `setTimeout` fires after 1 ms), so an
  oversized deadline is waited out in pieces.
- **Saved state:** the table document (#9) holds each player's time bank as
  it stood when the turn in progress began, and no clock times. After a
  restore `room.rearmTurnClock()` gives the player to act a fresh turn clock
  without charging their time bank. `room.turnClockState` still returns the
  clocks as they are now (`{ timeBanks, running }`, charged up to the moment
  it is read); nothing saves it.
- **Client:** `client/src/table/turnClock.ts` has the pure `readClock`
  (phase `turn`, `bank` or `out`, and the share left) and `clockReceivedAt`,
  which remembers when each clock object arrived; `live/messages.ts` records
  that as it parses a snapshot. `TimerRing` and `TimeBank` redraw ten times a
  second from that arrival time, so a redraw or a remount never restarts the
  ring. Elapsed time is measured with `performance.now()`, so changing the
  device's clock mid-turn does nothing. That clock stops while a phone
  sleeps, so the time a hidden page slept (`sleepGapMs`, the only use of the
  time of day) is added back when the page is shown again, or when a snapshot
  arrives while it is still hidden, so each snapshot is charged only for sleep
  after it arrived. That is only a stopgap: on every return to visible
  `live/connection.ts` sends `sync` and the server's answer, a snapshot with
  the time left now, replaces the clock on screen (no reconnect, nothing
  shown while waiting; no answer in 10 seconds reconnects). Not checked on a
  real phone: when a browser delivers WebSocket messages that queued while
  the page was frozen, and their order against `visibilitychange`. The ring turns red
  while the time bank drains; the readout is hidden at a table with no time
  bank.
  The playground has a "My turn, time bank running" scenario.
- **Tests** run on fake time: `server/src/turnClock.test-support.ts` is the
  fake `TurnTimer`, and every room in the server tests is given one, so no
  test waits on a real clock.
- **Played** in three browser tabs (`localhost`, `127.0.0.1` and `[::1]` as
  three players) at 375×812 and 1280×800, with the real server started on 12
  second turns and a 15 second time bank: the three rings showed the same
  value at the same moment; an action stopped the clock and started the next
  player's; a player who waited was folded when the bank ran out and the hand
  went on; a player with a free check was checked, stayed in the hand and was
  timed again with an empty bank; "I'm back" then the next hand showed "Bank
  0s"; a closed tab timed out the same way; reconnecting mid-turn showed a
  partly drained ring matching the other screens.
- **Not done:** pre-action buttons, pauses between streets, and dealing the
  next hand automatically.

## Away seats still in a hand (#49)

- **Rule:** nobody waits for a player who has gone. A seat that is `away` by
  `timeout` or `admin` and still in a hand is checked when checking is free
  and otherwise folded the moment the action reaches it, on every later turn
  of that hand, until the player taps "I'm back". No turn clock is started or
  shown for it and no time bank is charged. Chips are never put in for it.
- **`self` is different:** a player who taps "Sit out" during a hand still
  plays that hand on a normal clock (tapping on their own turn leaves the
  turn and its clock alone). If they then let a turn run out, that expiry
  makes them away by `timeout` and the room plays for them from then on.
  Reasons and the wording of the decision are in `docs/decisions.md`.
- **One place:** `actsAtOnce` in `shared/src/table.ts` says what is done for a
  seat (`fold` for `auto-fold`, `check-or-fold` for away by timeout or admin,
  null otherwise). Dropping its `reason` test makes `self` act at once too.
  `modeAfterMissedTurn` in `server/src/seatModes.ts` turns `self` into
  `timeout`; `modeAtDeal` still only touches `playing` seats.
- **Room:** `actForAbsentSeats()` in `server/src/room.ts` (it replaced
  `foldAutoFoldSeats`) loops while the action is on such a seat, so a run of
  away and auto-fold seats is settled in one step and the hand ends by itself
  when only they are left. It runs after every accepted request, after a
  missed turn, after an admin mode change, and in `rearmTurnClock()`, so a
  table saved by an older server with an away player on the clock is moved on
  at startup. Each caller advances `seq` once and publishes once, and
  `publish` saves first, so the whole run is one revision, one write and one
  snapshot per player. Legality is still the rules library's: `actFor` takes
  the first of check and fold it accepts (it refuses a fold that would leave
  a side pot with nobody to win it; since 2.1.2 only a table saved under
  2.1.0 can ask for one, #47). If it accepts neither, or throws, the
  seat is left to an ordinary turn clock, as before.
- **"I'm back" mid-hand:** `sit-in` still changes only the mode. The room is
  single-threaded and acts for an away seat inside the request that moved the
  action to it, so a tap either arrives before that request (the player gets
  a normal turn) or after it (they were already played for and get a normal
  clock on their next turn). An away seat is never left on the clock for a
  tap to interrupt.
- **Client:** `seatModeControl` words the notice for an away player still in
  the hand: "You are checked or folded each turn until you tap "I'm back"."
  when the room plays for them, and "You finish this hand, then sit out until
  you tap "I'm back"." after "Sit out". The "Sit out" hint is unchanged.
- **Tests:** `server/src/room.away.test.ts` (each case by name) and
  `server/src/room.away.fuzz.test.ts` (150 random tables: the clock is never
  on a seat the room plays for, a hand in progress always has one player on
  the clock, the room's actions never cost a seat a chip, chips are
  conserved, the saved row equals memory, and every hand ends when everyone
  walks away).

## Save and restore (#9)

- **What is saved:** one JSON document, `TableStateDocument` in
  `server/src/tableState.ts`, in the single row of `table_state`:
  `version` (1), `seq`, the `settings` in force, the adapter's `EngineSave`
  (the library's snapshot with hands, remaining deck, pots and action
  history; benched away players; the button and blind seats), `seatModes`
  with reasons, `timeBanks`, `nightId` (the open night, #10; a table is saved
  only while a night is open) and `preActions`, a seam that is always empty for now. About 4.5 KB with nine players. Who is
  connected and each player's view are not saved; they are rebuilt.
- **Seat ownership is rebuilt, not saved:** on restore the room fills `seats`
  and `seatOwners` from the engine save (`adapter.seated()`), which already
  holds each seat's player id, so there is no second copy to keep in step.
- **When:** `TableRoom.publish` is the one place every change ends, and it
  calls `room.save()` before sending anything. So nothing a player has seen
  can be lost, and a crash loses at most the action being processed. That
  covers changes that do not move `seq`: sit-out, sit-in, admin seat modes,
  sitting down. The one change that reaches no `publish` (a time bank charged
  when acting for a timed-out player failed) saves directly. `save` skips the
  write when the document's text is unchanged, so presence changes write
  nothing. A write takes about 0.03 ms, so it is synchronous.
- **A failed write** does not stop the game (provisional, see
  `docs/decisions.md`): the action is still applied, acknowledged and sent,
  and the next change, or `room.close()`, tries again. Until a write
  succeeds a restart would bring back the last saved revision, which replays
  the hand from there with the same deck. `room.unsaved` reports it
  (`{ since, failedWrites, savedSeq }`, null when saved). The server logs one
  error when writes start failing (`The table is not being saved...`) and one
  line when they work again, not one per action. `GET /healthz` still answers
  200, because a failing check would make the host restart the machine and
  lose exactly the unsaved play, but its body becomes
  `{ "status": "degraded", "unsavedTable": { since, failedWrites, savedSeq } }`.
  Players are not told; that needs a snapshot or protocol change (#50).
- **An applied action is always saved and sent:** in `receive`, what the room
  does for `auto-fold` seats after a player's action runs outside the
  request's `try` and never throws, so the player is answered and everyone
  gets the new revision whatever happens next. When the room acts for a seat
  (`actFor`: auto-fold, a missed turn) and the library refuses the fold, the
  seat checks instead. The library refuses a fold that would leave a side pot
  with nobody to win it: the last player able to act when the rest are all in.
  Since 2.1.2 the library runs that hand out without asking the player (#47),
  so only a table saved under 2.1.0 gets here.
- **Startup:** `main.ts` calls `openTable({ db, settings })`
  (`server/src/restoreTable.ts`). With a saved row it builds
  `new TableRoom({ restore: document })`, which continues `seq`, then calls
  `rearmTurnClock()`. It logs `Continuing the saved table at revision N.`
  Clients reconnect by themselves (#11) and the reply to their `hello`
  replaces what they had.
- **Turn clock after a restart:** the player to act gets the full turn time,
  and their time bank as it was when that turn began. Time bank drawn during
  the interrupted turn is refunded; time bank spent on finished turns stays
  spent. See `docs/decisions.md`.
- **A saved table that cannot be restored** (not JSON, unknown `version`,
  blinds or seat count different from the open night's settings, a table saved for another night or for none, a seated player
  missing from `players`, a hand the library or the adapter cannot read,
  chips that fail the library's own conservation check, or a total that
  differs from the `chips` saved in the document) is moved to the new `table_state_rejected` table (migration
  2) with the reason, one error is logged without the document's contents,
  and the server starts an empty table. The next start finds nothing to
  restore, so it cannot crash-loop. Players keep their names and ids, the
  night stays open, and each player sits down again with the stack they had
  after the last finished hand (#10). Changed default settings never reject a
  table: the open night keeps its own. The library has
  no validator for a whole snapshot, so the check is that it restores,
  renders for every seat and its chips add up; a document altered in a way
  that keeps all of that (cards swapped, say) is not detected.
- **Resetting the table by hand:** there is no admin reset. Stop the server,
  then `sqlite3 "$DATA_DIR/deadpan.db" "DELETE FROM table_state"` and start it
  again: the table is empty, players keep their names, and the night is still
  open, so each player who sits down gets the stack they had after the last
  finished hand (#10). To end the night as well, also run
  `UPDATE nights SET ended_at = COALESCE(last_hand_ended_at, started_at) WHERE ended_at IS NULL`. To put a rejected
  table back after repairing it, copy its `state_json` from
  `table_state_rejected` into `table_state` (`id` 1) while the server is
  stopped.
- **A hand the server cannot advance** (the seat to act has no legal action,
  reached only through a saved row edited so its chips still add up) never
  ends and survives restarts; the reset above is the only way out. #51
  proposes voiding such a hand.
- **Shutting down unsaved:** if the table is still unsaved when the room
  closes, one error is logged with the revision on disk and the revision play
  had reached (`The table stopped unsaved: ...`). The exit code is unchanged.
- **Shutdown:** on SIGTERM or SIGINT `main.ts` calls `room.close()` first,
  which saves once more (it matters only if an earlier write failed) and
  stops the clock, then closes sockets and the database. A closed room
  publishes and writes nothing. Measured exit: under 0.1 s with two sockets
  open; if closing ever hangs the process exits after 5 seconds, inside Fly's
  10 second `kill_timeout`.
- **Revision after a restart:** a restored table continues at exactly the
  saved `seq`, not above it. The client replaces its snapshot with the reply
  to `hello` whatever the revision, so nothing depends on a gap.
- **Seams:** pre-actions
  fill `preActions` and read it back in the `TableRoom` constructor (marked
  there). Changing the document's shape means raising
  `TABLE_STATE_VERSION`; there is no upgrade path yet, so an old version is
  set aside like any other unreadable table.
- **Development:** the dev table now survives `pnpm dev` restarts too.
  Delete `.data/deadpan.db` to start from an empty table.
- **Tests:** `tableState.test.ts` (parsing and storage),
  `room.persistence.test.ts` (restart after every step of scripted hands:
  heads-up, a three-way all-in with side pots, the bench and button, an
  auto-fold seat, a timed-out player, a disconnected player, between hands;
  time banks; save-before-send; failed writes), `restoreTable.test.ts`
  (15 kinds of bad document), `room.persistence.fuzz.test.ts` (100 random
  tables restarted about 850 times, compared with twins that kept running,
  chips conserved), and `restart.test.ts` (the real process: `kill -9`
  mid-hand, then SIGTERM, over real sockets; about a second, runs in CI).
  `persistence.test-support.ts` holds the shared helpers.
- **Not checked:** a restart on Fly with its volume (#13), and a phone
  browser across a real deploy.

## Rules library 2.1.2 (#47)

- **What changed from 2.1.0:** three source files differ between the two
  published builds (`dealing.js`, `action-order.js`, `side-pots.js`); the
  snapshot format, error codes, request validation and the button do not.
  1. *Blinds that close the action.* Heads-up, when a blind puts a short
     stack all in and the other blind already covers it, the hand is run out
     as it is dealt. 2.1.0 did this only when both were all in; otherwise it
     put the covering player on the clock to call or fold chips they had
     already matched, and a missed turn folded them.
  2. *A lone player with chips is not asked to act* once they have matched
     every all-in opponent, on any street. 2.1.0 had them check each street
     and refused their fold. A player who has not matched still acts.
  3. *Side pots with the same eligible seats are one pot.* Folded players who
     put in different amounts no longer make a pot each, so a tie splits
     once, with one odd chip instead of one per level. Players see fewer pot
     entries in `snapshot.pots`.
- **What the room needed:** nothing. A hand that ends at the deal was
  already possible (both blinds all in), so a deal with no actor arms no
  clock, is one revision, records the night's result and marks a player with
  no chips `out`. `room.runOut.test.ts` pins all of that for the new cases.
  Three-handed or more the button has posted nothing, so a deal never ends
  there; the adapter's blind positions rely on that.
- **Saved tables:** a table saved by 2.1.0 restores under 2.1.2 and plays on
  (`room.engineSaves.test.ts`, nine saved tables in
  `server/src/fixtures/table-saves-engine-2.1.0.json`). Where both versions
  play the hand the same way the result is identical chip for chip. A turn
  2.1.0 left with a player 2.1.2 would not have asked is honoured: they act
  once and the hand then runs out, and a room acting for them still falls
  back from the refused fold to a check. Pots saved one per level are shown
  as saved until the betting round ends. `TABLE_STATE_VERSION` stays 1.
- **Tests:** `engine.contract.test.ts` is titled for 2.1.2, with each change
  marked "since 2.1.2"; the two #43 pins and `rotation.test.ts` are
  unchanged. The three room fuzz tests and the contract's random hands take
  `FUZZ_SCALE` (`FUZZ_SCALE=20 pnpm test` plays twenty times the tables);
  `rotation.test.ts` keeps its fixed 300. At 20 times, rotation included by
  a local edit, all pass on both versions; see the pull request for the
  comparison.
- **Seen, not changed:** heads-up against a big blind all in for 6 to 9, the
  small blind's call is priced at the full big blind (5 more) and the part
  nobody matched comes straight back. Same in both versions.

## Nights (#10)

The definition is in `docs/decisions.md` ("A game night"). In the code:

- **`server/src/nights.ts`** holds everything that touches `nights`,
  `night_results` and `buy_ins`: `openNight`, `startNight`, `nightExpired`,
  `takeSeat` (buy in once, then get your stack back), `recordHands`,
  `endNight`, `endExpiredNight` (the startup check), and `NightClock` (time of
  day plus a repeating check; `systemNightClock` uses an unref'd interval).
  `NIGHT_IDLE_MS` (3 hours) is in `server/src/tableSettings.ts`. The window
  is counted from the last deal or move in a hand (`nights.last_activity_at`,
  added by migration 3 and written with the saved table), so a night never
  closes under a hand that is being played.
- **`TableRoom`** keeps the open night in memory as well as in the database.
  `hello` runs `checkNight()` first, opens a night at the first sit-down and
  buys the player in, in one transaction. `handChanged` notices the change
  that finishes a hand and queues its results; `save()` writes them with the
  table in one transaction (`inTransaction` in `db.ts`). `checkNight()` ends
  an expired night: one transaction for the books and the saved table, then
  the table is emptied and every connection closed with
  `CLOSE_CODES.nightOver`. While a night is open the room checks once a
  minute; `close()` stops that for good.
- **Startup:** `openTable` ends an expired night before it looks for a saved
  table. `main.ts` logs which of the three happened: the saved table
  continues, the night is open with nobody seated, or nothing.
- **Out for the night:** at a successful deal the room empties every seat
  with no chips (`EngineAdapter.deal(sittingOut, leaving)`). A `hello` from a
  player whose result in the open night is 0 gets no seat: that player watches
  (decided by the architect). The `snapshot` message
  carries `watching: { id, name, avatar }` when `mySeat` is null,
  `ConnectionState.watching` holds it on the client, and `/live` shows
  "Watching as …" with the table read-only. The room refuses `deal`, `act`,
  `sit-out` and `sit-in` from a watcher (`illegal-action`). Between the bust
  and that deal the seat has `status: 'out'` in `TableSnapshot` (a seat with
  no chips between hands): every page labels it "Out tonight", the
  player's own page shows the notice with no deal or sit-out, and the room
  refuses those requests already.
- **The page when a night ends:** the 4410 close stops reconnecting. `/live`
  keeps the final table read-only, says the night is over, and offers Rejoin;
  Rejoin sends a normal `hello`, which opens the next night.
- **Development:** `NIGHT_IDLE_SECONDS=120 pnpm dev` makes a night last two
  minutes without a hand; refused in production. Pick a value longer than a
  hand takes, since a hand in progress at expiry is abandoned.
- **Reading a night's books:**
  `sqlite3 "$DATA_DIR/deadpan.db" "SELECT p.name, b.amount, r.stack FROM night_results r JOIN players p ON p.id = r.player_id JOIN buy_ins b ON b.night_id = r.night_id AND b.player_id = r.player_id WHERE r.night_id = (SELECT id FROM nights ORDER BY started_at DESC LIMIT 1)"`.
- **Tests:** `room.nights.test.ts` (fake clock: 3:00 and not 2:59, startup
  after downtime, a night with no hands deleted, stacks restored on sitting
  back down, out for the night, time banks, results after every hand, a
  failed hand-end write, the repeating check), `room.nights.fuzz.test.ts`
  (40 worlds of several nights each with busts, leaves, restarts and clock
  jumps; the books balance after every step), a socket-level night end in
  `server.test.ts`, `watching.test.tsx` on the client.
- **Not built, by design:** ending a night by hand, rebuys (#18), a "leave the
  table" request, any screen that shows past nights.
- **Known limits:** a busted player's seat stays taken until the next deal,
  so a full table with busted seats turns a newcomer away until then. After a
  saved table is rejected, time banks and seat modes start afresh (they lived
  in the lost table). If the server's clock jumps forward by hours, the night
  ends.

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
    there are provisional and read by the turn clock.
  - `turnClock.ts`: the turn clock's pure rules (time bank per player, what a
    turn costs, the clock sent to clients), the `TurnTimer` interface the room
    takes its time from, and the saved `TurnClockState`.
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
    `table_state`), plus `table_state_rejected` (migration 2, #9).
  - `tableState.ts`, `restoreTable.ts`: the saved table document and
    `openTable`, which restores it at startup (#9).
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
    (default `.data/`, gitignored), opens `deadpan.db`, restores the saved table
    (`openTable`), starts the server, and on SIGINT/SIGTERM saves the table
    and closes both. It builds to `server/dist/index.js`.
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

- The time bank is a readout ("Bank 42s") on the acting seat, in placeholder
  styling, not the button the brief asks for: it starts by itself (provisional,
  see `docs/decisions.md`).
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

- #19 depends on #16 and #18.
- #20 depends on #16.

#3, #4, #5, #6, #7, #8, #9, #10, #11, #12, #42 (turn timers) and #43 are done. A workable order: #13 and #14.

**The core local game shipped in PR #24; its `local-playable-hand` OpenSpec
change is archived.** It implements the adapter, local room, and live client.
Pre-actions, the event player, lobby, and production orchestration
still need later work. Several launch issues assume those features; see
`docs/architecture.md` and the change's issue-alignment table before proceeding.

## Where the issues go beyond the docs

The issues make choices the docs don't record yet. Before treating these as
settled, ask the user whether to update `docs/decisions.md` to match.

- **Hosting:** #13 picks Fly.io: exactly one machine in `sjc` that stops
  between nights, plus a volume with daily snapshots. The docs still list
  hosting as open.
- **Players:** #6 gives players stable IDs behind their lobby names from day
  one. #16 adds per-player PINs after launch. `decisions.md` says "no
  individual accounts", which still holds at launch.
- **Sessions and connections:** #5 keeps the session token in `localStorage`
  and sends it in the first WebSocket message. The server address is
  `VITE_SERVER_URL` (#11).
- **Phone testing:** #21 notes that wake lock and installing to the home screen
  need HTTPS. The README's tip to test on a phone through the dev server's
  network address uses plain HTTP, so those features won't work that way.

## Waiting on the user

- **Mockups:** from Claude Design, using the brief in `docs/design-brief.md`.
- **Deferred decisions:** the open questions at the end of
  `docs/architecture.md`, such as showdown rules, the provisional timer rules (#42) and how long a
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

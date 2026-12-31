# Architecture

Status as of 2026-10-21: **the pieces are agreed. How a hand flows, and the
timer and auto-action rules, are proposed but not yet confirmed.** Confirming
them was deferred until the server work needs them. Open questions are listed
at the end.

## The pieces

One repo, TypeScript throughout.

**`shared/`** holds the message formats between app and server, plus the card
and game types. Both sides use these definitions, so a change on one side that
breaks the other fails to compile instead of failing during a game.
`shared/src/table.ts` defines `TableSnapshot`, the table as one player is
allowed to see it.

**`server/`** is one Node process (`node:http` + `ws`). On one port it serves
the built client (`client/dist`, with an `index.html` fallback for client
routes), `GET /healthz`, and the table WebSocket at `/ws`. It listens on
`127.0.0.1` in development and on `0.0.0.0` when `NODE_ENV=production`; the
password gate does not exist yet, so a production server is open to anyone who
can reach it. Config comes from environment variables (`server/src/config.ts`).
It builds to `server/dist/index.js`. Its modules are:

- **Gate** (later): checks the shared password when someone connects, then gives their
  browser a session token so a refresh or reconnect doesn't ask again.
- **Table room:** the one live table. It owns connections and the game revision;
  it also times every turn (#42) and keeps the night (#10): it opens one at the first sit-down,
  records buy-ins and each hand's results in `server/src/nights.ts`, and ends it after three idle
  hours. Pre-actions and pacing are later work. Everything
  a player does arrives as a request, like "I raise to 60", which the table
  room checks before applying.
- **Engine adapter:** a thin wrapper around the rules library with four
  operations: start a hand, apply an action, list the legal actions, and build
  one player's view with everyone else's cards hidden. Nothing else touches the
  library, so switching libraries means changing one file.

**`client/`** is the React app:

- **Store:** the latest snapshot from the server.
- **Event player** (not built yet): plays the server's events back one at a
  time, each with its animation and pause, so the screen can run slightly
  behind the true state while animations finish.
- **Table UI:** components that render only from `TableSnapshot`. Until the
  server exists, the playground fills it with fake data.
- **Sound** (not built yet).

The server address must be a setting, so the app can be wrapped with Capacitor
later if wanted. It defaults to `/ws` on the page's own origin (the server
serves the client, and Vite proxies `/ws` in development); `VITE_SERVER_URL`
overrides it, and may be an http(s) or ws(s) address.

## Selected engine and recovery boundary

Use `@pokertools/engine@2.1.0` on the server, not its upstream API application.
The engine advances streets and settles pots; our adapter translates its
outputs and never repairs or reimplements poker rules.

The [public API](https://unpkg.com/@pokertools/engine@2.1.0/dist/engine/poker-engine.d.ts)
provides `randomProvider` configuration for repeatable test deals, `snapshot`,
and `PokerEngine.restore(snapshot)`. JSON round-trip tests must cover an active
hand with unequal all-in pots and identical continuation through payout.
The [serializer](https://unpkg.com/@pokertools/engine@2.1.0/dist/utils/serialization.js)
preserves the current hand's remaining deck and restores map-backed fields.

Exact current-hand restoration does not mean every process detail is saved:
JSON drops custom RNG functions, a restored engine uses a new clock provider,
and undo history is bounded. A later new deal uses secure randomness by default.
Snapshots have no schema version or comprehensive public validation gate, so
[#9](https://github.com/pashafateev/deadpan/issues/9) wraps the adapter's save
in a versioned document (`server/src/tableState.ts`) with the room's own
state, validates what this project owns, and checks the library's part by
restoring it. The document is the single row of `table_state`, written before
every snapshot is sent and read by `openTable` at startup; one that cannot be
restored is moved to `table_state_rejected` and the table starts empty.

Do not forward the library's full view or snapshot to clients. Its public-view
masker clears the deck and undo states, but includes config and action history;
our outbound `TableSnapshot` remains an explicit allowlist of permitted fields.
The rejected `poker-ts` findings are recorded in
[options-considered.md](options-considered.md#rules-libraries).

The adapter's `deal`, `act`, and `view` operations use only public engine APIs.
Actions are validated before application. Legal raise totals come from the
engine's range and validation, not from UI arithmetic. Payable calls come from
the engine's preview action record: subtracting final stacks would be wrong
when a call immediately pays out a winning hand. Views copy permitted fields,
hide opponents' folded cards, retain the viewer's own folded cards, and aggregate
per-pot awards per winning seat. Over-stack raises are rejected rather than
letting the library clamp them to all-in. Completed funded players no longer
carry the library's retained all-in betting status.

At each new deal, the adapter restores an in-memory public snapshot without
prior undo history. This prevents recursive history from retaining every
previous hand while preserving stacks, cards, button, and the injected RNG.
Multi-hand tests pin reachable history and compare uninterrupted continuation.
This is memory compaction, not persistent recovery.

The same step chooses the button (#43). The adapter hands the library only the
players dealt into the hand, keeping `away` players aside until the next deal,
and sets the library's button marker so that its own one-seat move puts the
button and both blinds on dealt-in players. Which seat holds the button comes
from `nextButtonSeat` in `server/src/engine/button.ts`, the one poker rule
this project owns; the library decides blinds, action order, legality and
payouts from there. `decisions.md` has the rule and the reasons.

## Current local table protocol

- Two fixed players (`dev-a` and `dev-b`) begin with 1,000 chips and 5/10 blinds.
  Their IDs do not depend on display names or seat indices. No account, password,
  settings store, or database is involved.
- A connection first identifies its fixed player ID. A second controller for
  the same ID is rejected rather than replacing the first.
- `deal` and `act` requests carry `expectedSeq` plus a positive `requestId`.
  Only a matching `replyTo` acknowledges that request. Peer updates and late
  errors cannot clear another pending submission. `TableSnapshot.seq` is the
  current game version, advanced once per accepted request; joins and rejected
  requests do not advance it. Check/apply/publish happens without an async gap.
- Only a bound player's own turn can change the hand. Decode JSON into
  allowlisted message fields and validate whole-chip amounts before the engine.
- Each snapshot explicitly reports `handStatus` as waiting, playing, or
  complete. A fold can finish a hand on its existing betting street.
- `turn` is either absent (`null`) or an acting seat plus an optional `clock`.
  The clock holds the time left when the snapshot was sent (turn time, then
  the acting player's time bank), never a time of day. The room times every
  turn and acts for a player whose time is spent (#42). A page shown again
  sends `sync { requestId }` and is answered, alone, with the current
  snapshot, so its clock is never counted from a snapshot handled late.
- Only the acting viewer gets `legalActions`. Street-total raises and stack-capped
  calls come from the engine. `preActionsEnabled` is false on the live table and
  `preAction` is null; the playground retains its advance-action controls.
- A manual deal needs two funded players who are connected and not sitting
  out; an absent player sits out as `away` (seat modes, #8). Completed hands
  remain visible until another deal, which preserves stacks and moves the button.
  A player who loses all their chips is out for the night (#10): their seat shows `status: 'out'` until the
  next deal empties it, and they watch, with `mySeat` null and a `watching` field on the `snapshot` message.
  The table is saved (#9), so restarting the
  server does not reset it. The table resets when the night ends: three hours with no deal
  or move in a hand, checked at startup, on every `hello`, before any change to the table and once a minute; every socket is then closed
  with 4410. See `docs/decisions.md` for the definition of a night.
- All-in runouts and settlement happen through the engine without artificial
  delays. Paid-out snapshots clear live bets/pots and aggregate each winner's
  awards, preventing chips from being displayed twice.
- Closing a connection releases only its controller. It does not fold a hand,
  change seats, advance the version, or reset stacks. A deliberately opened
  fresh connection identifies again and gets the current private snapshot.
  Remaining controllers get same-version presence snapshots showing the offline
  seat and its restored status on rejoin.
- Publication failures are isolated per controller after commit. An unusable
  view/socket closes; healthy peers receive the applied game revision instead of
  an error falsely claiming the accepted action failed.
- In development, browser WebSocket origins must be HTTP/HTTPS loopback
  origins, or exactly the origins listed in `ALLOWED_ORIGINS` when it is set.
  Native local tools may omit Origin. In production (`NODE_ENV=production`),
  `ALLOWED_ORIGINS` is required, matched exactly, and a connection with no
  Origin is refused. This is not authentication, since any script can send any
  Origin. A permanent server-error listener handles errors after startup.
- The server pings every connection every 25 seconds and drops one that
  misses two pings. Each ping comes with a `heartbeat` message, and a client
  that hears nothing for 60 seconds replaces its socket. A dropped client reconnects by itself with backoff and
  resumes with one `hello { token, playerId, avatar, lastSeq, buildVersion }`;
  the reply is the latest private snapshot, which replaces whatever was on
  screen, even at a lower revision after a restart. Close codes 4401
  (unauthorized), 4410 (night over) and 4426 (build version mismatch) tell the
  client to stop reconnecting; see `CLOSE_CODES` in `shared/src/messages.ts`.
- Restarting the server resumes the saved table at the saved revision (#9).
  Animation events remain a separate change.

## How a hand flows (proposed)

**The server decides everything; screens only display.** A phone never decides
what's legal or who won.

After anything changes, the server sends each player one message with:

- **Events:** what just happened, for the event player to animate, like "Sam
  raised to 60" or "flop: K♠ 7♦ 2♣".
- **Snapshot:** the whole table as that player may see it: their own cards,
  everyone else's face down, stacks and pots, whose turn it is, and their legal
  moves with the smallest and largest allowed bet.

The snapshot is what counts; events only drive animation. Messages are
numbered, so a phone that missed some (bad signal, switched apps) skips those
animations and jumps to the latest snapshot.

A hand from start to finish:

1. Once two or more players are seated, the server starts a hand. The button
   moves, blinds are posted, and cards are dealt from a securely randomized
   shuffle.
2. On your turn you send a request like "raise to 60", tagged with which turn
   it's for. The server checks it's your turn and the move is legal, then
   applies it. A late or doubled tap is ignored rather than applied to the
   wrong turn.
3. When a betting round ends, bets slide into the pot, side pots split off if
   someone is all in, and the next street is dealt.
4. If everyone left is all in, the remaining board cards come one at a time
   with longer pauses.
5. At showdown, everyone still in shows their cards. Each pot is paid out
   separately, side pots first and the main pot last. A player who wins because
   everyone folded can choose to show.
6. The result goes into the SQLite database, and the next hand starts
   after a short pause.

**The server sets the pace of big moments.** Pauses between streets and hands
happen on the server, so every screen stays in step and a turn timer only
starts once the cards have landed. Each phone handles the small animations
within a moment.

## Timers and auto-actions (proposed)

- A visible turn timer, plus a time bank for hard decisions. Built in #42
  with provisional rules; see `docs/decisions.md`.
- On timeout: check if possible, otherwise fold. Built: one missed turn sits
  the player out (provisional).
- Pre-action buttons while waiting: check/fold, check, call X, call any.
  "Call 20" clears if someone raises to 60; "call any" stays selected.
- Pacing: short pauses between streets and a slower reveal when players are all
  in. This overlaps with the animation work.

## Open questions

- Does everyone still in at showdown have to show their cards? Proposed: yes.
- Does the next hand start automatically? Proposed: yes.
- Timer and time-bank lengths, and how long to wait before sitting someone out
  (provisional answers are in `docs/decisions.md`).
- How long a disconnected player keeps their seat.
- Hosting provider. Direction: one small Node server that sleeps when unused; Cloudflare
  Durable Objects was the alternative mentioned.

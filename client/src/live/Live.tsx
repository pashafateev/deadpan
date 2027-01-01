import { normalizePlayerName, PLAYER_AVATARS, PLAYER_NAME_MAX_LENGTH } from '@deadpan/shared';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { seatModeControl } from '../table/display';
import { Table } from '../table/Table';
import { createConnection, type ConnectTarget } from './connection';
import { headerNotice, passwordPrompt, type AuthFailure } from './gateText';
import styles from './Live.module.css';

interface Props {
  connection?: ReturnType<typeof createConnection>;
  /** Loads the new build after a deploy; replaceable in tests. */
  reload?: () => void;
}

const ignore = () => {};
/** How long the seat mode button ignores taps after it changes meaning, so a double tap cannot undo itself. */
export const SEAT_MODE_TAP_GUARD_MS = 1000;
const reloadPage = () => window.location.reload();

/** A local lobby and transport toolbar around the same snapshot-driven table as the playground. */
export function Live({ connection: supplied, reload = reloadPage }: Props) {
  const [connection] = useState(() => supplied ?? createConnection({
    url: import.meta.env.VITE_SERVER_URL,
    buildVersion: import.meta.env.VITE_BUILD_VERSION,
  }));
  const state = useSyncExternalStore(connection.subscribe, connection.getState, connection.getState);
  const { snapshot, pending } = state;
  // Who this page is: read from its seat, or named by the server while it has none (out for the night, #10).
  const acceptedPlayer = snapshot && snapshot.mySeat !== null
    ? snapshot.seats[snapshot.mySeat]?.player ?? null : state.watching;
  const watching = snapshot !== null && state.watching !== null;
  // Out for the night: watching without a seat, or still in the seat they just lost everything in.
  const out = watching || (snapshot !== null && snapshot.mySeat !== null && snapshot.seats[snapshot.mySeat]?.player?.status === 'out');
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState(() => state.avatar);
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authFailure, setAuthFailure] = useState<AuthFailure | null>(null);
  const activeConnection = state.status !== 'disconnected';
  const canRequest = state.status === 'connected' && snapshot !== null && pending === null && !out;
  const target: ConnectTarget | null = normalizePlayerName(name) ? { name, avatar }
    : state.playerId ? { playerId: state.playerId, avatar } : null;
  const status = state.status === 'disconnected' ? 'Disconnected'
    : state.status === 'connecting' ? 'Connecting…'
    : state.status === 'joining' ? 'Joining…'
    : state.status === 'reconnecting' ? 'Connection lost. Reconnecting…'
    : pending ? 'Waiting for server…'
    : watching ? `Watching as ${acceptedPlayer?.name}`
    : `Connected as ${acceptedPlayer?.name}`;
  const modeControl = snapshot ? seatModeControl(snapshot) : null;
  // "Sit out" turns into "I'm back" in place when the server answers. A second tap
  // meant for the old label would send the opposite request, so taps are ignored
  // (and the button is disabled) for a moment after each flip.
  const modeRequest = modeControl?.request ?? null;
  const lastModeRequest = useRef(modeRequest);
  const modeFlippedAt = useRef(Number.NEGATIVE_INFINITY);
  const [modeSettling, setModeSettling] = useState(false);
  if (lastModeRequest.current !== modeRequest) {
    // A monotonic clock: a wall-clock change must not stretch or skip the guard.
    if (lastModeRequest.current !== null && modeRequest !== null) modeFlippedAt.current = performance.now();
    lastModeRequest.current = modeRequest;
  }
  useEffect(() => {
    const wait = modeFlippedAt.current + SEAT_MODE_TAP_GUARD_MS - performance.now();
    // Clear it here too: a timer cancelled by this effect's cleanup after the guard ran out never will.
    if (wait <= 0) {
      setModeSettling(false);
      return;
    }
    setModeSettling(true);
    const timer = setTimeout(() => setModeSettling(false), wait);
    return () => clearTimeout(timer);
  }, [modeRequest]);
  const dealLabel = snapshot?.handStatus === 'complete' ? 'Deal next hand'
    : snapshot?.handStatus === 'playing' ? 'Hand in progress' : 'Deal first hand';

  // Disconnect rather than permanently dispose: React StrictMode replays effects.
  // useSyncExternalStore handles its own subscription cleanup.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connection.disconnect();
    };
  }, [connection]);

  // Ask once whether this server wants the table password, so the header can say
  // which kind of table this is and a first visit is prompted before sitting down.
  useEffect(() => { void connection.checkGate(); }, [connection]);

  const handlePasswordSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (authBusy || password.length === 0) return;
    setAuthBusy(true);
    setAuthFailure(null);
    const result = await connection.authenticate(password);
    if (!mountedRef.current) return;
    setAuthBusy(false);
    if (!result.ok) {
      setAuthFailure(result.failure);
      return;
    }
    setPassword('');
    if (target) connection.connect(target);
  };

  /** Enter in the name field, or the button beside it. */
  const handleSitDown = (event: FormEvent) => {
    event.preventDefault();
    // With the password prompt up, the table is unlocked first; unlocking then sits this name down.
    if (activeConnection || authBusy || state.authRequired || state.stopped === 'reload' || !target) return;
    setAuthFailure(null);
    // The check at page load may have found no server; the header still wants the answer.
    void connection.checkGate();
    connection.connect(target);
  };

  const gate = {
    gate: state.gate, authRequired: state.authRequired, sessionRejected: state.sessionRejected,
    failure: state.authRequired ? authFailure : null,
  };
  const notice = headerNotice(gate);
  const prompt = passwordPrompt(gate);

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <strong>deadpan / live</strong>
          <a href="/">Playground</a>
        </div>
        {notice && <p className={styles.notice}>{notice}</p>}
        {prompt && (
          <form className={styles.gate} onSubmit={(event) => { void handlePasswordSubmit(event); }}>
            <p className={prompt.tone === 'error' ? styles.error : styles.prompt} role={prompt.tone === 'error' ? 'alert' : 'note'}>
              {prompt.text}
            </p>
            <label className={styles.player}>
              Table password
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                disabled={authBusy}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <button className={styles.deal} type="submit" disabled={authBusy || password.length === 0}>
              {authBusy ? 'Checking…' : 'Unlock'}
            </button>
          </form>
        )}
        <form className={styles.toolbar} aria-label="Sit down" onSubmit={handleSitDown}>
          <label className={styles.player}>
            Name
            <input
              type="text"
              maxLength={PLAYER_NAME_MAX_LENGTH}
              placeholder={state.playerId ? 'Saved seat (or new name)' : 'Your name'}
              value={name}
              disabled={activeConnection || authBusy}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className={styles.player}>
            Avatar
            <select
              value={avatar}
              disabled={activeConnection || authBusy}
              onChange={(event) => setAvatar(event.target.value)}
            >
              {PLAYER_AVATARS.map((choice) => (
                <option key={choice} value={choice}>{choice}</option>
              ))}
            </select>
          </label>
          {activeConnection ? (
            <button type="button" className={styles.button} onClick={() => { setAuthFailure(null); connection.disconnect(); }}>Disconnect</button>
          ) : state.stopped === 'reload' ? (
            <button type="button" className={styles.deal} onClick={reload}>Reload</button>
          ) : (
            <button
              type="submit"
              className={styles.button}
              disabled={authBusy || state.authRequired || !target}
            >
              {state.stopped ? 'Rejoin' : target && 'playerId' in target ? 'Reconnect' : 'Sit down'}
            </button>
          )}
          <button
            type="button"
            className={styles.deal}
            disabled={!canRequest || snapshot?.handStatus === 'playing'}
            onClick={() => { if (snapshot) connection.deal(snapshot.seq); }}
          >
            {dealLabel}
          </button>
          {snapshot && modeControl && (
            <button
              type="button"
              className={styles.button}
              disabled={!canRequest || modeControl.disabled || modeSettling}
              title={modeControl.hint}
              onClick={() => {
                if (performance.now() - modeFlippedAt.current < SEAT_MODE_TAP_GUARD_MS) return;
                if (modeControl.request === 'sit-out') connection.sitOut();
                else connection.sitIn();
              }}
            >
              {modeControl.label}
            </button>
          )}
        </form>
        {modeControl?.notice && <p className={styles.notice} role="note">{modeControl.notice}</p>}
        {out && state.status === 'connected' && (
          <p className={styles.notice} role="note">
            You are out of chips for tonight. You can keep watching; the next night starts with fresh stacks.
          </p>
        )}
        <div className={styles.feedback}>
          <span role="status" className={styles.status} data-status={state.status}>{status}</span>
          <span className={styles.server}>Server: <code>{connection.url}</code></span>
        </div>
        {state.stopped && (
          <p className={styles.notice} role="status">
            {state.stopped === 'night-over' ? 'The night is over. This is how the table stood. Rejoin to start a new night with fresh stacks.'
              : state.stopped === 'unreachable' ? 'Could not reach the table. Rejoin to try again.'
              : 'A new version of deadpan is available. Reload to keep playing.'}
          </p>
        )}
        {state.error && <p className={styles.error} role="alert">{state.error.message || 'The table refused that. Try again.'}</p>}
      </header>

      {snapshot ? (
        <>
          <p className={styles.view}>
            {state.status !== 'connected' ? 'Read-only view' : watching ? 'Watching' : 'View'}: {acceptedPlayer?.name} · revision {snapshot.seq}
            {' · '}{snapshot.handStatus === 'complete' ? 'Hand complete' : snapshot.handStatus === 'playing' ? 'Playing' : 'Waiting to deal'}
          </p>
          <fieldset
            className={styles.tableArea}
            disabled={!canRequest}
            aria-label="Live table controls"
            aria-busy={pending !== null}
          >
            <Table
              snapshot={snapshot}
              onAct={(action) => connection.act(action, snapshot.seq)}
              onPreAction={ignore}
            />
          </fieldset>
        </>
      ) : (
        <div className={styles.empty}>
          <h1>Sit down at the table</h1>
          <p>Enter your name, pick an avatar, and sit down. Open a second tab with another name to deal a hand.</p>
          <p>Anyone can deal once at least two players with chips are seated, connected and not sitting out. A player who is not connected when a hand is dealt sits out until they tap “I’m back”. Every turn is timed: when the turn time and then the time bank run out, the player is checked or folded and sits out. If they are still in the hand, they are checked or folded at once on every later turn, so nobody waits for them again, until they tap “I’m back”. There are no pre-actions.</p>
          <p>Losing your connection does not fold a hand. The page reconnects on its own, and the table is saved: a server restart resumes the hand where it stopped.</p>
          <p>A night starts when the first player sits down and ends after three hours with no hand dealt. Everyone starts a night with the same stack. If you lose all your chips you are out until the next night, and can keep watching.</p>
        </div>
      )}
    </main>
  );
}

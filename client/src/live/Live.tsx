import { normalizePlayerName, PLAYER_AVATARS, PLAYER_NAME_MAX_LENGTH } from '@deadpan/shared';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Table } from '../table/Table';
import { createConnection, type ConnectTarget } from './connection';
import styles from './Live.module.css';

interface Props {
  connection?: ReturnType<typeof createConnection>;
}

const ignore = () => {};

/** A local lobby and transport toolbar around the same snapshot-driven table as the playground. */
export function Live({ connection: supplied }: Props) {
  const [connection] = useState(() => supplied ?? createConnection({
    url: import.meta.env.VITE_SERVER_URL,
  }));
  const state = useSyncExternalStore(connection.subscribe, connection.getState, connection.getState);
  const { snapshot, pending } = state;
  const acceptedPlayer = snapshot && snapshot.mySeat !== null
    ? snapshot.seats[snapshot.mySeat]?.player ?? null : null;
  const [name, setName] = useState(() => acceptedPlayer?.name ?? '');
  const [avatar, setAvatar] = useState(() => state.avatar);
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const activeConnection = state.status !== 'disconnected';
  const canRequest = state.status === 'connected' && snapshot !== null && pending === null;
  const normalizedName = normalizePlayerName(name);
  const canReconnect = normalizedName === null && state.playerId !== null;
  const canConnect = normalizedName !== null || state.playerId !== null;
  const connectTarget = (): ConnectTarget | null => {
    if (normalizedName !== null) return { name, avatar };
    if (state.playerId !== null) return { playerId: state.playerId, avatar };
    return null;
  };
  const connectLabel = canReconnect || (acceptedPlayer !== null && normalizedName?.nameKey === normalizePlayerName(acceptedPlayer.name)?.nameKey)
    ? 'Reconnect'
    : 'Sit down';
  const status = state.status === 'disconnected' ? 'Disconnected'
    : state.status === 'connecting' ? 'Connecting…'
    : state.status === 'joining' ? 'Joining…'
    : pending ? 'Waiting for server…'
    : `Connected as ${acceptedPlayer?.name ?? 'Player'}`;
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

  const handlePasswordSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (authBusy || password.length === 0) return;
    setAuthBusy(true);
    setAuthError(null);
    const result = await connection.authenticate(password);
    if (!mountedRef.current) return;
    setAuthBusy(false);
    if (!result.ok) {
      setAuthError(result.message);
      return;
    }
    setPassword('');
    const target = connectTarget();
    if (target) connection.connect(target);
  };

  const gateError = state.authRequired ? authError : null;

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <strong>deadpan / live</strong>
          <a href="/">Playground</a>
        </div>
        <p className={styles.notice}>
          {state.authRequired
            ? 'Password-gated table. Enter the shared password to connect.'
            : 'Local development · Unauthenticated. Both tabs and the server must run on this computer. Not for public play.'}
        </p>
        <div className={styles.toolbar}>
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
            <button className={styles.button} onClick={() => { setAuthError(null); connection.disconnect(); }}>Disconnect</button>
          ) : (
            <button
              className={styles.button}
              disabled={authBusy || !canConnect}
              onClick={() => {
                setAuthError(null);
                const target = connectTarget();
                if (target) connection.connect(target);
              }}
            >
              {connectLabel}
            </button>
          )}
          <button
            className={styles.deal}
            disabled={!canRequest || snapshot?.handStatus === 'playing'}
            onClick={() => { if (snapshot) connection.deal(snapshot.seq); }}
          >
            {dealLabel}
          </button>
        </div>
        <div className={styles.feedback}>
          <span role="status" className={styles.status} data-status={state.status}>{status}</span>
          <span className={styles.server}>Server: <code>{connection.url}</code></span>
        </div>
        {state.error && !gateError && (
          <p className={styles.error} role="alert">
            {state.error.message} <span>({state.error.code})</span>
          </p>
        )}
        {state.authRequired && (
          <form className={styles.gate} onSubmit={(event) => { void handlePasswordSubmit(event); }}>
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
            {gateError && <p className={styles.error} role="alert">{gateError}</p>}
          </form>
        )}
      </header>

      {snapshot ? (
        <>
          <p className={styles.view}>
            {state.status === 'connected' ? 'View' : 'Read-only view'}: {acceptedPlayer?.name ?? 'Player'} · revision {snapshot.seq}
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
              onSit={ignore}
            />
          </fieldset>
        </>
      ) : (
        <div className={styles.empty}>
          <h1>Sit down at the table</h1>
          <p>Enter your name, pick an avatar, and sit down. Open a second tab with another name to deal a hand.</p>
          <p>Either player can deal once at least two connected players have chips. Hands have no time limit or pre-actions.</p>
          <p>Disconnecting does not fold a hand. Reconnect manually to continue; restarting the server resets the table.</p>
        </div>
      )}
    </main>
  );
}

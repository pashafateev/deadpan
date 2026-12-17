import { DEVELOPMENT_PLAYERS, type DevelopmentPlayerId } from '@deadpan/shared';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Table } from '../table/Table';
import { createConnection } from './connection';
import styles from './Live.module.css';

interface Props {
  connection?: ReturnType<typeof createConnection>;
}

const ignore = () => {};

/** A local transport toolbar around the same snapshot-driven table as the playground. */
export function Live({ connection: supplied }: Props) {
  const [connection] = useState(() => supplied ?? createConnection({
    url: import.meta.env.VITE_SERVER_URL,
  }));
  const state = useSyncExternalStore(connection.subscribe, connection.getState, connection.getState);
  const [playerId, setPlayerId] = useState<DevelopmentPlayerId>(
    () => state.playerId ?? DEVELOPMENT_PLAYERS[0].id,
  );
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const { snapshot, pending } = state;
  const acceptedPlayerId = snapshot && snapshot.mySeat !== null
    ? snapshot.seats[snapshot.mySeat]?.player?.id : null;
  const activeConnection = state.status !== 'disconnected';
  const canRequest = state.status === 'connected' && snapshot !== null && pending === null;
  const viewingPlayer = DEVELOPMENT_PLAYERS.find((player) => player.id === state.playerId);
  const status = state.status === 'disconnected' ? 'Disconnected'
    : state.status === 'connecting' ? 'Connecting…'
    : state.status === 'authenticating' ? 'Authenticating…'
    : state.status === 'identifying' ? 'Identifying…'
    : pending ? 'Waiting for server…'
    : `Connected as ${viewingPlayer?.name}`;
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
    connection.connect(playerId);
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
            Development player
            <select
              value={playerId}
              disabled={activeConnection || authBusy}
              onChange={(event) => setPlayerId(event.target.value as DevelopmentPlayerId)}
            >
              {DEVELOPMENT_PLAYERS.map((player) => (
                <option key={player.id} value={player.id}>{player.avatar} {player.name}</option>
              ))}
            </select>
          </label>
          {activeConnection ? (
            <button className={styles.button} onClick={() => { setAuthError(null); connection.disconnect(); }}>Disconnect</button>
          ) : (
            <button
              className={styles.button}
              disabled={authBusy}
              onClick={() => { setAuthError(null); connection.connect(playerId); }}
            >
              {acceptedPlayerId === playerId ? 'Reconnect' : 'Connect'}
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
            {state.status === 'connected' ? 'View' : 'Read-only view'}: {viewingPlayer?.name} · revision {snapshot.seq}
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
          <h1>Two tabs, one local table</h1>
          <p>Select Alex in one tab and Sam in the other, then connect both.</p>
          <p>Either player can deal once both are connected and have chips. Hands have no time limit or pre-actions.</p>
          <p>Disconnecting does not fold a hand. Reconnect manually to continue; restarting the server resets the game.</p>
        </div>
      )}
    </main>
  );
}

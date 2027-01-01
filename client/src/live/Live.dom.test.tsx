// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  AVATAR_STORAGE_KEY, createConnection, PLAYER_ID_STORAGE_KEY, SESSION_STORAGE_KEY,
} from './connection';
import { CLOSE_CODES } from '@deadpan/shared';
import { connected, FakeSocket, playing, snapshot } from './connection.test-support';
import { Live } from './Live';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** A server's `/api/session`: GET says whether a password is required, POST answers each attempt in turn. */
function sessionEndpoint(passwordRequired: boolean | 'unreachable', attempts: (() => Response)[] = []) {
  return vi.fn<typeof fetch>((_url, init) => {
    if (init?.method === 'GET') {
      return passwordRequired === 'unreachable' ? Promise.reject(new Error('offline'))
        : Promise.resolve(new Response(JSON.stringify({ passwordRequired }), { status: 200 }));
    }
    const next = attempts.shift();
    return next ? Promise.resolve(next()) : Promise.reject(new Error('offline'));
  });
}
const wrongPassword = () => new Response(JSON.stringify({ error: 'Incorrect password.' }), { status: 401 });
const session = (token: string) => () => new Response(JSON.stringify({ token }), { status: 200 });
const passwordAttempts = (fetchImpl: ReturnType<typeof sessionEndpoint>) =>
  fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => init?.body);

function page(fetchImpl: typeof fetch) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const sockets: FakeSocket[] = [];
  const connection = createConnection({
    url: 'ws://127.0.0.1:3001/ws',
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl,
  });
  const view = render(<Live connection={connection} />);
  return { sockets, connection, text: () => view.container.textContent ?? '' };
}
const typeName = (name: string) => fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } });
const typePassword = (password: string) => fireEvent.change(screen.getByLabelText('Table password'), { target: { value: password } });
/** Enter in a text field submits the form it is in; jsdom does not do that from a key event, so submit the form. */
const pressEnterIn = (label: string) => fireEvent.submit(screen.getByLabelText<HTMLInputElement>(label).form!);

// The static-markup tests cannot type or submit; these drive the real lobby/password forms and real localStorage.
test('the password form reports a wrong password, then stores the token and sends one hello message', async () => {
  const fetchImpl = sessionEndpoint('unreachable', [wrongPassword, session('fresh.token')]);
  const { sockets } = page(fetchImpl);
  typeName('Alex');
  fireEvent.click(screen.getByRole('button', { name: 'Sit down' }));
  act(() => {
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Authentication required.' });
  });

  const submit = (password: string) => {
    typePassword(password);
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
  };
  submit('wrong');
  // findByText throws on duplicates, so this also checks the error shows once.
  expect((await screen.findByText('Wrong password. Try again.')).getAttribute('role')).toBe('alert');
  expect(screen.queryByText('Enter the table password.')).toBeNull();
  expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

  submit('river');
  await waitFor(() => expect(sockets).toHaveLength(2));
  expect(passwordAttempts(fetchImpl)).toEqual([
    JSON.stringify({ password: 'wrong' }),
    JSON.stringify({ password: 'river' }),
  ]);
  expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe('fresh.token');
  act(() => sockets[1]!.open());
  expect(sockets[1]!.messages()).toEqual([
    { kind: 'hello', token: 'fresh.token', name: 'Alex', avatar: '🦊' },
  ]);
  act(() => sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() }));
  expect(localStorage.getItem(PLAYER_ID_STORAGE_KEY)).toBe('player-alex');
  expect(localStorage.getItem(AVATAR_STORAGE_KEY)).toBe('🦊');
  expect(screen.queryByLabelText('Table password')).toBeNull();
});

test('a first visit to a gated table is asked for the password before sitting down, and Enter unlocks', async () => {
  const fetchImpl = sessionEndpoint(true, [session('fresh.token')]);
  const { sockets, text } = page(fetchImpl);
  // Before the server answers, the header claims nothing.
  expect(text()).not.toMatch(/Local development|Unauthenticated|Private table/);
  expect(screen.queryByLabelText('Table password')).toBeNull();

  // A plain request, not an alert: nothing has gone wrong.
  expect((await screen.findByText('Enter the table password.')).getAttribute('role')).toBe('note');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(text()).toContain('Private table · Password protected.');
  expect(text()).not.toMatch(/Unauthenticated|expired|no longer valid|unauthorized/);

  // The name can be typed first, but sitting down waits for the password.
  typeName('Alex');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sit down' }).disabled).toBe(true);
  pressEnterIn('Name');
  expect(sockets).toHaveLength(0);

  typePassword('river');
  pressEnterIn('Table password');
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(passwordAttempts(fetchImpl)).toEqual([JSON.stringify({ password: 'river' })]);
  act(() => sockets[0]!.open());
  expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', token: 'fresh.token', name: 'Alex', avatar: '🦊' }]);
  act(() => sockets[0]!.message({ kind: 'snapshot', snapshot: snapshot() }));
  expect(screen.queryByLabelText('Table password')).toBeNull();
  expect(text()).toContain('Private table · Password protected.');
  expect(text()).not.toMatch(/Unauthenticated|Local development/);
});

test('unlocking before typing a name only unlocks; Enter in the name field then sits down', async () => {
  const { sockets } = page(sessionEndpoint(true, [session('fresh.token')]));
  await screen.findByText('Enter the table password.');
  typePassword('river');
  pressEnterIn('Table password');
  await waitFor(() => expect(screen.queryByLabelText('Table password')).toBeNull());
  expect(sockets).toHaveLength(0);
  typeName('Alex');
  pressEnterIn('Name');
  expect(sockets).toHaveLength(1);
});

test('a stored session shows no prompt until the server refuses it, and only then reads as no longer valid', async () => {
  localStorage.setItem(SESSION_STORAGE_KEY, 'rotated.token');
  const fetchImpl = sessionEndpoint(true);
  const { sockets, text } = page(fetchImpl);
  await screen.findByText('Private table · Password protected.');
  expect(screen.queryByLabelText('Table password')).toBeNull();

  typeName('Alex');
  pressEnterIn('Name');
  act(() => {
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Session expired or invalid. Enter the table password.' });
    sockets[0]!.closed(CLOSE_CODES.unauthorized);
  });
  expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', token: 'rotated.token', name: 'Alex', avatar: '🦊' }]);
  expect(screen.getByText('Your saved session is no longer valid. Enter the table password again.').getAttribute('role')).toBe('note');
  // The server's own wording and its error code stay off the page.
  expect(text()).not.toMatch(/Session expired or invalid|unauthorized|Unauthenticated/);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

  // A failed attempt says what failed; it does not repeat that the session was refused.
  typePassword('river');
  pressEnterIn('Table password');
  await screen.findByText('Could not reach the table. Check your connection and try again.');
  expect(screen.queryByText(/no longer valid/)).toBeNull();
});

test('an ungated server is local development, and Enter in the name field sits down', async () => {
  const fetchImpl = sessionEndpoint(false);
  const { sockets, text } = page(fetchImpl);
  await screen.findByText(/^Local development · Unauthenticated\./);
  expect(screen.queryByLabelText('Table password')).toBeNull();

  // Nothing to sit down as yet.
  pressEnterIn('Name');
  expect(sockets).toHaveLength(0);

  typeName('Alex');
  pressEnterIn('Name');
  expect(sockets).toHaveLength(1);
  act(() => sockets[0]!.open());
  expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', name: 'Alex', avatar: '🦊' }]);
  act(() => sockets[0]!.message({ kind: 'snapshot', snapshot: snapshot() }));
  expect(text()).toContain('Connected as Alex');
  // Connected: the name field is disabled, so Enter cannot open a second socket.
  pressEnterIn('Name');
  expect(sockets).toHaveLength(1);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('a prompt the server no longer wants goes away: Unlock against a gate that was turned off sits the player down', async () => {
  const gateOff = () => new Response(JSON.stringify({ error: 'Password gate is not enabled.' }), { status: 404 });
  const { sockets, text } = page(sessionEndpoint(true, [gateOff]));
  await screen.findByText('Enter the table password.');
  typeName('Alex');
  typePassword('river');
  pressEnterIn('Table password');
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(screen.queryByLabelText('Table password')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(text()).toContain('Local development · Unauthenticated.');
  expect(text()).not.toContain('Private table');
  act(() => sockets[0]!.open());
  expect(sockets[0]!.messages()).toEqual([{ kind: 'hello', name: 'Alex', avatar: '🦊' }]);
  expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
});

test('a gate answer that arrives after the page was told to reload does not put a password prompt above Reload', async () => {
  let answer!: (response: Response) => void;
  const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => { answer = resolve; }));
  const { sockets } = page(fetchImpl);
  typeName('Alex');
  pressEnterIn('Name');
  act(() => {
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'version-mismatch', message: 'A new version is available. Reload to continue.' });
    sockets[0]!.closed(CLOSE_CODES.versionMismatch);
  });
  screen.getByRole('button', { name: 'Reload' });
  await act(async () => {
    answer(new Response(JSON.stringify({ passwordRequired: true }), { status: 200 }));
    await Promise.resolve();
  });
  await screen.findByText('Private table · Password protected.');
  expect(screen.queryByLabelText('Table password')).toBeNull();
  screen.getByRole('button', { name: 'Reload' });
});

test('an error the server sent without words still says something', () => {
  const { connection, sockets } = connected(playing());
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  render(<Live connection={connection} />);
  act(() => { connection.act({ kind: 'fold' }, 1); });
  const requestId = sockets[0]!.messages().at(-1).requestId as number;
  act(() => sockets[0]!.message({ kind: 'error', code: 'illegal-action', message: '', replyTo: requestId }));
  expect(screen.getByRole('alert').textContent).toBe('The table refused that. Try again.');
});

test('a refused request shows its message without the error code', () => {
  const { connection, sockets } = connected(playing());
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  render(<Live connection={connection} />);
  act(() => { connection.act({ kind: 'fold' }, 1); });
  const requestId = sockets[0]!.messages().at(-1).requestId as number;
  act(() => sockets[0]!.message({ kind: 'error', code: 'not-your-turn', message: 'It is not your turn.', replyTo: requestId }));
  expect(screen.getByRole('alert').textContent).toBe('It is not your turn.');
});

test('Rejoin after night over resumes the same player, and Reload after a deploy reloads the page', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const ended = connected(playing({ seq: 3 }));
  const first = render(<Live connection={ended.connection} />);
  act(() => ended.socket.closed(CLOSE_CODES.nightOver));
  fireEvent.click(screen.getByRole('button', { name: 'Rejoin' }));
  expect(ended.sockets).toHaveLength(2);
  act(() => ended.sockets[1]!.open());
  expect(ended.sockets[1]!.messages()).toEqual([{ kind: 'hello', playerId: 'player-alex', avatar: '🦊', lastSeq: 3 }]);
  act(() => ended.sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() }));
  expect(screen.queryByRole('button', { name: 'Rejoin' })).toBeNull();
  first.unmount();

  const stale = connected(playing());
  const reload = vi.fn();
  render(<Live connection={stale.connection} reload={reload} />);
  act(() => stale.socket.closed(CLOSE_CODES.versionMismatch));
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(stale.sockets).toHaveLength(1);
});

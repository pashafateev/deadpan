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

// The static-markup tests cannot type or submit; this drives the real lobby/password forms and real localStorage.
test('the password form reports a wrong password, then stores the token and sends one hello message', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const sockets: FakeSocket[] = [];
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Incorrect password.' }), { status: 401 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'fresh.token' }), { status: 200 }));
  const connection = createConnection({
    url: 'ws://127.0.0.1:3001/ws',
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl,
  });
  render(<Live connection={connection} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Alex' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sit down' }));
  act(() => {
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Authentication required.' });
  });

  const submit = (password: string) => {
    fireEvent.change(screen.getByLabelText('Table password'), { target: { value: password } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
  };
  submit('wrong');
  // findByText throws on duplicates, so this also checks the error shows once.
  await screen.findByText('Incorrect password.');
  expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

  submit('river');
  await waitFor(() => expect(sockets).toHaveLength(2));
  expect(fetchImpl.mock.calls.map(([, init]) => init?.body)).toEqual([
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

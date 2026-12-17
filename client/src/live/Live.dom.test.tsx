// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { createConnection, SESSION_STORAGE_KEY } from './connection';
import { FakeSocket } from './connection.test-support';
import { Live } from './Live';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

// The static-markup tests cannot type or submit; this drives the real form and real localStorage.
test('the password form reports a wrong password, then stores the token and reconnects with it', async () => {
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
  act(() => {
    connection.connect('dev-a');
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
  expect(sockets[1]!.messages()).toEqual([{ kind: 'auth', token: 'fresh.token' }]);
  expect(screen.queryByLabelText('Table password')).toBeNull();
});

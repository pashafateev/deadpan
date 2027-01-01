import { CLOSE_CODES, PLAYER_AVATARS } from '@deadpan/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { createConnection } from './connection';
import { connected, FakeSocket, playing, setup, snapshot } from './connection.test-support';
import { Live } from './Live';

describe('live screen markup', () => {
  test('reads the Vite server configuration without opening a socket on render', () => {
    vi.stubEnv('VITE_SERVER_URL', 'ws://localhost:4567');
    try {
      expect(renderToStaticMarkup(<Live />)).toContain('ws://localhost:4567');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('renders lobby name input, avatar picker, and starts disconnected without a table', () => {
    const { connection, createSocket } = setup('ws://localhost:4567');
    const html = renderToStaticMarkup(<Live connection={connection} />);
    // Until the server has said whether it wants a password, the header claims neither kind of table (#36).
    expect(html).not.toContain('Local development');
    expect(html).not.toContain('Private table');
    expect(html).not.toContain('Table password');
    expect(html).toContain('ws://localhost:4567');
    expect(html).toContain('href="/"');
    expect(html).toContain('placeholder="Your name"');
    for (const avatar of PLAYER_AVATARS) {
      expect(html).toContain(`value="${avatar}"`);
    }
    expect(html).toContain('Disconnected');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Sit down<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Deal first hand<\/button>/);
    expect(html).not.toContain('<fieldset');
    expect(createSocket).not.toHaveBeenCalled();
  });

  test('keeps Sit down after the first join is refused', () => {
    const { connection, sockets } = setup();
    connection.connect({ name: 'Alex', avatar: '🦊' });
    const socket = sockets[0]!;
    socket.open();
    socket.message({ kind: 'error', code: 'player-in-use', message: 'This player is already connected.' });
    expect(connection.getState().playerId).toBeNull();
    expect(connection.getState().snapshot).toBeNull();
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('This player is already connected.');
    expect(html).toContain('>Sit down</button>');
    expect(html).not.toContain('>Reconnect</button>');
  });

  test('offers Reconnect after the player disconnects from an accepted view', () => {
    const { connection } = connected();
    connection.disconnect();
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('Read-only view');
    expect(html).toContain('>Reconnect</button>');
    expect(html).not.toContain('>Sit down</button>');
  });

  test('shows a lost connection as reconnecting, read-only, with a way to cancel', () => {
    const { connection, socket } = connected(playing());
    socket.closed(1006);
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('Connection lost. Reconnecting…');
    expect(html).toContain('data-status="reconnecting"');
    expect(html).toContain('Read-only view');
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).toContain('>Disconnect</button>');
    expect(html).not.toContain('>Reconnect</button>');
    expect(html).not.toContain('role="alert"');
    connection.dispose();
  });

  test('after the night is over, offers Rejoin instead of reconnecting', () => {
    const { connection, socket, createSocket } = connected(playing());
    socket.closed(CLOSE_CODES.nightOver);
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('The night is over.');
    expect(html).toContain('>Rejoin</button>');
    expect(html).not.toContain('>Reconnect</button>');
    expect(html).toContain('Disconnected');
    expect(html).toContain('Read-only view');
    expect(createSocket).toHaveBeenCalledTimes(1);
  });

  test('after giving up on an unreachable server, says so and offers Rejoin', () => {
    vi.useFakeTimers();
    try {
      const { connection, socket, sockets } = connected(playing());
      socket.closed();
      for (let i = 0; i < 2000 && connection.getState().status === 'reconnecting'; i++) {
        vi.advanceTimersByTime(250);
        const latest = sockets.at(-1)!;
        if (latest.close.mock.calls.length === 0) latest.fail();
      }
      const html = renderToStaticMarkup(<Live connection={connection} />);
      expect(html).toContain('Could not reach the table.');
      expect(html).toContain('>Rejoin</button>');
      expect(html).toContain('Read-only view');
    } finally {
      vi.useRealTimers();
    }
  });

  test('after a deploy, asks for a reload and offers no way to reconnect with the old page', () => {
    const { connection, socket } = connected(playing());
    socket.message({ kind: 'error', code: 'version-mismatch', message: 'A new version is available.' });
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('A new version of deadpan is available.');
    expect(html).toContain('>Reload</button>');
    expect(html).not.toContain('>Reconnect</button>');
    expect(html).not.toContain('>Rejoin</button>');
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
  });

  test('renders an untimed active snapshot with controls and an acting highlight, not a countdown', () => {
    const { connection } = connected(playing());
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('To act');
    expect(html).toContain('data-acting="true"');
    expect(html).not.toContain('<svg');
    expect(html).toMatch(/<fieldset[^>]*aria-label="Live table controls"/);
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
    expect(html).toMatch(/<select[^>]*disabled/);
    expect(html).toContain('>Fold</button>');
    expect(html).not.toContain('Act in advance');
  });

  test('uses a real disabled fieldset while pending and disconnected, preserving the displayed snapshot', () => {
    const { connection } = connected(playing());
    connection.act({ kind: 'call' }, 1);
    const pending = renderToStaticMarkup(<Live connection={connection} />);
    expect(pending).toMatch(/<fieldset[^>]*disabled=""/);
    expect(pending).toContain('Waiting for server');
    expect(pending).toContain('>Fold</button>');
    connection.disconnect();
    const disconnected = renderToStaticMarkup(<Live connection={connection} />);
    expect(disconnected).toMatch(/<fieldset[^>]*disabled=""/);
    expect(disconnected).toContain('Disconnected');
    expect(disconnected).toContain('Read-only');
    expect(disconnected).toContain('>Reconnect</button>');
    expect(disconnected).toContain('>Fold</button>');
  });

  test('hides live waiting pre-actions and completed hand betting, but offers the next deal', () => {
    const waiting = connected(playing({ turn: { seat: 1, clock: null }, legalActions: null }));
    const waitingHtml = renderToStaticMarkup(<Live connection={waiting.connection} />);
    expect(waitingHtml).not.toContain('Act in advance');
    expect(waitingHtml).not.toContain('>Fold</button>');
    const complete = connected(snapshot({ seq: 2, handStatus: 'complete' }));
    const completeHtml = renderToStaticMarkup(<Live connection={complete.connection} />);
    expect(completeHtml).not.toContain('>Fold</button>');
    expect(completeHtml).not.toContain('Act in advance');
    expect(completeHtml).toMatch(/<button[^>]*>Deal next hand<\/button>/);
    expect(completeHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>Deal next hand<\/button>/);
  });

  test('renders errors as escaped text and enables retry after a rejected request', () => {
    const { connection, socket } = connected();
    connection.deal(0);
    socket.message({ kind: 'error', code: 'cannot-deal', message: 'Need both players <not HTML>', replyTo: 1 });
    const html = renderToStaticMarkup(<Live connection={connection} />);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('<not HTML>');
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Deal first hand<\/button>/);
  });

  test('a server that lets a player in without a session is local development', () => {
    const html = renderToStaticMarkup(<Live connection={connected().connection} />);
    expect(html).toContain('Local development · Unauthenticated.');
    expect(html).not.toContain('Private table');
  });

  test('renders a password prompt when the server requires authentication and clears it after unlock', async () => {
    const sockets: FakeSocket[] = [];
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'fresh.token' }), { status: 200 }));
    const connection = createConnection({
      url: 'ws://127.0.0.1:3001/ws',
      createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
      storage: null,
      fetchImpl,
    });

    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[0]!.open();
    sockets[0]!.message({ kind: 'error', code: 'unauthorized', message: 'Authentication required.' });
    const gated = renderToStaticMarkup(<Live connection={connection} />);
    expect(gated).toContain('Private table · Password protected.');
    expect(gated).not.toContain('Unauthenticated');
    // Nothing was stored, so nothing expired: a plain request, with no error and no error code.
    expect(gated).toContain('Enter the table password.');
    expect(gated).not.toContain('role="alert"');
    expect(gated).not.toContain('unauthorized');
    expect(gated).toMatch(/<button[^>]*disabled=""[^>]*>Sit down<\/button>/);
    expect(gated).toContain('Table password');
    expect(gated).toContain('type="password"');
    expect(gated).toMatch(/<button[^>]*disabled=""[^>]*>Unlock<\/button>/);

    expect(await connection.authenticate('river')).toEqual({ ok: true });
    connection.connect({ name: 'Alex', avatar: '🦊' });
    sockets[1]!.open();
    const joining = renderToStaticMarkup(<Live connection={connection} />);
    expect(joining).toContain('Joining…');
    expect(joining).not.toContain('Table password');
    expect(joining).toMatch(/<select[^>]*disabled/);

    sockets[1]!.message({ kind: 'snapshot', snapshot: snapshot() });
    const authed = renderToStaticMarkup(<Live connection={connection} />);
    expect(authed).toContain('Connected as Alex');
    expect(authed).not.toContain('Table password');
    expect(authed).toContain('Private table · Password protected.');
    expect(authed).not.toContain('Unauthenticated');
  });
});

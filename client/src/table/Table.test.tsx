import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { makeSnapshot, type Scenario } from '../playground/mocks';
import { Table } from './Table';

const ignore = () => {};

test('a disconnected actor is visibly Offline, not hidden behind To act', () => {
  const snapshot = makeSnapshot('waiting', 2, 1);
  snapshot.turn!.clock = null;
  snapshot.seats[snapshot.turn!.seat]!.player!.status = 'disconnected';
  const html = renderToStaticMarkup(
    <Table snapshot={snapshot} onAct={ignore} onPreAction={ignore} onSit={ignore} />,
  );
  expect(html).toContain('>Offline</span>');
  expect(html).toContain('data-acting="true"');
  expect(html).not.toContain('>To act</span>');
});

test.each([2, 6, 9])('renders the timed playground and terminal controls with %i players', (count) => {
  const render = (scenario: Scenario) => renderToStaticMarkup(
    <Table
      snapshot={makeSnapshot(scenario, count, 1)}
      onAct={ignore}
      onPreAction={ignore}
      onSit={ignore}
    />,
  );

  const acting = render('my-turn');
  expect(acting).toContain('<svg');
  expect(acting).toContain('To act');
  expect(acting).toContain('>Fold</button>');
  expect(acting).not.toContain('Act in advance');

  const waiting = render('waiting');
  expect(waiting).toContain('<svg');
  expect(waiting).toContain('Act in advance');

  for (const scenario of ['all-in', 'showdown'] as const) {
    const html = render(scenario);
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('>Fold</button>');
    expect(html).not.toContain('Act in advance');
  }
});

test('the acting seat shows its time bank, and only that seat', () => {
  const html = renderToStaticMarkup(
    <Table snapshot={makeSnapshot('my-turn', 6, 1)} onAct={ignore} onPreAction={ignore} onSit={ignore} />,
  );
  expect(html.match(/role="timer"/g)).toHaveLength(1);
  expect(html).toContain('data-phase="turn"');
  expect(html).toContain('data-running="false"');
  expect(html).toContain('Bank 30s');
});

test('once the turn time is gone the ring and the label show the time bank running', () => {
  const html = renderToStaticMarkup(
    <Table snapshot={makeSnapshot('time-bank', 6, 1)} onAct={ignore} onPreAction={ignore} onSit={ignore} />,
  );
  expect(html).toContain('data-phase="bank"');
  expect(html).toContain('data-running="true"');
  expect(html).toContain('Bank 15s');
  expect(html).toContain('>Fold</button>');
});

test('a hand with nobody to act shows no ring and no time bank', () => {
  const html = renderToStaticMarkup(
    <Table snapshot={makeSnapshot('showdown', 6, 1)} onAct={ignore} onPreAction={ignore} onSit={ignore} />,
  );
  expect(html).not.toContain('role="timer"');
  expect(html).not.toContain('data-phase');
});

test('a table with no time bank shows the ring but no time bank readout', () => {
  const snapshot = makeSnapshot('my-turn', 6, 1);
  snapshot.turn!.clock = { turnTimeMs: 20_000, timeBankFullMs: 0, turnRemainingMs: 20_000, timeBankRemainingMs: 0 };
  const html = renderToStaticMarkup(<Table snapshot={snapshot} onAct={ignore} onPreAction={ignore} onSit={ignore} />);
  expect(html).toContain('data-phase="turn"');
  expect(html).not.toContain('role="timer"');
  expect(html).not.toContain('Bank');
});

import { describe, expect, test } from 'vitest';
import { headerNotice, passwordPrompt, type GateView } from './gateText';

const view = (patch: Partial<GateView> = {}): GateView => ({
  gate: 'unknown', authRequired: false, sessionRejected: false, failure: null, ...patch,
});

const LOCAL = 'Local development · Unauthenticated. Both tabs and the server must run on this computer. Not for public play.';

describe('header notice', () => {
  test('says nothing until the page knows whether the server asks for a password', () => {
    expect(headerNotice(view())).toBeNull();
  });

  test('an ungated server is local development', () => {
    expect(headerNotice(view({ gate: 'open' }))).toBe(LOCAL);
  });

  test('a gated server never claims to be unauthenticated local development', () => {
    const gated: GateView[] = [
      view({ gate: 'required', authRequired: true }),
      view({ gate: 'required', authRequired: true, sessionRejected: true }),
      view({ gate: 'required', authRequired: true, failure: 'wrong-password' }),
      view({ gate: 'required' }),
      // The prompt is showing although the check has not answered: the server refused a hello.
      view({ authRequired: true }),
    ];
    for (const state of gated) {
      expect(headerNotice(state)).not.toBeNull();
      expect(headerNotice(state)).not.toMatch(/Unauthenticated|Local development/);
    }
  });

  test('a gated server says it is private, locked or unlocked or connected', () => {
    expect(headerNotice(view({ gate: 'required', authRequired: true }))).toBe('Private table · Password protected.');
    expect(headerNotice(view({ gate: 'required' }))).toBe('Private table · Password protected.');
  });
});

describe('password prompt', () => {
  test('no prompt on an ungated server, before the page knows, or once unlocked', () => {
    expect(passwordPrompt(view({ gate: 'open' }))).toBeNull();
    expect(passwordPrompt(view())).toBeNull();
    expect(passwordPrompt(view({ gate: 'required' }))).toBeNull();
  });

  test('a first visit is asked plainly, not told something failed', () => {
    expect(passwordPrompt(view({ gate: 'required', authRequired: true }))).toEqual({
      text: 'Enter the table password.', tone: 'plain',
    });
  });

  test('only a stored session that was refused reads as expired', () => {
    expect(passwordPrompt(view({ gate: 'required', authRequired: true, sessionRejected: true }))).toEqual({
      text: 'Your saved session is no longer valid. Enter the table password again.', tone: 'plain',
    });
  });

  test('a wrong password and the other failures each get their own message, which replaces the earlier one', () => {
    const failed = (failure: GateView['failure'], sessionRejected = false) =>
      passwordPrompt(view({ gate: 'required', authRequired: true, sessionRejected, failure }));
    expect(failed('wrong-password')).toEqual({ text: 'Wrong password. Try again.', tone: 'error' });
    expect(failed('wrong-password', true)).toEqual({ text: 'Wrong password. Try again.', tone: 'error' });
    expect(failed('rate-limited')).toEqual({ text: 'Too many wrong passwords. Wait a minute, then try again.', tone: 'error' });
    expect(failed('unreachable')).toEqual({ text: 'Could not reach the table. Check your connection and try again.', tone: 'error' });
    expect(failed('failed')).toEqual({ text: 'Could not check the password. Try again.', tone: 'error' });
  });

  test('no player-facing text carries a raw error code', () => {
    const failures: GateView['failure'][] = [null, 'wrong-password', 'rate-limited', 'unreachable', 'failed'];
    for (const failure of failures) for (const sessionRejected of [false, true]) {
      const state = view({ gate: 'required', authRequired: true, sessionRejected, failure });
      expect(`${headerNotice(state)} ${passwordPrompt(state)?.text}`).not.toMatch(/unauthorized|\(|\d{3}/);
    }
  });
});

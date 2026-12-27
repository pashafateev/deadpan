import { describe, expect, test } from 'vitest';
import { isAllowedOrigin, isLocalDevelopmentOrigin, isWebOrigin } from './origin';

describe('local development WebSocket origins', () => {
  test.each([
    undefined, // Native local tools do not send browser Origin headers.
    'http://localhost:5173', 'http://localhost:5174', 'http://127.0.0.1:4173',
    'https://localhost:5173', 'http://[::1]:5173',
  ])('allows the local browser origin %s', (origin) => {
    expect(isLocalDevelopmentOrigin(origin)).toBe(true);
  });

  test.each([
    'https://evil.example', 'http://localhost.evil.example:5173', 'http://127.0.0.1.evil.example',
    'http://10.0.0.52:5174', 'null', '', 'not an origin', 'file:///tmp/table.html',
    'ws://localhost:5173', 'http://user:password@localhost:5173',
    'http://localhost:5173/path', 'http://localhost:5173?query=1', 'http://localhost:5173#fragment',
  ])('rejects foreign, opaque, or malformed origins: %s', (origin) => {
    expect(isLocalDevelopmentOrigin(origin)).toBe(false);
  });
});

describe('configured browser origins (ALLOWED_ORIGINS)', () => {
  const allowed = ['https://deadpan.example', 'http://localhost:5173'];

  test('without a list, the loopback default applies', () => {
    expect(isAllowedOrigin('http://localhost:5174', null)).toBe(true);
    expect(isAllowedOrigin('https://deadpan.example', null)).toBe(false);
  });

  test('with a list, only exact listed origins and native clients are allowed', () => {
    expect(isAllowedOrigin('https://deadpan.example', allowed)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', allowed)).toBe(true);
    expect(isAllowedOrigin(undefined, allowed)).toBe(true);
    for (const origin of ['http://localhost:5174', 'https://deadpan.example.evil', 'http://deadpan.example', 'null']) {
      expect(isAllowedOrigin(origin, allowed), origin).toBe(false);
    }
  });

  test('in production a missing Origin is refused, and listed origins stay exact', () => {
    expect(isAllowedOrigin(undefined, allowed, true)).toBe(false);
    expect(isAllowedOrigin('https://deadpan.example', allowed, true)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5174', allowed, true)).toBe(false);
  });

  test.each([
    ['https://deadpan.example', true], ['http://localhost:5173', true], ['https://deadpan.example:8443', true],
    ['https://deadpan.example/', false], ['deadpan.example', false], ['*', false], ['null', false],
    ['ws://deadpan.example', false], ['https://u@deadpan.example', false], ['https://Deadpan.example', false],
    // Capacitor's iOS shell serves the app from capacitor://localhost.
    ['capacitor://localhost', true], ['capacitor://deadpan.example', true],
    ['capacitor://localhost/', false], ['capacitor://localhost/path', false], ['capacitor://', false],
    ['capacitor:localhost', false], ['capacitor://u@localhost', false], ['capacitor://localhost?x=1', false],
    ['capacitor://Localhost', false], ['ionic://localhost', false], ['file://localhost', false],
  ] as const)('isWebOrigin(%j) is %s', (origin, expected) => {
    expect(isWebOrigin(origin)).toBe(expected);
  });
});

describe('a Capacitor origin', () => {
  test('is accepted only when ALLOWED_ORIGINS lists it, never by the loopback default', () => {
    expect(isAllowedOrigin('capacitor://localhost', null)).toBe(false);
    expect(isLocalDevelopmentOrigin('capacitor://localhost')).toBe(false);
    expect(isAllowedOrigin('capacitor://localhost', ['https://deadpan.example', 'capacitor://localhost'], true)).toBe(true);
    expect(isAllowedOrigin('capacitor://localhost', ['https://deadpan.example'], true)).toBe(false);
  });
});

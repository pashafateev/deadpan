import { describe, expect, test } from 'vitest';
import { ConfigError, parseConfig } from './config';

const defaults = { dataDir: '/repo/.data' };

describe('server config from environment variables', () => {
  test('local development needs no variables and uses loopback-safe defaults', () => {
    expect(parseConfig({}, defaults)).toEqual({
      port: 3001,
      dataDir: '/repo/.data',
      tablePassword: null,
      sessionSecret: null,
      allowedOrigins: null,
      production: false,
      host: '127.0.0.1',
      nightIdleMs: null,
    });
  });

  test('reads every supported variable', () => {
    expect(parseConfig({
      PORT: '8080',
      DATA_DIR: '/var/lib/deadpan',
      TABLE_PASSWORD: 'river',
      SESSION_SECRET: 's'.repeat(32),
      ALLOWED_ORIGINS: 'https://deadpan.example, http://localhost:5173',
      NIGHT_IDLE_SECONDS: '120',
    }, defaults)).toEqual({
      port: 8080,
      dataDir: '/var/lib/deadpan',
      tablePassword: 'river',
      sessionSecret: 's'.repeat(32),
      allowedOrigins: ['https://deadpan.example', 'http://localhost:5173'],
      production: false,
      host: '127.0.0.1',
      nightIdleMs: 120_000,
    });
  });

  describe('in production (NODE_ENV=production)', () => {
    const production = {
      NODE_ENV: 'production',
      PORT: '8080',
      DATA_DIR: '/var/lib/deadpan',
      TABLE_PASSWORD: 'river',
      SESSION_SECRET: 's'.repeat(32),
      ALLOWED_ORIGINS: 'https://deadpan.example',
    };

    test('listens on all interfaces', () => {
      expect(parseConfig(production, defaults)).toMatchObject({ production: true, host: '0.0.0.0', port: 8080 });
    });

    test.each(['development', 'test', ''])('NODE_ENV=%j is not production', (NODE_ENV) => {
      expect(parseConfig({ NODE_ENV }, defaults)).toMatchObject({ production: false, host: '127.0.0.1' });
    });

    test('reports every missing variable together, without defaults', () => {
      try {
        parseConfig({ NODE_ENV: 'production' }, defaults);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).problems).toEqual([
          'PORT is required in production.',
          'DATA_DIR is required in production.',
          'TABLE_PASSWORD is required in production.',
          'SESSION_SECRET is required in production.',
          'ALLOWED_ORIGINS is required in production.',
        ]);
      }
    });

    test.each(['PORT', 'DATA_DIR', 'TABLE_PASSWORD', 'SESSION_SECRET', 'ALLOWED_ORIGINS'])('requires %s', (name) => {
      expect(() => parseConfig({ ...production, [name]: undefined }, defaults)).toThrow(new RegExp(`${name} is required`));
    });

    test('missing variables are reported alongside other problems', () => {
      try {
        parseConfig({ ...production, TABLE_PASSWORD: undefined, SESSION_SECRET: 'short' }, defaults);
        expect.unreachable();
      } catch (error) {
        expect((error as ConfigError).problems).toHaveLength(2);
      }
    });
  });

  test('NIGHT_IDLE_SECONDS shortens a night in development only', () => {
    expect(parseConfig({}, defaults).nightIdleMs).toBeNull();
    expect(parseConfig({ NIGHT_IDLE_SECONDS: '90' }, defaults).nightIdleMs).toBe(90_000);
    for (const value of ['0', '', '1.5', '-3', 'soon', '1000000']) {
      expect(() => parseConfig({ NIGHT_IDLE_SECONDS: value }, defaults), value).toThrow(/NIGHT_IDLE_SECONDS must be a whole number of seconds/);
    }
    const production = {
      NODE_ENV: 'production', PORT: '8080', DATA_DIR: '/data', TABLE_PASSWORD: 'river',
      SESSION_SECRET: 's'.repeat(32), ALLOWED_ORIGINS: 'https://deadpan.example',
    };
    expect(parseConfig(production, defaults).nightIdleMs).toBeNull();
    expect(() => parseConfig({ ...production, NIGHT_IDLE_SECONDS: '90' }, defaults)).toThrow(/development setting/);
  });

  test('PORT 0 asks the OS for a free port', () => {
    expect(parseConfig({ PORT: '0' }, defaults).port).toBe(0);
  });

  test.each(['', 'abc', '3001.5', '-1', '65536', '1e3', ' 80'])('rejects PORT %j', (PORT) => {
    expect(() => parseConfig({ PORT }, defaults)).toThrow(ConfigError);
    expect(() => parseConfig({ PORT }, defaults)).toThrow(/PORT/);
  });

  test.each(['DATA_DIR', 'TABLE_PASSWORD', 'SESSION_SECRET', 'ALLOWED_ORIGINS'])(
    'a variable that is set but blank is an error, not a silent default: %s',
    (name) => {
      expect(() => parseConfig({ [name]: '  ' }, defaults)).toThrow(new RegExp(name));
    },
  );

  test('a short SESSION_SECRET is rejected', () => {
    expect(() => parseConfig({ TABLE_PASSWORD: 'river', SESSION_SECRET: 'short' }, defaults)).toThrow(/SESSION_SECRET.*32/);
  });

  test('in development TABLE_PASSWORD and SESSION_SECRET must be set together', () => {
    expect(() => parseConfig({ TABLE_PASSWORD: 'river' }, defaults)).toThrow(/TABLE_PASSWORD and SESSION_SECRET/);
    expect(() => parseConfig({ SESSION_SECRET: 's'.repeat(32) }, defaults)).toThrow(/TABLE_PASSWORD and SESSION_SECRET/);
  });

  test.each([
    '*',
    'deadpan.example',
    'https://deadpan.example/',
    'https://deadpan.example/path',
    'ftp://deadpan.example',
    'https://user@deadpan.example',
    'null',
    'https://ok.example,,https://also.example',
  ])('rejects ALLOWED_ORIGINS %j', (ALLOWED_ORIGINS) => {
    expect(() => parseConfig({ ALLOWED_ORIGINS }, defaults)).toThrow(/ALLOWED_ORIGINS/);
  });

  test('accepts a Capacitor app origin in ALLOWED_ORIGINS', () => {
    expect(parseConfig({ ALLOWED_ORIGINS: 'https://deadpan.example,capacitor://localhost' }, defaults).allowedOrigins)
      .toEqual(['https://deadpan.example', 'capacitor://localhost']);
  });

  test('reports every problem at once so startup fails with a full list', () => {
    try {
      parseConfig({ PORT: 'x', TABLE_PASSWORD: 'river', SESSION_SECRET: 'short' }, defaults);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems).toHaveLength(2);
    }
  });

  test('error messages never echo secret values', () => {
    expect(() => parseConfig({ SESSION_SECRET: 'hunter2' }, defaults)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') }),
    );
  });
});

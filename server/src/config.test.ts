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
    });
  });

  test('reads every supported variable', () => {
    expect(parseConfig({
      PORT: '8080',
      DATA_DIR: '/var/lib/deadpan',
      TABLE_PASSWORD: 'river',
      SESSION_SECRET: 's'.repeat(32),
      ALLOWED_ORIGINS: 'https://deadpan.example, http://localhost:5173',
    }, defaults)).toEqual({
      port: 8080,
      dataDir: '/var/lib/deadpan',
      tablePassword: 'river',
      sessionSecret: 's'.repeat(32),
      allowedOrigins: ['https://deadpan.example', 'http://localhost:5173'],
    });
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
    expect(() => parseConfig({ SESSION_SECRET: 'short' }, defaults)).toThrow(/SESSION_SECRET.*32/);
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

  test('reports every problem at once so startup fails with a full list', () => {
    try {
      parseConfig({ PORT: 'x', SESSION_SECRET: 'short' }, defaults);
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

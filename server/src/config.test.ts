import { describe, expect, test } from 'vitest';
import { loadConfig } from './config';

const PRODUCTION = {
  NODE_ENV: 'production', PORT: '8080', DATA_DIR: '/data', TABLE_PASSWORD: 'pw',
  SESSION_SECRET: 'secret', ALLOWED_ORIGINS: 'https://deadpan.fly.dev, https://poker.example',
};

describe('server configuration', () => {
  test('development defaults to loopback, port 3001, .data and the local origin check', () => {
    expect(loadConfig({})).toEqual({
      production: false, host: '127.0.0.1', port: 3001, dataDir: '.data', allowedOrigins: null,
    });
    expect(loadConfig({ PORT: '3002', DATA_DIR: 'tmp' })).toMatchObject({ port: 3002, dataDir: 'tmp' });
  });

  test('production listens publicly and parses the origin allowlist', () => {
    expect(loadConfig(PRODUCTION)).toEqual({
      production: true, host: '0.0.0.0', port: 8080, dataDir: '/data',
      allowedOrigins: ['https://deadpan.fly.dev', 'https://poker.example'],
    });
  });

  test('production lists every missing or blank required variable', () => {
    expect(() => loadConfig({ ...PRODUCTION, TABLE_PASSWORD: undefined, SESSION_SECRET: '  ' }))
      .toThrow('Missing required environment variables: TABLE_PASSWORD, SESSION_SECRET');
    expect(() => loadConfig({ NODE_ENV: 'production' }))
      .toThrow('Missing required environment variables: PORT, DATA_DIR, TABLE_PASSWORD, SESSION_SECRET, ALLOWED_ORIGINS');
  });

  test.each(['0', '65536', '80.5', 'abc', ''])('rejects the port %j', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow('PORT must be an integer between 1 and 65535.');
  });

  test.each(['https://deadpan.fly.dev/', 'deadpan.fly.dev', 'https://a.example,,'])(
    'rejects allowed origins that are not exact origins: %j',
    (origins) => {
      expect(() => loadConfig({ ...PRODUCTION, ALLOWED_ORIGINS: origins })).toThrow('ALLOWED_ORIGINS');
    },
  );
});

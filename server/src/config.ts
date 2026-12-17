import { isWebOrigin } from './origin';

export interface ServerConfig {
  /** TCP port for HTTP and WebSocket. 0 picks a free port. */
  port: number;
  /** Folder for local data (deadpan.db). */
  dataDir: string;
  /** Shared table password; required once the gate (#5) exists. */
  tablePassword: string | null;
  /** Key for signing session tokens; required once the gate (#5) exists. */
  sessionSecret: string | null;
  /** Exact browser origins allowed to open the WebSocket; null keeps the loopback default. */
  allowedOrigins: string[] | null;
  /** NODE_ENV is "production": every variable is required and nothing falls back to a default. */
  production: boolean;
  /** Interface to listen on: all of them in production, loopback only otherwise. */
  host: string;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid server configuration:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_PORT = 3001;
const MIN_SESSION_SECRET_LENGTH = 32;
const REQUIRED_IN_PRODUCTION = ['PORT', 'DATA_DIR', 'TABLE_PASSWORD', 'SESSION_SECRET', 'ALLOWED_ORIGINS'];

/**
 * Reads deployment config from environment variables. Pure: callers pass the
 * environment and machine-specific defaults. Every problem is collected so
 * startup can report them together, and secret values are never echoed.
 *
 * In development nothing is required. In production (NODE_ENV=production)
 * all of REQUIRED_IN_PRODUCTION must be set, so a deployment never silently
 * runs on a development default. A variable that is set must always be valid,
 * because a blank or malformed value is almost always a typo.
 */
export function parseConfig(
  env: Record<string, string | undefined>,
  defaults: { dataDir: string },
): ServerConfig {
  const problems: string[] = [];
  const production = env.NODE_ENV === 'production';
  if (production) {
    for (const name of REQUIRED_IN_PRODUCTION) {
      if (env[name] === undefined) problems.push(`${name} is required in production.`);
    }
  }
  const present = (name: string): string | undefined => {
    const value = env[name];
    if (value === undefined) return undefined;
    if (value.trim() === '') {
      problems.push(`${name} is set but empty. Unset it or give it a value.`);
      return undefined;
    }
    return value;
  };

  let port = DEFAULT_PORT;
  const rawPort = env.PORT;
  if (rawPort !== undefined) {
    if (/^\d{1,5}$/.test(rawPort) && Number(rawPort) <= 65535) port = Number(rawPort);
    else problems.push('PORT must be a whole number from 0 to 65535.');
  }

  const dataDir = present('DATA_DIR') ?? defaults.dataDir;
  const tablePassword = present('TABLE_PASSWORD') ?? null;

  const sessionSecret = present('SESSION_SECRET') ?? null;
  if (sessionSecret !== null && sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    problems.push(`SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters.`);
  }
  if (!production && (tablePassword !== null) !== (sessionSecret !== null)) {
    problems.push('TABLE_PASSWORD and SESSION_SECRET must be set together.');
  }

  let allowedOrigins: string[] | null = null;
  const rawOrigins = present('ALLOWED_ORIGINS');
  if (rawOrigins !== undefined) {
    const origins = rawOrigins.split(',').map((origin) => origin.trim());
    const invalid = origins.filter((origin) => !isWebOrigin(origin));
    if (invalid.length > 0) {
      problems.push('ALLOWED_ORIGINS must be a comma-separated list of origins such as '
        + `https://deadpan.example (no path, wildcard or trailing slash). Invalid: ${invalid.map((o) => JSON.stringify(o)).join(', ')}.`);
    } else {
      allowedOrigins = origins;
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    port, dataDir, tablePassword, sessionSecret, allowedOrigins, production,
    host: production ? '0.0.0.0' : '127.0.0.1',
  };
}

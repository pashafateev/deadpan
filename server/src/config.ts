export interface ServerConfig {
  production: boolean;
  host: string;
  port: number;
  dataDir: string;
  /** Exact browser origins allowed in production; null in development, where loopback origins are allowed. */
  allowedOrigins: string[] | null;
}

// TABLE_PASSWORD and SESSION_SECRET are only checked for presence until #5 reads them.
const REQUIRED_IN_PRODUCTION = ['PORT', 'DATA_DIR', 'TABLE_PASSWORD', 'SESSION_SECRET', 'ALLOWED_ORIGINS'] as const;

/** Deployment settings from the environment. Game rules are not configured here (#7). */
export function loadConfig(env: Record<string, string | undefined>): ServerConfig {
  const production = env.NODE_ENV === 'production';
  if (production) {
    const missing = REQUIRED_IN_PRODUCTION.filter((name) => !env[name]?.trim());
    if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  const port = Number(env.PORT ?? '3001');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  let allowedOrigins: string[] | null = null;
  if (production) {
    allowedOrigins = env.ALLOWED_ORIGINS!.split(',').map((origin) => origin.trim());
    for (const origin of allowedOrigins) {
      if (!URL.canParse(origin) || new URL(origin).origin !== origin) {
        throw new Error(`ALLOWED_ORIGINS entries must be exact origins like https://example.com, not ${JSON.stringify(origin)}.`);
      }
    }
  }
  return {
    production,
    host: production ? '0.0.0.0' : '127.0.0.1',
    port,
    dataDir: env.DATA_DIR ?? '.data',
    allowedOrigins,
  };
}

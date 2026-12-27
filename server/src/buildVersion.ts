import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidBuildVersion } from '@deadpan/shared';

/**
 * The version stamped into the built client (`client/dist/version.json`, written
 * by the Vite build). Null when the client is not built or the file is unusable,
 * which turns the version check off rather than locking everyone out.
 *
 * Read it at each hello, not once at startup: the static files are served as
 * they are on disk, so the version the server enforces has to follow them when
 * the client is rebuilt under a running server.
 */
export function readBuildVersion(staticDir: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(staticDir, 'version.json'), 'utf8'));
    const version = typeof parsed === 'object' && parsed !== null ? (parsed as { buildVersion?: unknown }).buildVersion : null;
    return isValidBuildVersion(version) ? version : null;
  } catch {
    return null;
  }
}

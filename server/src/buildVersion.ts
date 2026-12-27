import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The version stamped into the built client (`client/dist/version.json`, written
 * by the Vite build). Null when the client is not built or the file is unusable,
 * which turns the version check off rather than locking everyone out.
 */
export function readBuildVersion(staticDir: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(staticDir, 'version.json'), 'utf8'));
    const version = typeof parsed === 'object' && parsed !== null ? (parsed as { buildVersion?: unknown }).buildVersion : null;
    // Same bounds as the hello message's buildVersion field.
    return typeof version === 'string' && version.length > 0 && version.length <= 64 ? version : null;
  } catch {
    return null;
  }
}

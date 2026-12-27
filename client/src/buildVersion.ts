// A relative import, not '@deadpan/shared': vite.config.ts loads this file in
// plain Node, which bundles relative imports but not workspace packages.
import { isValidBuildVersion } from '../../shared/src/messages';

/**
 * The version stamped into a production build: BUILD_VERSION if set, otherwise
 * the build time. Throws on a value the server would refuse in hello, so a bad
 * BUILD_VERSION fails the build instead of shipping a client nobody can use.
 */
export function resolveBuildVersion(configured: string | undefined, now: number): string {
  const version = configured?.trim() || `b${now.toString(36)}`;
  if (!isValidBuildVersion(version)) {
    throw new Error('BUILD_VERSION must be 1 to 64 characters from A-Z, a-z, 0-9, ".", "_", "+" and "-" '
      + `(a git SHA or a tag works). Got ${JSON.stringify(version)}.`);
  }
  return version;
}

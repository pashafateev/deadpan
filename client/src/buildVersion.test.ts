import { isValidBuildVersion } from '@deadpan/shared';
import { describe, expect, test } from 'vitest';
import { resolveBuildVersion } from './buildVersion';

describe('the build version stamped into the client', () => {
  test('uses BUILD_VERSION when set, trimmed', () => {
    expect(resolveBuildVersion(' 3f9c2ab ', 0)).toBe('3f9c2ab');
    expect(resolveBuildVersion('v1.2.3-rc.1+build_7', 0)).toBe('v1.2.3-rc.1+build_7');
    expect(resolveBuildVersion('x'.repeat(64), 0)).toBe('x'.repeat(64));
  });

  test('defaults to the build time, which the server accepts', () => {
    for (const value of [undefined, '', '   ']) {
      const version = resolveBuildVersion(value, 1_800_000_000_000);
      expect(version).toBe(`b${(1_800_000_000_000).toString(36)}`);
      expect(isValidBuildVersion(version)).toBe(true);
    }
    expect(resolveBuildVersion(undefined, 1)).not.toBe(resolveBuildVersion(undefined, 2));
  });

  test('fails the build on a version the server would refuse, rather than shipping a client nobody can use', () => {
    for (const bad of ['x'.repeat(65), 'has space', 'semi;colon', 'né']) {
      expect(() => resolveBuildVersion(bad, 0), bad).toThrow(/BUILD_VERSION/);
    }
  });
});

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readBuildVersion } from './buildVersion';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function dist(content?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'deadpan-version-'));
  dirs.push(dir);
  if (content !== undefined) await writeFile(join(dir, 'version.json'), content);
  return dir;
}

describe('the built client version', () => {
  test('is read from version.json in the built client', async () => {
    expect(readBuildVersion(await dist('{"buildVersion":"b123"}\n'))).toBe('b123');
  });

  test('is absent, so the check is skipped, when the client is not built or the file is unusable', async () => {
    expect(readBuildVersion(await dist())).toBeNull();
    expect(readBuildVersion('/nonexistent/deadpan/client/dist')).toBeNull();
    for (const content of ['not json', '{}', '{"buildVersion":""}', '{"buildVersion":7}', '[]', `{"buildVersion":"${'x'.repeat(65)}"}`]) {
      expect(readBuildVersion(await dist(content)), content).toBeNull();
    }
  });
});

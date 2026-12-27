import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readBuildVersion } from './buildVersion';
import { parseClientMessage } from './protocol';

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
  test('follows the file, so a rebuild is picked up without a restart', async () => {
    const dir = await dist('{"buildVersion":"b1"}');
    expect(readBuildVersion(dir)).toBe('b1');
    await writeFile(join(dir, 'version.json'), '{"buildVersion":"b2"}');
    expect(readBuildVersion(dir)).toBe('b2');
  });

  test('accepts exactly what a hello may carry: the longest allowed version round-trips', async () => {
    const longest = 'v'.repeat(64);
    expect(readBuildVersion(await dist(JSON.stringify({ buildVersion: longest })))).toBe(longest);
    expect(parseClientMessage(JSON.stringify({ kind: 'hello', name: 'Alex', avatar: '🦊', buildVersion: longest })))
      .toMatchObject({ buildVersion: longest });
    for (const bad of ['v'.repeat(65), 'has space', 'tab\tbed', '']) {
      expect(() => parseClientMessage(JSON.stringify({ kind: 'hello', name: 'Alex', avatar: '🦊', buildVersion: bad })), bad)
        .toThrow();
    }
  });

  test('is read from version.json in the built client', async () => {
    expect(readBuildVersion(await dist('{"buildVersion":"b123"}\n'))).toBe('b123');
  });

  test('is absent, so the check is skipped, when the client is not built or the file is unusable', async () => {
    expect(readBuildVersion(await dist())).toBeNull();
    expect(readBuildVersion('/nonexistent/deadpan/client/dist')).toBeNull();
    for (const content of ['not json', '{}', '{"buildVersion":""}', '{"buildVersion":7}', '[]', '{"buildVersion":"has space"}', `{"buildVersion":"${'x'.repeat(65)}"}`]) {
      expect(readBuildVersion(await dist(content)), content).toBeNull();
    }
  });
});

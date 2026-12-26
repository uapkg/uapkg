import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { createTemporaryDirectory } from '../src/paths/TemporaryDirectory.ts';

it('creates distinct deep staging directories and returns ordinary absolute paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-temp-'));
  try {
    const parent = join(root, 'space 日本語', ...Array<string>(5).fill('a'.repeat(64)));
    await mkdir(parent, { recursive: true });
    const prefix = join(parent, '.uapkg-shard-');
    const [first, second] = await Promise.all([
      createTemporaryDirectory(prefix),
      createTemporaryDirectory(relative(process.cwd(), prefix)),
    ]);
    expect(first).not.toBe(second);
    for (const path of [first, second]) {
      expect(dirname(path)).toBe(parent);
      expect(basename(path)).toMatch(/^\.uapkg-shard-.{6}$/);
      expect((await lstat(path)).isDirectory()).toBe(true);
      expect(await readdir(path)).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

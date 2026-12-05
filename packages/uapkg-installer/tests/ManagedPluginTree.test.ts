import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { changePluginTree, packageFiles } from '../src/core/ManagedPluginTree.ts';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-tree-'));
  roots.push(root);
  const target = join(root, 'installed');
  const source = join(root, 'source');
  await mkdir(target);
  await mkdir(source);
  return { root, target, source };
}
async function put(root: string, path: string, content: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('managed file and directory transitions', () => {
  it('updates an owned file to a directory and back, preserving unrelated files', async () => {
    const { target, source } = await fixture();
    await put(target, 'Data', 'old file');
    const first = await packageFiles(target);
    await put(target, 'local.txt', 'user file');
    await put(source, 'Data/deep/asset.txt', 'new asset');
    const second = await changePluginTree(target, first, source);
    expect(await readFile(join(target, 'Data/deep/asset.txt'), 'utf8')).toBe('new asset');
    expect(await readFile(join(target, 'local.txt'), 'utf8')).toBe('user file');
    await rm(join(source, 'Data'), { recursive: true });
    await put(source, 'Data', 'new file');
    await changePluginTree(target, second, source);
    expect(await readFile(join(target, 'Data'), 'utf8')).toBe('new file');
    expect(await readFile(join(target, 'local.txt'), 'utf8')).toBe('user file');
  });

  it.each(['local file', 'empty directory', 'modified owned file'])(
    'blocks a directory-to-file change with %s',
    async (change) => {
      const { target, source } = await fixture();
      await put(target, 'Data/deep/asset.txt', 'original');
      const inventory = await packageFiles(target);
      if (change === 'local file') await put(target, 'Data/local.txt', 'user file');
      if (change === 'empty directory') await mkdir(join(target, 'Data/empty'));
      if (change === 'modified owned file') await put(target, 'Data/deep/asset.txt', 'edited');
      await put(source, 'Data', 'replacement');
      await expect(changePluginTree(target, inventory, source)).rejects.toThrow('Local files');
      expect(await readFile(join(target, 'Data/deep/asset.txt'), 'utf8')).toBe(
        change === 'modified owned file' ? 'edited' : 'original',
      );
      if (change === 'local file') expect(await readFile(join(target, 'Data/local.txt'), 'utf8')).toBe('user file');
      if (change === 'empty directory') expect(await readdir(join(target, 'Data/empty'))).toEqual([]);
    },
  );

  it('blocks a file-to-directory change when its owned file was locally edited', async () => {
    const { target, source } = await fixture();
    await put(target, 'Data', 'original');
    const inventory = await packageFiles(target);
    await put(target, 'Data', 'edited');
    await put(source, 'Data/asset.txt', 'replacement');
    await expect(changePluginTree(target, inventory, source)).rejects.toThrow('Local files');
    expect(await readFile(join(target, 'Data'), 'utf8')).toBe('edited');
  });

  it.each(['file-to-directory', 'directory-to-file'])(
    'rolls back %s if receipt persistence fails',
    async (direction) => {
      const { root, target, source } = await fixture();
      if (direction === 'file-to-directory') {
        await put(target, 'Data', 'original');
        await put(source, 'Data/deep/asset.txt', 'replacement');
      } else {
        await put(target, 'Data/deep/asset.txt', 'original');
        await put(source, 'Data', 'replacement');
      }
      const inventory = await packageFiles(target);
      await expect(
        changePluginTree(target, inventory, source, async () => {
          throw new Error('receipt failure');
        }),
      ).rejects.toThrow('receipt failure');
      expect(await packageFiles(target)).toEqual(inventory);
      expect(
        await readFile(join(target, direction === 'file-to-directory' ? 'Data' : 'Data/deep/asset.txt'), 'utf8'),
      ).toBe('original');
      expect((await readdir(root)).filter((name) => name.startsWith('.uapkg-update-'))).toEqual([]);
    },
  );

  it('preserves a local file created during failed rollback and retains the original backup', async () => {
    const { root, target, source } = await fixture();
    await put(target, 'Data', 'original');
    const inventory = await packageFiles(target);
    await put(source, 'Data/asset.txt', 'replacement');
    await expect(
      changePluginTree(target, inventory, source, async () => {
        await put(target, 'Data/local.txt', 'user file');
        throw new Error('receipt failure');
      }),
    ).rejects.toThrow('Restore local files from');
    expect(await readFile(join(target, 'Data/local.txt'), 'utf8')).toBe('user file');
    const backup = (await readdir(root)).find((name) => name.startsWith('.uapkg-update-'));
    expect(backup).toBeDefined();
    expect(await readFile(join(root, backup!, 'Data'), 'utf8')).toBe('original');
  });
});

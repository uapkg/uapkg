import { execFile, fork } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
  it.each(['file', 'directory'])('keeps a user %s created between planning and publication', async (kind) => {
    const { target, source } = await fixture();
    const path = kind === 'file' ? 'added' : 'added/mesh.cpp';
    await put(source, path, 'same contents');
    const racingEntry = join(target, 'added');
    await expect(
      changePluginTree(target, {}, source, undefined, {
        onChange: () => {
          if (kind === 'file') writeFileSync(racingEntry, 'same contents', { flag: 'wx' });
          else mkdirSync(racingEntry);
        },
      }),
    ).rejects.toThrow();
    if (kind === 'file') expect(await readFile(racingEntry, 'utf8')).toBe('same contents');
    else expect(await readdir(racingEntry)).toEqual([]);
  });

  it.each(['before-receipt', 'after-receipt', 'cross-volume-copy', 'no-hard-links'])(
    'recovers and retries a terminated process %s',
    async (boundary) => {
      const { root, target, source } = await fixture();
      await put(target, 'mesh.cpp', 'old');
      await put(source, 'mesh.cpp', 'new');
      await put(source, '.uapkg/integration.ts', 'integration');
      const fixturePath = fileURLToPath(new URL('./fixtures/interruptedPluginUpdate.mjs', import.meta.url));
      const args = ['--conditions=uapkg-source', '--experimental-strip-types'];
      const child = fork(fixturePath, [root, 'interrupt', boundary], { execArgv: args, silent: true });
      let diagnostics = '';
      child.stderr!.on('data', (chunk) => {
        diagnostics += String(chunk);
      });
      let interrupted = false;
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject);
          child.once('message', (message) => {
            interrupted = message === (boundary === 'cross-volume-copy' ? 'copy-in-progress' : 'live-files-replaced');
            child.kill('SIGKILL');
          });
          child.once('exit', () =>
            interrupted ? resolve() : reject(new Error(diagnostics || 'Child exited before updating the plugin')),
          );
        });
        if (boundary === 'cross-volume-copy') {
          expect((await readdir(target)).some((file) => file.startsWith('.uapkg-publish-'))).toBe(true);
          await expect(readFile(join(target, 'mesh.cpp'))).rejects.toMatchObject({ code: 'ENOENT' });
        } else expect(await readFile(join(target, 'mesh.cpp'), 'utf8')).toBe('new');
        await put(target, 'artist.txt', 'latest user edit');
        await promisify(execFile)(process.execPath, [...args, fixturePath, root, 'retry', boundary]);
        expect(await readFile(join(target, 'mesh.cpp'), 'utf8')).toBe('new');
        expect(await readFile(join(target, 'artist.txt'), 'utf8')).toBe('latest user edit');
        expect((await readdir(target)).sort()).toEqual(['.uapkg', 'artist.txt', 'mesh.cpp']);
        expect(await readdir(join(target, '.uapkg'))).toEqual(['integration.ts']);
        expect((await readdir(root)).sort()).toEqual(['.uapkg', 'installed', 'source']);
        expect(await readdir(join(root, '.uapkg', 'state', 'transactions'))).toEqual([]);
      } finally {
        child.kill('SIGKILL');
      }
    },
    15000,
  );

  it('can discard only overlapping edits during patch removal while preserving other changes', async () => {
    const { target, source } = await fixture();
    await put(target, 'a.cpp', 'patched');
    await put(target, 'b.cpp', 'upstream b');
    await put(target, 'only-in-patch.cpp', 'added');
    await put(source, 'a.cpp', 'upstream a');
    await put(source, 'b.cpp', 'upstream b');
    await put(source, 'deleted-by-patch.cpp', 'deleted upstream file');
    const inventory = await packageFiles(target);
    await put(target, 'a.cpp', 'local overlap');
    await put(target, 'b.cpp', 'local independent');
    await put(target, 'only-in-patch.cpp', 'edited addition');
    await put(target, 'deleted-by-patch.cpp', 'local replacement');
    await put(target, 'Intermediate/extra', 'generated');
    const dirty = await packageFiles(target);
    await expect(changePluginTree(target, inventory, source, undefined, { dryRun: true })).rejects.toMatchObject({
      paths: ['a.cpp', 'deleted-by-patch.cpp', 'only-in-patch.cpp'],
      canDiscard: true,
    });
    const force = { discardConflictingEdits: true };
    const discardedEdits: string[] = [];
    await changePluginTree(target, inventory, source, undefined, {
      ...force,
      dryRun: true,
      onDiscardEdit: (path) => discardedEdits.push(path),
    });
    expect(discardedEdits.sort()).toEqual(['a.cpp', 'deleted-by-patch.cpp', 'only-in-patch.cpp']);
    expect(await packageFiles(target)).toEqual(dirty);
    await expect(
      changePluginTree(
        target,
        inventory,
        source,
        async () => {
          throw new Error('commit failed');
        },
        force,
      ),
    ).rejects.toThrow('commit failed');
    expect(await packageFiles(target)).toEqual(dirty);
    await changePluginTree(target, inventory, source, undefined, force);
    expect(await readFile(join(target, 'a.cpp'), 'utf8')).toBe('upstream a');
    expect(await readFile(join(target, 'b.cpp'), 'utf8')).toBe('local independent');
    expect(await readFile(join(target, 'deleted-by-patch.cpp'), 'utf8')).toBe('deleted upstream file');
    await expect(readFile(join(target, 'only-in-patch.cpp'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(target, 'Intermediate/extra'), 'utf8')).toBe('generated');
  });

  it('reuses already reverted files and keeps a directory that replaced a patched file, even with force', async () => {
    const { target, source } = await fixture();
    await put(target, 'already.cpp', 'patched');
    await put(target, 'changed.cpp', 'patched');
    const inventory = await packageFiles(target);
    await put(source, 'already.cpp', 'release');
    await put(source, 'changed.cpp', 'release');
    await put(target, 'already.cpp', 'release');
    await rm(join(target, 'changed.cpp'));
    await put(target, 'changed.cpp/other.txt', 'unrelated');
    await expect(
      changePluginTree(target, inventory, source, undefined, { discardConflictingEdits: true }),
    ).rejects.toMatchObject({ paths: ['changed.cpp'], canDiscard: false });
    expect(await readFile(join(target, 'changed.cpp/other.txt'), 'utf8')).toBe('unrelated');
    await rm(join(target, 'changed.cpp'), { recursive: true });
    await put(target, 'changed.cpp', 'patched');
    await changePluginTree(target, inventory, source, undefined, { discardConflictingEdits: false });
    expect(await packageFiles(target)).toEqual(await packageFiles(source));
  });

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
    const transactions = join(root, '.uapkg', 'state', 'transactions');
    const backup = (await readdir(transactions)).find((name) => name.startsWith('plugin-'));
    expect(backup).toBeDefined();
    expect(await readFile(join(transactions, backup!, 'original', 'Data'), 'utf8')).toBe('original');
  });
});

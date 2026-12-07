import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { PackageNameSchema } from '@uapkg/common-schema';
import { patchHash, serializePluginPatch } from '@uapkg/package-manifest';
import { LockfileSchema, ProjectManifestSchema } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { removeSavedPatch } from '../../src/commands/RemoveSavedPatch.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it.each(['uninstalled', 'linked'])('removes an unused patch from a %s project without a lockfile', async (state) => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-missing-lock-'));
  dirs.push(cwd);
  const sibling = join(cwd, 'dev');
  const path = join(cwd, 'Plugins', 'Mesh');
  const manifest = ProjectManifestSchema.parse({
    kind: 'project',
    name: 'sample',
    version: '1.0.0',
    dependencies: { mesh: { version: '2.0.0', path: 'Plugins/Mesh' } },
    ...(state === 'linked' ? { overrides: { mesh: { local: 'dev' } } } : {}),
    patchedDependencies: { 'mesh@1.0.0': 'old.patch', ...(state === 'linked' && { 'mesh@1.1.0': 'dev/inside.patch' }) },
  });
  const text = JSON.stringify(manifest);
  await writeFile(join(cwd, 'uapkg.json'), text);
  await writeFile(
    join(cwd, 'old.patch'),
    serializePluginPatch({ name: 'mesh', version: '1.0.0', integrity: patchHash('1'), registryId: '1'.repeat(64) }, []),
  );
  if (state === 'linked') {
    await mkdir(sibling);
    await writeFile(join(sibling, 'asset.txt'), 'only copy');
    await writeFile(
      join(sibling, 'inside.patch'),
      serializePluginPatch(
        { name: 'mesh', version: '1.1.0', integrity: patchHash('2'), registryId: '1'.repeat(64) },
        [],
      ),
    );
    await mkdir(join(cwd, 'Plugins'));
    await symlink(sibling, path, process.platform === 'win32' ? 'junction' : 'dir');
  }
  const result = await removeSavedPatch(
    { cwd } as CompositionRoot,
    PackageNameSchema.parse('mesh'),
    manifest,
    null,
    text,
    null,
  );
  expect(result).toMatchObject({ removed: true, files: ['old.patch'], linked: state === 'linked' });
  expect(JSON.parse(await readFile(join(cwd, 'uapkg.json'), 'utf8')).patchedDependencies).toBeUndefined();
  await expect(readFile(join(cwd, 'uapkg.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  if (state === 'linked') {
    expect(await realpath(path)).toBe(await realpath(sibling));
    expect(await readFile(join(sibling, 'asset.txt'), 'utf8')).toBe('only copy');
    expect(await readFile(join(sibling, 'inside.patch'), 'utf8')).toContain('uapkg-patch-v1');
  }
});

it('removes stale declarations for an absent package and keeps shared and unrelated files', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-patch-remove-'));
  dirs.push(cwd);
  await mkdir(join(cwd, 'fixes'));
  const original = JSON.stringify({
    kind: 'project',
    name: 'sample',
    version: '1.0.0',
    patchedDependencies: {
      'mesh@1.0.0': 'fixes/old.patch',
      'mesh@1.1.0': 'fixes/shared.patch',
      'other@1.0.0': 'fixes/shared.patch',
      'mesh@1.2.0': 'fixes/absent.patch',
      'mesh@1.3.0': 'fixes/notes.patch',
    },
  });
  const contents = serializePluginPatch(
    { name: 'mesh', version: '1.0.0', integrity: patchHash('revision'), registryId: '1'.repeat(64) },
    [],
  );
  await writeFile(join(cwd, 'fixes/old.patch'), contents);
  await writeFile(join(cwd, 'fixes/shared.patch'), 'shared');
  await writeFile(join(cwd, 'fixes/notes.patch'), 'project notes');
  const lockText = '{"lockfileVersion":1,"packages":{}}\n';
  await writeFile(join(cwd, 'uapkg.lock'), lockText);
  await writeFile(join(cwd, 'uapkg.json'), original);
  const root = { cwd } as CompositionRoot;
  const run = async (dryRun = false) => {
    const raw = await readFile(join(cwd, 'uapkg.json'), 'utf8');
    return removeSavedPatch(
      root,
      PackageNameSchema.parse('mesh'),
      ProjectManifestSchema.parse(JSON.parse(raw)),
      LockfileSchema.parse(JSON.parse(lockText)),
      raw,
      lockText,
      dryRun,
    );
  };
  expect(await run(true)).toMatchObject({ removed: false, files: ['fixes/old.patch'] });
  expect(await readFile(join(cwd, 'uapkg.json'), 'utf8')).toBe(original);
  expect(await readFile(join(cwd, 'fixes/old.patch'), 'utf8')).toBe(contents);
  expect(await run()).toMatchObject({
    removed: true,
    files: ['fixes/old.patch'],
    kept: expect.arrayContaining([
      expect.stringContaining('fixes/shared.patch'),
      expect.stringContaining('fixes/notes.patch'),
    ]),
  });
  expect(await readFile(join(cwd, 'uapkg.lock'), 'utf8')).toBe(lockText);
  await expect(readFile(join(cwd, 'fixes/old.patch'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(cwd, 'fixes/shared.patch'), 'utf8')).toBe('shared');
  expect(await readFile(join(cwd, 'fixes/notes.patch'), 'utf8')).toBe('project notes');
  expect(JSON.parse(await readFile(join(cwd, 'uapkg.json'), 'utf8')).patchedDependencies).toEqual({
    'other@1.0.0': 'fixes/shared.patch',
  });
  expect(await run()).toMatchObject({ removed: false });
});

it.each(['no lock', 'linked with a lock'])('recognizes an uppercase Git selector with %s', async (state) => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-git-patch-remove-'));
  dirs.push(cwd);
  const commit = 'af03'.repeat(10);
  const git = { url: 'https://example.com/mesh.git', commit };
  const integrity = patchHash('mesh');
  const contents = serializePluginPatch({ name: 'mesh', version: '1.0.0', integrity, git }, []);
  const manifest = ProjectManifestSchema.parse({
    kind: 'project',
    name: 'sample',
    version: '1.0.0',
    overrides: { mesh: { local: 'dev' } },
    patchedDependencies: { ['mesh@' + commit.toUpperCase()]: 'Mesh.patch' },
  });
  const manifestText = JSON.stringify(manifest);
  await writeFile(join(cwd, 'uapkg.json'), manifestText);
  await writeFile(join(cwd, 'Mesh.patch'), contents);
  let lock = null;
  let lockText = null;
  if (state === 'linked with a lock') {
    await mkdir(join(cwd, 'Plugins'));
    await mkdir(join(cwd, 'dev'));
    await symlink(join(cwd, 'dev'), join(cwd, 'Plugins/mesh'), process.platform === 'win32' ? 'junction' : 'dir');
    lock = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        mesh: {
          registry: 'default',
          version: '1.0.0',
          integrity,
          git: { ...git, descriptor: 'Mesh' },
          patch: {
            path: process.platform === 'win32' ? 'mesh.patch' : 'Mesh.patch',
            digest: patchHash(contents),
            binaryDigests: {},
          },
        },
      },
    });
    lockText = JSON.stringify(lock);
    await writeFile(join(cwd, 'uapkg.lock'), lockText);
  }
  const result = await removeSavedPatch(
    { cwd } as CompositionRoot,
    PackageNameSchema.parse('mesh'),
    manifest,
    lock,
    manifestText,
    lockText,
  );
  expect(result).toHaveProperty('files.length', 1);
  await expect(readFile(join(cwd, 'Mesh.patch'))).rejects.toMatchObject({ code: 'ENOENT' });
});

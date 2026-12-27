import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { stableStringify } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { parsePluginPatch, patchHash, serializePluginPatch } from '@uapkg/package-manifest';
import type { PatchSelection } from '@uapkg/installer';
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
    ...(state === 'linked' ? { overrides: { mesh: { link: 'dev' } } } : {}),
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
    overrides: { mesh: { link: 'dev' } },
    patchedDependencies: { ['mesh@' + commit.toUpperCase()]: 'Mesh.patch' },
  });
  const manifestText = JSON.stringify(manifest);
  await writeFile(join(cwd, 'uapkg.json'), manifestText);
  await writeFile(join(cwd, 'Mesh.patch'), contents);
  let lock = null;
  let lockText = null;
  if (state === 'linked with a lock') {
    await mkdir(join(cwd, 'Plugins', 'uapkg'), { recursive: true });
    await mkdir(join(cwd, 'dev'));
    await symlink(join(cwd, 'dev'), join(cwd, 'Plugins/uapkg/mesh'), process.platform === 'win32' ? 'junction' : 'dir');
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

it.each(['registry', 'git'])(
  'removes selected entries from a suspended %s patch without touching the link',
  async (source) => {
    const cwd = await mkdtemp(join(tmpdir(), 'uapkg-scoped-removal-'));
    dirs.push(cwd);
    const name = PackageNameSchema.parse('mesh');
    const commit = 'a'.repeat(40);
    const git = { url: 'https://example.com/mesh.git', commit };
    const subject = source === 'git' ? { git } : { registryId: '1'.repeat(64) };
    const base = { name, version: '1.0.0', integrity: patchHash('archive'), ...subject };
    const onlyInPatch = ['Content/Preview.uasset', 'Content/Keep.uasset'];
    const added = onlyInPatch.map((path) => {
      const data = Buffer.from(path);
      return { path, before: null, after: patchHash(data), binary: true, body: data.toString('base64') + '\n' };
    });
    const saved = serializePluginPatch(base, added);
    const manifestText = JSON.stringify({
      kind: 'project',
      name: 'sample',
      version: '1.0.0',
      overrides: { mesh: { link: 'dev' } },
      patchedDependencies: { ['mesh@' + (source === 'git' ? commit : base.version)]: 'Mesh.patch' },
    });
    const lockText = JSON.stringify({
      lockfileVersion: 3,
      extra: ['z', 'a'],
      packages: {
        mesh: {
          registry: 'default',
          version: base.version,
          integrity: base.integrity,
          ...(source === 'git' && { git: { ...git, descriptor: 'Mesh' } }),
          patch: {
            path: 'Mesh.patch',
            digest: patchHash(saved),
            binaryDigests: parsePluginPatch(saved).binaryDigests,
            ...(source === 'registry' && { registryId: '1'.repeat(64) }),
          },
        },
      },
    });
    await mkdir(join(cwd, 'Plugins', 'uapkg'), { recursive: true });
    await mkdir(join(cwd, 'dev', 'Content'), { recursive: true });
    const siblingFile = join(cwd, 'dev', onlyInPatch[0]!);
    await writeFile(siblingFile, 'personal edit');
    await symlink(
      join(cwd, 'dev'),
      join(cwd, 'Plugins', 'uapkg', 'mesh'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const patch = join(cwd, 'Mesh.patch');
    await writeFile(patch, saved);
    await writeFile(join(cwd, 'uapkg.json'), manifestText);
    await writeFile(join(cwd, 'uapkg.lock'), lockText);
    const run = async (selection: PatchSelection, dryRun = false) => {
      const manifest = await readFile(join(cwd, 'uapkg.json'), 'utf8');
      const lock = await readFile(join(cwd, 'uapkg.lock'), 'utf8');
      return removeSavedPatch(
        { cwd } as CompositionRoot,
        name,
        ProjectManifestSchema.parse(JSON.parse(manifest)),
        LockfileSchema.parse(JSON.parse(lock)),
        manifest,
        lock,
        dryRun,
        selection,
      );
    };
    const selection = { include: ['Content\\**\\*.uasset'], exclude: ['**/Keep.uasset'] };
    const expected = {
      removedPaths: [onlyInPatch[0]],
      remainingPaths: [onlyInPatch[1]],
      linked: true,
      installedChanges: [],
    };
    expect(await run(selection, true)).toMatchObject({ ...expected, removed: false });
    expect(await readFile(patch, 'utf8')).toBe(saved);
    expect(await readFile(join(cwd, 'uapkg.lock'), 'utf8')).toBe(lockText);
    expect(await run(selection)).toMatchObject({ ...expected, removed: true });
    const updated = await readFile(patch, 'utf8');
    expect(parsePluginPatch(updated).files).toEqual([added[1]]);
    const updatedText = await readFile(join(cwd, 'uapkg.lock'), 'utf8');
    const updatedLock = JSON.parse(updatedText);
    expect(updatedLock.extra).toEqual(['z', 'a']);
    expect(updatedText).toBe(stableStringify(updatedLock, 2) + '\n');
    expect(updatedLock.packages.mesh.patch).toMatchObject({
      digest: patchHash(updated),
      binaryDigests: parsePluginPatch(updated).binaryDigests,
    });
    expect(await readFile(join(cwd, 'uapkg.json'), 'utf8')).toBe(manifestText);
    expect(await run({ include: ['**/*.cpp'] })).toMatchObject({
      removed: false,
      unmatchedFilters: [{ option: 'include', path: '**/*.cpp' }],
    });
    await expect(run({ include: ['Source/Missing.cpp'] })).rejects.toThrow('uapkg patch show mesh');
    expect(await run({ include: ['Content'] })).toMatchObject({
      files: ['Mesh.patch'],
      removedPaths: [onlyInPatch[1]],
      remainingPaths: [],
    });
    await expect(readFile(patch)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(cwd, 'uapkg.json'), 'utf8')).patchedDependencies).toBeUndefined();
    expect(JSON.parse(await readFile(join(cwd, 'uapkg.lock'), 'utf8')).packages.mesh.patch).toBeUndefined();
    expect(await readFile(siblingFile, 'utf8')).toBe('personal edit');
  },
);

it('keeps a patch usable when an upstream file became a folder', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-patch-file-to-folder-'));
  dirs.push(cwd);
  const name = PackageNameSchema.parse('mesh');
  const original = Buffer.from('original');
  const child = Buffer.from('replacement');
  const saved = serializePluginPatch(
    { name, version: '1.0.0', integrity: patchHash('archive'), registryId: '1'.repeat(64) },
    [
      { path: 'Resources/Preview', before: patchHash(original), after: null, binary: true, body: '' },
      {
        path: 'Resources/Preview/new',
        before: null,
        after: patchHash(child),
        binary: true,
        body: child.toString('base64') + '\n',
      },
    ],
  );
  const manifest = ProjectManifestSchema.parse({
    kind: 'project',
    name: 'project',
    version: '1.0.0',
    patchedDependencies: { 'mesh@1.0.0': 'mesh.patch' },
  });
  const manifestText = JSON.stringify(manifest);
  await writeFile(join(cwd, 'mesh.patch'), saved);
  await writeFile(join(cwd, 'uapkg.json'), manifestText);
  await expect(
    removeSavedPatch({ cwd } as CompositionRoot, name, manifest, null, manifestText, null, false, {
      include: ['Resources/Preview'],
      exclude: ['Resources/Preview/new'],
    }),
  ).rejects.toThrow('both a file and a folder');
  expect(await readFile(join(cwd, 'mesh.patch'), 'utf8')).toBe(saved);
  expect(await readFile(join(cwd, 'uapkg.json'), 'utf8')).toBe(manifestText);
});

it.each([
  ['current.patch', 'old.patch'],
  ['current.patch', undefined],
  [undefined, 'old.patch'],
])('protects scoped removal when the manifest uses %s and the lock uses %s', async (declared, installed) => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-divergent-patches-'));
  dirs.push(cwd);
  const name = PackageNameSchema.parse('mesh');
  const base = { name, version: '1.0.0', integrity: patchHash('archive'), registryId: '1'.repeat(64) };
  const saved = serializePluginPatch(base, [
    { path: 'Source/mesh.cpp', before: null, after: patchHash(''), binary: true, body: '\n' },
  ]);
  const manifest = ProjectManifestSchema.parse({
    kind: 'project',
    name: 'project',
    version: '1.0.0',
    ...(declared && { patchedDependencies: { 'mesh@1.0.0': declared } }),
  });
  const lock = LockfileSchema.parse({
    lockfileVersion: installed ? 3 : 1,
    packages: {
      mesh: {
        registry: 'default',
        version: base.version,
        integrity: base.integrity,
        ...(installed && {
          patch: {
            path: installed,
            digest: patchHash(saved),
            registryId: base.registryId,
            binaryDigests: parsePluginPatch(saved).binaryDigests,
          },
        }),
      },
    },
  });
  const manifestText = JSON.stringify(manifest);
  const lockText = JSON.stringify(lock);
  const originals = Object.entries({
    'uapkg.json': manifestText,
    'uapkg.lock': lockText,
    'current.patch': saved,
    'old.patch': saved,
  });
  for (const [path, text] of originals) await writeFile(join(cwd, path), text);
  await expect(
    removeSavedPatch({ cwd } as CompositionRoot, name, manifest, lock, manifestText, lockText, false, {
      include: ['Source'],
    }),
  ).rejects.toThrow('uapkg install');
  for (const [path, text] of originals) expect(await readFile(join(cwd, path), 'utf8')).toBe(text);
});

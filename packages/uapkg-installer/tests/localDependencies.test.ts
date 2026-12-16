import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installedReceiptPath } from '@uapkg/common';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import { assertProjectPatchLocation, readLocalPackage } from '@uapkg/package-manifest';
import { LockfileSchema, ProjectManifestSchema, type Lockfile } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { Installer } from '../src/core/Installer.ts';
import { LocalPluginLinks } from '../src/core/LocalPluginLinks.ts';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';
import { packageFiles } from '../src/core/ManagedPluginTree.ts';
import { workspaceInstallEntry } from '../src/core/WorkspaceInstallPath.ts';

const empty = LockfileSchema.parse({ lockfileVersion: 1, packages: {} });
const game = { kind: 'project', name: 'game', version: '1.0.0' };
const manifest = (dependencies: Record<string, unknown> = {}) => ProjectManifestSchema.parse({ ...game, dependencies });
const mesh = PackageNameSchema.parse('mesh');
const location = 'Plugins/uapkg/mesh';
const getOrCreateRegistry = vi.fn(() => {
  throw new Error('Unexpected registry access for a local plugin');
});
const installer = new Installer({
  registryCore: { getOrCreateRegistry } as unknown as RegistryCore,
  config: { get: () => undefined } as unknown as ConstructorParameters<typeof Installer>[0]['config'],
});
let base: string, workspace: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'uapkg-local-dependency-'));
  workspace = join(base, 'game');
  await mkdir(workspace);
});
afterEach(async () => {
  expect(getOrCreateRegistry).not.toHaveBeenCalled();
  await rm(base, { recursive: true, force: true });
});

async function plugin(directory: string, name = 'mesh', descriptor = 'Mesh', dependencies?: Record<string, string>) {
  const source = resolve(workspace, directory);
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name, version: '1.2.0', dependencies }));
  await writeFile(join(source, descriptor + '.uplugin'), '{}');
  await writeFile(join(source, 'user.cpp'), 'edited locally');
  const { local, integrity } = await readLocalPackage(workspace, directory, name, 'plugin');
  return { version: '1.2.0', registry: 'default', local, integrity };
}

function lock(packages: Record<string, unknown>) {
  return LockfileSchema.parse({ lockfileVersion: 4, packages });
}

function remove(previous: Lockfile | null) {
  return installer.execute(empty, previous, { manifestRoot: workspace, manifest: manifest(), force: true });
}

it('uses a visible checkout in place, admits its declared children, and never treats either as a release', async () => {
  const local = 'Plugins/Gameplay/Inventory';
  const child = await plugin('../checkout', 'items', 'Items');
  const parent = await plugin(local, 'mesh', 'Mesh', { items: 'local:../../../../checkout' });
  const graph = lock({ mesh: { ...parent, dependencies: { items: '1.2.0' } }, items: child });
  const options = {
    manifestRoot: workspace,
    manifest: manifest({ mesh: 'local:./' + local }),
    rootDependencies: ['mesh'],
  };
  const first = await installer.execute(graph, null, options);
  expect(first).toMatchObject({
    ok: true,
    value: {
      installed: ['mesh', 'items'],
      localSources: expect.arrayContaining([
        await realpath(join(workspace, local)),
        await realpath(join(base, 'checkout')),
      ]),
      failed: [],
      verifiedReleases: [],
      linkedPlugins: [
        {
          packageName: 'mesh',
          descriptor: 'Mesh',
          installedPath: await realpath(join(workspace, local)),
          registryId: 'local',
        },
        { packageName: 'items', descriptor: 'Items', installedPath: join(workspace, 'Plugins/uapkg/items') },
      ],
    },
  });
  expect(existsSync(join(workspace, location))).toBe(false);
  expect(existsSync(installedReceiptPath(workspace, 'mesh'))).toBe(false);
  await writeFile(join(workspace, local, 'user.cpp'), 'new edit');
  const again = await installer.execute(graph, graph, { ...options, frozen: true });
  expect(again).toMatchObject({ ok: true, value: { plan: { summary: { unchanged: 2 } }, failed: [] } });
  expect(await remove(graph)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await readFile(join(workspace, local, 'user.cpp'), 'utf8')).toBe('new edit');
  expect(existsSync(join(workspace, 'Plugins/uapkg/items'))).toBe(false);
  expect(await readFile(join(base, 'checkout/user.cpp'), 'utf8')).toBe('edited locally');
});

it('leaves an explicitly declared, already visible symlink in place without adopting its ownership', async () => {
  const entry = await plugin('../external');
  const alias = join(workspace, 'Plugins/Mesh');
  await mkdir(join(workspace, 'Plugins'));
  await symlink(join(base, 'external'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const original = await entryIdentity(alias);
  const graph = lock({ mesh: entry });
  const result = await installer.execute(graph, null, {
    manifestRoot: workspace,
    manifest: manifest({ mesh: 'local:./Plugins/Mesh' }),
  });
  expect(result).toMatchObject({
    ok: true,
    value: { linkedPlugins: [{ installedPath: join(await realpath(workspace), 'Plugins/Mesh') }], failed: [] },
  });
  expect(existsSync(join(workspace, location))).toBe(false);
  expect(await remove(graph)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await entryIdentity(alias)).toBe(original);
});

it('rejects a local descriptor that would shadow the generated shard build rules at a different path', async () => {
  const entry = await plugin('Plugins/Owned', 'mesh', 'UapkgShardRules');
  const id = 'e'.repeat(64);
  const graph = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: { mesh: entry },
    rootShards: { common: id },
    shards: { [id]: { ...entry, name: 'common', local: undefined } },
  });
  const result = await installer.execute(graph, null, {
    manifestRoot: workspace,
    manifest: manifest({ mesh: 'local:Plugins/Owned' }),
  });
  expect(result).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining('UapkgShardRules') }] });
  expect(existsSync(join(workspace, 'Plugins/uapkg'))).toBe(false);
});

it('does not create a duplicate plugin when an external folder is already in AdditionalPluginDirectories', async () => {
  const entry = await plugin('../Shared/Mesh');
  await writeFile(join(workspace, 'Game.uproject'), JSON.stringify({ AdditionalPluginDirectories: ['../Shared'] }));
  const result = await installer.execute(lock({ mesh: entry }), null, {
    manifestRoot: workspace,
    manifest: manifest({ mesh: 'local:../Shared/Mesh' }),
  });
  expect(result).toMatchObject({
    ok: true,
    value: { linkedPlugins: [{ installedPath: await realpath(join(base, 'Shared/Mesh')) }] },
  });
  expect(existsSync(join(workspace, 'Plugins'))).toBe(false);
});

it('mounts external sources at the configured path, respects dry runs, and never edits a moved checkout', async () => {
  const entry = await plugin('../external');
  const graph = lock({ mesh: entry });
  const path = 'Plugins/Custom/Mesh';
  const target = join(workspace, path);
  const options = { manifestRoot: workspace, manifest: manifest({ mesh: { local: '../external', path } }) };
  const preview = await installer.execute(graph, null, { ...options, dryRun: true });
  expect(preview).toMatchObject({
    ok: true,
    value: { plan: { actions: [{ type: 'add', packageName: 'mesh', local: '../external', path }] } },
  });
  expect(existsSync(join(workspace, '.uapkg'))).toBe(false);
  expect(existsSync(target)).toBe(false);
  expect(await installer.execute(graph, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
  expect((await lstat(target)).isSymbolicLink()).toBe(true);
  const id = await entryIdentity(target);
  expect(await installer.execute(graph, graph, { ...options, frozen: true })).toMatchObject({
    ok: true,
    value: { failed: [] },
  });
  expect(await entryIdentity(target)).toBe(id);
  await rename(join(base, 'external'), join(base, 'moved'));
  expect(await remove(null)).toMatchObject({ ok: true, value: { outcomes: [{ status: 'removed' }] } });
  expect(await entryIdentity(target)).toBeUndefined();
  expect(await readFile(join(base, 'moved/user.cpp'), 'utf8')).toBe('edited locally');
});

it('switches between checkouts and then in place without managing their files', async () => {
  const a = lock({ mesh: await plugin('../a') });
  const b = lock({ mesh: await plugin('../b') });
  const c = lock({ mesh: await plugin('Plugins/Owned') });
  const install = (graph: Lockfile, prev: Lockfile | null) =>
    installer.execute(graph, prev, {
      manifestRoot: workspace,
      manifest: manifest({ mesh: 'local:' + graph.packages[mesh].local }),
    });
  expect(await install(a, null)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await install(b, a)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await realpath(join(workspace, location))).toBe(await realpath(join(base, 'b')));
  expect(await install(c, b)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(existsSync(join(workspace, location))).toBe(false);
  for (const source of ['../a', '../b', 'Plugins/Owned'])
    expect(await readFile(resolve(workspace, source, 'user.cpp'), 'utf8')).toBe('edited locally');
});

it('restores only a verified external mount receipt after losing state, including frozen installs', async () => {
  const graph = lock({ mesh: await plugin('../external') });
  const path = 'Plugins/Gameplay/Custom/Mesh';
  const options = { manifestRoot: workspace, manifest: manifest({ mesh: { local: '../external', path } }) };
  const target = join(workspace, path);
  const state = join(workspace, '.uapkg/state');
  expect(await installer.execute(graph, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
  const identity = await entryIdentity(target);
  await rm(state, { recursive: true });
  const preview = await installer.execute(graph, graph, { ...options, dryRun: true });
  expect(preview).toMatchObject({
    ok: true,
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'PLUGIN_MOUNT_RECOVERY' })]),
  });
  expect(existsSync(state)).toBe(false);
  expect(await installer.execute(graph, graph, { ...options, frozen: true })).toMatchObject({
    ok: true,
    value: { failed: [] },
  });
  expect(await entryIdentity(target)).toBe(identity);
  expect(existsSync(join(state, 'mounts'))).toBe(true);
  expect(await remove(graph)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await entryIdentity(target)).toBeUndefined();
  expect(await readFile(join(base, 'external/user.cpp'), 'utf8')).toBe('edited locally');
});

it('refuses to take ownership of an indirect link even when it resolves to the correct checkout', async () => {
  const graph = lock({ mesh: await plugin('../external') });
  const options = { manifestRoot: workspace, manifest: manifest({ mesh: 'local:../external' }), force: true };
  const target = join(workspace, location);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(join(workspace, 'Plugins/uapkg'), { recursive: true });
  await symlink(join(base, 'external'), join(base, 'via'), type);
  await symlink(join(base, 'via'), target, type);
  const id = await entryIdentity(target);
  expect(await installer.execute(graph, graph, options)).toMatchObject({ ok: false });
  expect(await entryIdentity(target)).toBe(id);
  expect(existsSync(join(workspace, '.uapkg/state/mounts'))).toBe(false);
});

it.each(['file', 'folder', 'link'])(
  'preserves a replacement %s instead of removing or replacing it with --force',
  async (kind) => {
    const graph = lock({ mesh: await plugin('../external') });
    const options = { manifestRoot: workspace, manifest: manifest({ mesh: 'local:../external' }), force: true };
    const path = join(workspace, location);
    expect(await installer.execute(graph, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
    await unlink(path);
    if (kind === 'file') await writeFile(path, 'not owned');
    if (kind === 'folder') await mkdir(path);
    if (kind === 'link') {
      await plugin('../other');
      await symlink(join(base, 'other'), path, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const before = await entryIdentity(path);
    expect(await installer.execute(graph, graph, options)).toMatchObject({ ok: false });
    expect(await remove(graph)).toMatchObject({ ok: false });
    expect(await entryIdentity(path)).toBe(before);
    expect(await readFile(join(base, 'external/user.cpp'), 'utf8')).toBe('edited locally');
  },
);

it('fails closed on occupied destinations, stale metadata, forged edges and an undeclared lockfile checkout', async () => {
  const entry = await plugin('../external');
  const graph = lock({ mesh: entry });
  const options = { manifestRoot: workspace, manifest: manifest({ mesh: 'local:../external' }), force: true };
  const path = join(workspace, location);
  expect(await installer.execute(graph, null, { ...options, manifest: manifest() })).toMatchObject({ ok: false });
  expect(
    await installer.execute(lock({ mesh: { ...entry, dependencies: { mesh: '1.2.0' } } }), null, options),
  ).toMatchObject({ ok: false });
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'my-version'), 'kept');
  expect(await installer.execute(graph, null, options)).toMatchObject({ ok: false });
  expect(await readFile(join(path, 'my-version'), 'utf8')).toBe('kept');
  await writeFile(join(base, 'external/Mesh.uplugin'), '{"FileVersion":3}');
  const result = await installer.execute(graph, graph, { ...options, frozen: true });
  expect(result).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringContaining('does not match') }] });
});

it('blocks overlapping managed destinations, removal receipts, development links and patches even with --force', async () => {
  const entry = await plugin('Plugins/Owned');
  const graph = lock({ mesh: entry });
  const options = { manifestRoot: workspace, manifest: manifest({ mesh: 'local:Plugins/Owned' }), force: true };
  const child = await plugin('../other', 'other', 'Other');
  const destination = 'Plugins/Owned/Nested';
  expect(
    await installer.execute(lock({ mesh: entry, other: child }), null, {
      ...options,
      manifest: manifest({ mesh: 'local:Plugins/Owned', other: { local: '../other', path: destination } }),
    }),
  ).toMatchObject({ ok: false });
  expect(existsSync(join(workspace, destination))).toBe(false);
  const releases = new VerifiedReleaseStore();
  const managed = { ...entry, local: undefined };
  const remote = LockfileSchema.parse({ lockfileVersion: 1, packages: { other: managed } });
  const other = PackageNameSchema.parse('other');
  const release = releases.release(workspace, 'other', remote.packages[other], 'a'.repeat(64), 'Plugins/Owned');
  await releases.record(workspace, release, await packageFiles(release.installedPath));
  expect(await installer.execute(graph, remote, options)).toMatchObject({ ok: false });
  await expect(installer.getVerifiedRelease(graph, workspace, mesh)).rejects.toThrow('local dependency');
  await expect(installer.getLinkReference(workspace, graph, mesh)).rejects.toThrow('local dependency');
  const linked = lock({ ...graph.packages, ...remote.packages });
  await expect(
    new LocalPluginLinks().link(
      {
        workspace,
        lockfile: linked,
        name: 'other',
        installPath: InstallPathSchema.parse('Plugins/Owned'),
        force: true,
      },
      '../other',
    ),
  ).rejects.toThrow('overlaps a local source');
  expect(await readFile(join(workspace, 'Plugins/Owned/user.cpp'), 'utf8')).toBe('edited locally');
});

it('disowns any existing managed inventory when adopting a checkout in place', async () => {
  const entry = await plugin(location);
  const graph = lock({ mesh: entry });
  const managed = LockfileSchema.parse({ lockfileVersion: 1, packages: { mesh: { ...entry, local: undefined } } });
  const releases = new VerifiedReleaseStore();
  const release = releases.release(workspace, mesh, managed.packages[mesh], 'a'.repeat(64), location);
  await releases.record(workspace, release, await packageFiles(release.installedPath));
  expect(
    await installer.execute(graph, managed, {
      manifestRoot: workspace,
      manifest: manifest({ mesh: 'local:' + location }),
    }),
  ).toMatchObject({ ok: true, value: { failed: [] } });
  expect(existsSync(installedReceiptPath(workspace, mesh))).toBe(false);
  expect(await remove(graph)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await readFile(join(workspace, location, 'user.cpp'), 'utf8')).toBe('edited locally');
});

it.each([
  'Plugins/uapkg',
  'Plugins/uapkg/.shards/x',
  'Plugins/uapkg/UapkgShardRules',
  'Source',
  'Source/UapkgIndex',
  'source/UAPKGIndex/Module',
])('reserves %s from managed plugins', async (path) => {
  await expect(workspaceInstallEntry(workspace, InstallPathSchema.parse(path))).rejects.toThrow('Reserved');
});

it('protects the shard index from local dependencies and patches without reserving sibling modules', async () => {
  const index = 'Source/UapkgIndex';
  await expect(plugin(index)).rejects.toThrow('Unsafe local source');
  expect(() => assertProjectPatchLocation(workspace, index + '/mesh.patch', manifest(), empty)).toThrow(index);
  expect(await readFile(join(workspace, index, 'user.cpp'), 'utf8')).toBe('edited locally');
  const sibling = 'Source/UapkgIndexTools';
  await expect(workspaceInstallEntry(workspace, InstallPathSchema.parse(sibling))).resolves.toBe(
    join(workspace, sibling),
  );
});

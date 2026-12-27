import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs, {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installedReceiptPath, projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import {
  assertProjectPatchLocation,
  ManifestInstallWriter,
  readLocalPackage,
  recoverManifestTransactions,
} from '@uapkg/package-manifest';
import { LockfileSchema, ProjectManifestSchema, type Lockfile } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { syncShards } from '../src/shards/SyncShards.ts';
import { Installer } from '../src/core/Installer.ts';
import { InstallContext } from '../src/core/InstallContext.ts';
import { finishInstall, recoverInstallTransactions } from '../src/core/InstallTransaction.ts';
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

it.each([true, false])('recognizes a visible alias declared transitively (direct dependency %s)', async (direct) => {
  const child = await plugin('../external', 'items', 'Items');
  const parent = await plugin('Plugins/Parent', 'mesh', 'Mesh', { items: 'local:../Manual' });
  const alias = join(workspace, 'Plugins/Manual');
  await symlink(join(base, 'external'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const id = await entryIdentity(alias);
  const graph = lock({ items: child, mesh: { ...parent, dependencies: { items: '1.2.0' } } });
  const options = {
    manifestRoot: workspace,
    manifest: manifest({ ...(direct && { items: 'local:../external' }), mesh: 'local:./Plugins/Parent' }),
  };
  for (const frozen of [false, true]) {
    const result = await installer.execute(graph, frozen ? graph : null, { ...options, frozen });
    expect(result).toMatchObject({
      ok: true,
      value: {
        linkedPlugins: expect.arrayContaining([
          expect.objectContaining({ packageName: 'items', installedPath: alias }),
        ]),
        failed: [],
      },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'PLUGIN_LINK_VISIBLE' })]),
    });
    expect(existsSync(join(workspace, 'Plugins/uapkg/items'))).toBe(false);
  }
  expect(await remove(graph)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await entryIdentity(alias)).toBe(id);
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
  expect((await lstat(target)).isDirectory()).toBe(true);
  expect(await realpath(target)).not.toBe(await realpath(join(base, 'external')));
  expect(await readFile(join(target, 'user.cpp'), 'utf8')).toBe('edited locally');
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
  expect(JSON.parse(await readFile(join(workspace, location, '.uapkg-mount.json'), 'utf8')).source).toBe(
    await realpath(join(base, 'b')),
  );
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
    await rename(path, join(base, 'old-projection'));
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

it.each([location, 'Plugins/Custom/mesh'])(
  'parks a previous managed plugin at %s intact when switching to an external local dependency',
  async (original) => {
    const entry = await plugin(original);
    const graph = lock({ mesh: await plugin('../shared') });
    const managed = LockfileSchema.parse({ lockfileVersion: 1, packages: { mesh: { ...entry, local: undefined } } });
    const releases = new VerifiedReleaseStore();
    const release = releases.release(workspace, mesh, managed.packages[mesh], 'a'.repeat(64), original);
    await releases.record(workspace, release, await packageFiles(release.installedPath));
    await writeFile(join(release.installedPath, 'user.cpp'), 'unsaved changes');
    const options = { manifestRoot: workspace, manifest: manifest({ mesh: 'local:../shared' }) };
    const result = await installer.execute(graph, managed, options);
    expect(result).toMatchObject({ ok: true, value: { failed: [] } });
    if (!result.ok) throw new Error('expected success');
    const [saved] = result.value.preservedPaths ?? [];
    expect(saved).toBeTruthy();
    expect(await readFile(join(saved!, 'user.cpp'), 'utf8')).toBe('unsaved changes');
    expect(await readFile(join(workspace, location, 'user.cpp'), 'utf8')).toBe('edited locally');
    expect(existsSync(installedReceiptPath(workspace, mesh))).toBe(false);
    expect(await installer.execute(graph, graph, options)).toMatchObject({ ok: true, value: { failed: [] } });
  },
);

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

async function mountedGame() {
  const source = join(base, 'shared');
  const entry = await plugin('../shared');
  const graph = lock({ mesh: entry });
  const project = manifest({ mesh: 'local:../shared' });
  const options = { manifestRoot: workspace, manifest: project };
  const target = join(workspace, location);
  await mkdir(join(source, 'Source'));
  await writeFile(join(source, 'Source/Mesh.cpp'), 'int A;');
  await writeFile(
    join(workspace, 'uapkg.json'),
    JSON.stringify({ ...game, dependencies: { mesh: 'local:../shared' } }),
  );
  await writeFile(join(workspace, 'uapkg.lock'), JSON.stringify(graph));
  expect(await installer.execute(graph, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
  return { source, graph, options, target, marker: join(target, '.uapkg-mount.json') };
}

it('syncs a plugin-only game offline while leaving all live source and build files alone', async () => {
  const { source, target, marker } = await mountedGame();
  const locked = await readFile(join(workspace, 'uapkg.lock'));
  const rootId = await entryIdentity(target);
  const markerId = await entryIdentity(marker);
  const linkId = await entryIdentity(join(target, 'Source'));
  const sdk = 'Binaries/ThirdParty/lib.dll';
  await mkdir(join(target, 'Binaries/Win64'), { recursive: true });
  await writeFile(join(target, 'Binaries/Win64/UnrealEditor.modules'), 'game');
  await writeFile(join(source, 'Source/New.cpp'), 'live');
  expect(await readFile(join(target, 'Source/New.cpp'), 'utf8')).toBe('live');
  await syncShards(workspace);
  expect(await entryIdentity(marker)).toBe(markerId);
  await mkdir(join(source, 'Data'));
  await mkdir(join(source, 'Binaries/ThirdParty'), { recursive: true });
  await writeFile(join(source, sdk), 'first');
  expect(await syncShards(workspace)).toMatchObject({ mounts: 1, shards: 0 });
  expect(await realpath(join(target, 'Data'))).toBe(await realpath(join(source, 'Data')));
  expect(await readFile(join(target, sdk), 'utf8')).toBe('first');
  await writeFile(join(source, sdk), 'second');
  await syncShards(workspace);
  expect(await readFile(join(target, sdk), 'utf8')).toBe('second');
  await rename(join(source, 'Data'), join(source, 'Schemas'));
  await rm(join(source, 'Binaries'), { recursive: true });
  await syncShards(workspace);
  expect(await entryIdentity(join(target, 'Data'))).toBeUndefined();
  expect(await realpath(join(target, 'Schemas'))).toBe(await realpath(join(source, 'Schemas')));
  expect(existsSync(join(target, sdk))).toBe(false);
  expect(await readFile(join(target, 'Binaries/Win64/UnrealEditor.modules'), 'utf8')).toBe('game');
  expect(await entryIdentity(target)).toBe(rootId);
  expect(await entryIdentity(join(target, 'Source'))).toBe(linkId);
  expect(await readFile(join(workspace, 'uapkg.lock'))).toEqual(locked);
});

it.each([false, true])(
  'does not sync a plugin from an uncommitted lock after rollback failed (parent journal %s)',
  async (grouped) => {
    const { source, target, marker, graph } = await mountedGame();
    const descriptor = join(source, 'Mesh.uplugin');
    const file = join(workspace, 'uapkg.lock');
    const transactions = await projectTransactionsDirectory(workspace, true);
    const receipt = await readFile(marker);
    const expected = await readFile(file, 'utf8');
    await writeFile(descriptor, '{"Version":2}');
    await writeFile(join(source, 'user.cpp'), 'new bytes');
    const { integrity } = await readLocalPackage(workspace, '../shared', 'mesh', 'plugin');
    const contents = JSON.stringify(lock({ mesh: { ...graph.packages[mesh], integrity } }));
    const tx = grouped ? await InstallContext.create(workspace) : undefined;
    const deny = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).endsWith('0.previous')) throw Object.assign(Error('restore blocked'), { code: 'EBUSY' });
      await rename(from, to);
    });
    try {
      const result = await new ManifestInstallWriter().writeCapture(
        workspace,
        [{ name: 'uapkg.lock', contents, expected }],
        async () => {
          throw Error('commit failed');
        },
        undefined,
        tx?.id,
      );
      expect(result.diagnostics.map((item) => item.message).join(' ')).toContain('restore blocked');
      if (tx) {
        await expect(finishInstall(workspace, tx.directory, [])).rejects.toThrow('uapkg install');
        expect(existsSync(tx.directory)).toBe(true);
      }
    } finally {
      deny.mockRestore();
    }

    // Even after the handle is released, only installation recovery may restore the lock.
    const pending = await packageFiles(transactions);
    for (const indexing of [false, true]) {
      await expect(syncShards(workspace, { indexing })).rejects.toThrow('uapkg install');
      expect(await readFile(file, 'utf8')).toBe(contents);
      expect(await readFile(marker)).toEqual(receipt);
      expect(await readFile(join(target, 'Mesh.uplugin'), 'utf8')).toBe('{}');
      expect(await readFile(join(target, 'user.cpp'), 'utf8')).toBe('edited locally');
      expect(await packageFiles(transactions)).toEqual(pending);
    }
    await writeFile(descriptor, '{}');
    await recoverManifestTransactions(workspace);
    expect(await readFile(file, 'utf8')).toBe(expected);
    if (tx) {
      await expect(syncShards(workspace)).rejects.toThrow('uapkg install');
      await recoverInstallTransactions(workspace);
    }
    expect(await fs.readdir(transactions)).toEqual([]);
    expect(await syncShards(workspace)).toMatchObject({ mounts: 1 });
    expect(await readFile(join(target, 'user.cpp'), 'utf8')).toBe('new bytes');
  },
);

it('requires a fresh install for a new descriptor even when another copy needs refresh', async () => {
  const { source, target, graph, options } = await mountedGame();
  await writeFile(join(source, 'Mesh.uplugin'), '{"Version":2}');
  await writeFile(join(source, 'user.cpp'), 'new bytes');
  await expect(syncShards(workspace)).rejects.toThrow(/uapkg install/);
  expect(await installer.execute(graph, graph, { ...options, frozen: true })).toMatchObject({ ok: false });
  expect(await readFile(join(target, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  expect(await readFile(join(target, 'user.cpp'), 'utf8')).toBe('edited locally');
  const { integrity } = await readLocalPackage(workspace, '../shared', 'mesh', 'plugin');
  const updated = lock({ mesh: { ...graph.packages[mesh], integrity } });
  expect(await installer.execute(updated, graph, options)).toMatchObject({ ok: true, value: { failed: [] } });
  expect(await readFile(join(target, 'Mesh.uplugin'), 'utf8')).toBe('{"Version":2}');
});

it.each(['mounted', 'backup'] as const)(
  'reports and preserves an in-place edit to the %s entry during interrupted mount recovery',
  async (entry) => {
    const { marker, target, graph, options } = await mountedGame();
    const before = JSON.parse(await readFile(marker, 'utf8'));
    const key = 'user.cpp';
    const live = join(target, key);
    const stage = join(await projectTransactionsDirectory(workspace, true), 'mount-' + sha256('mesh'));
    await mkdir(stage);
    const backup = join(stage, 'old-0');
    const previous = await entryIdentity(live);
    await rename(live, backup);
    await writeFile(live, 'incoming');
    const incoming = await entryIdentity(live);
    const after = { ...before, generation: randomUUID(), files: { ...before.files, [key]: sha256('incoming') } };
    const journal = join(stage, 'journal.json');
    const contents = JSON.stringify({ before, after, created: [], changes: [{ key, previous, incoming }] });
    await writeFile(journal, contents);
    const path = entry === 'mounted' ? live : backup;
    await writeFile(path, 'developer edit');
    const diagnostic = {
      code: 'PLUGIN_MOUNT_RECOVERY_CONFLICT',
      data: { packageName: 'mesh', path, entry },
      hint: expect.stringContaining('uapkg install'),
    };
    await expect(syncShards(workspace)).rejects.toMatchObject({ diagnostics: [diagnostic] });
    expect(await installer.execute(graph, graph, { ...options, force: true })).toMatchObject({
      ok: false,
      diagnostics: [diagnostic],
    });
    expect(await readFile(journal, 'utf8')).toBe(contents);
    expect(await readFile(path, 'utf8')).toBe('developer edit');
    expect(await entryIdentity(live)).toBe(incoming);
    expect(await entryIdentity(backup)).toBe(previous);
    if (entry === 'mounted') await rename(live, join(base, 'saved'));
    else await writeFile(backup, 'edited locally');
    expect(await installer.execute(graph, graph, { ...options, frozen: true })).toMatchObject({ ok: true });
    expect(await readFile(live, 'utf8')).toBe('edited locally');
    expect(existsSync(stage)).toBe(false);
  },
);

it('removes a pre-journal stage under the plugin lock even if the author reverted all changes', async () => {
  const { marker, target } = await mountedGame();
  const before = await entryIdentity(marker);
  const stage = join(await projectTransactionsDirectory(workspace, true), 'mount-' + sha256('mesh'));
  await mkdir(stage);
  await writeFile(join(stage, 'new-0'), 'not committed');
  const result = await syncShards(workspace);
  expect(result.mounts).toBeUndefined();
  expect(existsSync(stage)).toBe(false);
  expect(await entryIdentity(marker)).toBe(before);
  expect(await readFile(join(target, 'user.cpp'), 'utf8')).toBe('edited locally');
});

it('records identical edits in both copies without replacing the file, and refuses diverging edits', async () => {
  const { target, source, marker } = await mountedGame();
  const copy = join(target, 'user.cpp'),
    author = join(source, 'user.cpp');
  const before = await entryIdentity(marker);
  await writeFile(copy, 'same');
  await writeFile(author, 'same');
  const id = await entryIdentity(copy);
  expect(await syncShards(workspace)).toMatchObject({ mounts: 1 });
  expect(await entryIdentity(marker)).not.toBe(before);
  expect(await entryIdentity(copy)).toBe(id);
  await writeFile(author, 'next');
  await syncShards(workspace);
  expect(await readFile(copy, 'utf8')).toBe('next');
  await writeFile(author, 'source');
  await writeFile(copy, 'manual');
  await expect(syncShards(workspace)).rejects.toThrow(/replaced or edited/);
  expect(await readFile(copy, 'utf8')).toBe('manual');
});

it('recreates missing links and copies with an intact receipt', async () => {
  const { target, source } = await mountedGame();
  await unlink(join(target, 'Source'));
  await unlink(join(target, 'Mesh.uplugin'));
  await syncShards(workspace);
  expect(await realpath(join(target, 'Source'))).toBe(await realpath(join(source, 'Source')));
  expect(await readFile(join(target, 'Mesh.uplugin'), 'utf8')).toBe('{}');
});

it.each(['Source', 'Binaries'])('refuses redirected %s entries without writing into either checkout', async (dir) => {
  const { target, source, graph, options } = await mountedGame();
  const other = join(base, 'elsewhere');
  await mkdir(other);
  if (dir === 'Source') await unlink(join(target, dir));
  await symlink(other, join(target, dir), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(join(source, 'Binaries/ThirdParty'), { recursive: true });
  await writeFile(join(source, 'Binaries/ThirdParty/x'), 'file');
  await expect(syncShards(workspace)).rejects.toThrow();
  expect(await installer.execute(graph, graph, { ...options, force: true })).toMatchObject({ ok: false });
  if (dir === 'Source') {
    const removal = await remove(graph);
    expect(removal.ok && !removal.value.failed.length).toBe(false);
    expect(await realpath(join(target, 'Source'))).toBe(await realpath(other));
  }
  expect(existsSync(join(other, 'ThirdParty'))).toBe(false);
  expect(await readFile(join(source, 'Source/Mesh.cpp'), 'utf8')).toBe('int A;');
});

it('preserves unknown files and independently edited copies on forced removal without retaining live source links', async () => {
  const { target, graph, source } = await mountedGame();
  await writeFile(join(target, 'Mesh.uplugin'), 'user edits');
  await writeFile(join(target, 'notes'), 'mine');
  await expect(syncShards(workspace)).rejects.toThrow(/replaced or edited/);
  const result = await remove(graph);
  expect(result).toMatchObject({ ok: true, value: { failed: [] } });
  if (!result.ok) throw new Error('expected success');
  const [saved] = result.value.preservedPaths ?? [];
  expect(saved).toBeTruthy();
  expect(await readFile(join(saved!, 'notes'), 'utf8')).toBe('mine');
  expect(await readFile(join(saved!, 'Mesh.uplugin'), 'utf8')).toBe('user edits');
  expect(await entryIdentity(join(saved!, 'Source'))).toBeUndefined();
  expect(await readFile(join(source, 'Mesh.uplugin'), 'utf8')).toBe('{}');
  expect(existsSync(target)).toBe(false);
});

it('cannot claim a physical root after losing both independent ownership records', async () => {
  const { marker, target, graph, options } = await mountedGame();
  const id = await entryIdentity(target);
  await rm(join(workspace, '.uapkg/state'), { recursive: true });
  await unlink(marker);
  expect(await installer.execute(graph, graph, { ...options, force: true })).toMatchObject({ ok: false });
  expect(await entryIdentity(target)).toBe(id);
  expect(await readFile(join(target, 'Source/Mesh.cpp'), 'utf8')).toBe('int A;');
});

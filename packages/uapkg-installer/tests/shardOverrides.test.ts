import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@uapkg/common';
import {
  gitSnapshotIntegrity,
  patchBase,
  patchHash,
  readLocalPackage,
  serializePluginPatch,
} from '@uapkg/package-manifest';
import {
  LockfileSchema,
  LockShardSchema,
  ProjectManifestSchema,
  type LockShard,
  type Lockfile,
} from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { Installer } from '../src/core/Installer.ts';
import { textPatch } from '../src/patch/ApplyPluginPatch.ts';
import { pluginInstallPath } from '../src/core/LocalPluginCheckout.ts';
import { shardLocations } from '../src/shards/ShardLocation.ts';
import { verifyShardOwnership } from '../src/shards/ShardStore.ts';

const snapshot = vi.hoisted(() => vi.fn());
vi.mock(import('@uapkg/package-manifest'), async (load) => ({ ...(await load()), acquireGitSource: snapshot }));

const installer = new Installer({
  registryCore: {} as RegistryCore,
  config: { get: () => undefined } as unknown as ConstructorParameters<typeof Installer>[0]['config'],
});
const id = '1'.repeat(64);
const project = { kind: 'project', name: 'game', version: '1.0.0' };
const destination = 'Vendor/Common';
const header = 'include/shard.h';
const original = '#pragma once\nnamespace UAPKG_SHARD_NAMESPACE {}\n';
const modified = original + '// edited\n';
const rule = 'common@^1';
let root: string, workspace: string, item: LockShard;
const path = (...parts: string[]) => join(workspace, ...parts);
const read = (...parts: string[]) => readFile(path(...parts), 'utf8');
const manifest = (folder = destination, link?: string) =>
  ProjectManifestSchema.parse({
    ...project,
    shards: { common: '^1' },
    overrides: {
      common: { version: '2.0.0', path: 'Vendor/Unused', link: '../DoesNotExist' },
      [rule]: { version: '1.0.0', path: folder || undefined, link },
    },
  });
const lock = (entry = item, key = id) =>
  LockfileSchema.parse({ lockfileVersion: 4, packages: {}, shards: { [key]: entry }, rootShards: { common: key } });
const options = () => ({ manifestRoot: workspace, manifest: manifest() });
const execute = (
  current: Lockfile,
  previous: Lockfile | null = null,
  extra: Partial<Parameters<Installer['execute']>[2]> = {},
) => installer.execute(current, previous, { ...options(), ...extra });
const successful = async (
  current: Lockfile,
  previous: Lockfile | null = null,
  extra: Partial<Parameters<Installer['execute']>[2]> = {},
) => {
  const result = await execute(current, previous, extra);
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
};
const binding = () => read('.uapkg/state/shards', sha256(id).slice(0, 16), 'binding.h');
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-override-'));
  workspace = join(root, 'game');
  await mkdir(workspace);
  const upstream = join(root, 'upstream');
  await mkdir(join(upstream, 'include'), { recursive: true });
  await writeFile(join(upstream, 'uapkg.json'), JSON.stringify({ kind: 'shard', name: 'common', version: '1.0.0' }));
  await writeFile(join(upstream, header), original);
  snapshot.mockReset().mockResolvedValue({ snapshotDir: upstream });
  item = LockShardSchema.parse({
    name: 'common',
    version: '1.0.0',
    registry: 'default',
    override: rule,
    path: destination,
    integrity: await gitSnapshotIntegrity(upstream),
    git: { url: 'https://example.test/common.git', commit: 'a'.repeat(40) },
  });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('uses only the selected path, refreshes links in place, and relocates a managed copy safely', async () => {
  const graph = lock();
  await successful(graph, null, { dryRun: true });
  expect(existsSync(path(destination))).toBe(false);
  await successful(graph);
  expect(await read(destination, header)).toBe(original);
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
  expect(existsSync(path('Vendor/Unused'))).toBe(false);
  await cp(join(root, 'upstream'), join(root, 'dev'), { recursive: true });
  await writeFile(path('../dev', header), modified);
  const linked = { ...options(), manifest: manifest(destination, '../dev') };
  await installer.refreshShardBindings(graph, graph, linked);
  expect(await binding()).toContain('/dev/include/shard.h');
  expect(await read(destination, header)).toBe(original);
  await expect(installer.refreshShardBindings(graph, graph, { ...linked, frozen: true })).rejects.toThrow('Frozen');
  await installer.refreshShardBindings(graph, graph, options());
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
  expect(snapshot).toHaveBeenCalledTimes(1);
  const moved = lock({ ...item, path: undefined });
  await successful(moved, graph, { manifest: manifest('') });
  expect(existsSync(path(destination))).toBe(false);
  expect(await read('Plugins/uapkg/.shards/common/1.0.0-11111111', header)).toBe(original);
  expect(await read('../dev', header)).toBe(modified);
});

it('gives colliding sources separate paths and reuses the short path when the other source leaves', async () => {
  const sibling = '1'.repeat(12) + '2'.repeat(52);
  const source = { ...item, path: undefined, override: undefined };
  const other = { ...source, git: { ...item.git!, commit: 'b'.repeat(40) } };
  const one = lock(source);
  const parent = '3'.repeat(64);
  await mkdir(path('pricing/include'), { recursive: true });
  await writeFile(path('pricing', header), original);
  await writeFile(
    path('pricing/uapkg.json'),
    JSON.stringify({
      name: 'pricing',
      version: '1.0.0',
      kind: 'shard',
      shards: { common: '*' },
    }),
  );
  const { local, integrity } = await readLocalPackage(workspace, 'pricing', 'pricing', 'shard');
  const both = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: {},
    rootShards: { common: id, pricing: parent },
    shards: {
      [sibling]: other,
      [id]: source,
      [parent]: {
        name: 'pricing',
        version: '1.0.0',
        local,
        integrity,
        registry: 'default',
        shards: { common: sibling },
      },
    },
  });
  const config = {
    manifest: ProjectManifestSchema.parse({ ...project, shards: { common: '*', pricing: 'local:./pricing' } }),
  };
  const cache = 'Plugins/uapkg/.shards/common';
  const short = cache + '/1.0.0-11111111';
  const first = cache + '/1.0.0-1111111111111111';
  const second = cache + '/1.0.0-1111111111112222';
  await successful(one, null, config);
  expect(await read(short, header)).toBe(original);
  await successful(both, one, config);
  expect(existsSync(path(short))).toBe(false);
  expect(await read(first, header)).toBe(original);
  expect(await read(second, header)).toBe(original);
  expect(await binding()).toContain(first + '/include/shard.h');
  expect(await read('.uapkg/state/shards', sha256(sibling).slice(0, 16), 'binding.h')).toContain(
    second + '/include/shard.h',
  );
  const reversed = { ...both, shards: Object.fromEntries(Object.entries(both.shards!).reverse()) };
  await successful(reversed, both, { ...config, frozen: true });
  const locations = shardLocations(reversed.shards);
  await verifyShardOwnership(workspace, locations.get(sibling)!);
  await verifyShardOwnership(workspace, locations.get(id)!);
  await successful(one, reversed, config);
  expect(await read(short, header)).toBe(original);
  expect(existsSync(path(first))).toBe(false);
  expect(existsSync(path(second))).toBe(false);
  await successful({ lockfileVersion: 1, packages: {} }, one, { manifest: ProjectManifestSchema.parse(project) });
  expect(existsSync(path(cache))).toBe(false);
});

it('keeps custom or local locations out of prefix collisions and escapes reserved names', () => {
  const defaultEntry = LockShardSchema.parse({
    ...item,
    name: '@scope/aux',
    path: undefined,
    override: undefined,
    version: '1.2.3-beta.1+build',
  });
  const local = id.slice(0, 8) + '2'.repeat(56);
  const custom = id.slice(0, 8) + '3'.repeat(56);
  const locations = shardLocations({
    [id]: defaultEntry,
    [local]: { ...defaultEntry, git: undefined, local: '../aux-dev' },
    [custom]: { ...defaultEntry, path: item.path },
  });
  expect(locations.get(id)!.path).toBe('Plugins/uapkg/.shards/@scope/_aux/1.2.3-beta.1+build-11111111');
  expect(locations.get(local)!.path).toBe('../aux-dev');
  expect(locations.get(custom)!.path).toBe(destination);
  const longVersion = LockShardSchema.parse({ ...defaultEntry, version: '1.0.0-' + 'a'.repeat(246) });
  expect(
    shardLocations({ [id]: longVersion })
      .get(id)!
      .path.split('/')
      .at(-1)!.length,
  ).toBeLessThanOrEqual(255);
});

it('refuses to follow a link in a default package directory even with force', async () => {
  const graph = lock({ ...item, path: undefined, override: undefined });
  const cache = path('Plugins/uapkg/.shards');
  await mkdir(cache, { recursive: true });
  await symlink(join(root, 'upstream'), join(cache, 'common'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await execute(graph, null, { manifest: ProjectManifestSchema.parse(project), force: true });
  expect(result.ok).toBe(false);
  expect(existsSync(join(root, 'upstream', '1.0.0-11111111'))).toBe(false);
  expect(await read('../upstream', header)).toBe(original);
});

it('compiles one copy when two version links and a local shard share a physical checkout', async () => {
  const old = '2'.repeat(64),
    modern = '3'.repeat(64),
    a = '4'.repeat(64),
    b = '5'.repeat(64);
  const parent = async (name: string, child: string) => {
    await mkdir(path(name, 'include'), { recursive: true });
    await writeFile(path(name, header), original);
    await writeFile(
      path(name, 'uapkg.json'),
      JSON.stringify({ kind: 'shard', name, version: '1.0.0', shards: { common: '*' } }),
    );
    const { integrity, local } = await readLocalPackage(workspace, name, name, 'shard');
    return { name, version: '1.0.0', local, integrity, registry: 'default', shards: { common: child } };
  };
  const checkout = await readLocalPackage(workspace, '../upstream', 'common', 'shard');
  const graph = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: {},
    rootShards: { common: id, pricing: a, crafting: b },
    shards: {
      [id]: {
        name: 'common',
        version: '1.0.0',
        registry: 'default',
        local: checkout.local,
        integrity: checkout.integrity,
      },
      [old]: { ...item, path: undefined, git: undefined, version: '1.1.0', override: 'common@1.1.0' },
      [modern]: { ...item, path: undefined, git: undefined, version: '2.0.0', override: 'common@^2' },
      [a]: await parent('pricing', old),
      [b]: await parent('crafting', modern),
    },
  });
  const linked = ProjectManifestSchema.parse({
    ...project,
    shards: { pricing: 'local:./pricing', crafting: 'local:./crafting', common: 'local:../upstream' },
    overrides: { 'common@1.1.0': 'link:../upstream', 'common@^2': 'link:../upstream' },
  });
  await successful(graph, null, { manifest: linked });
  const { consumers } = JSON.parse(await read('.uapkg/state/shards/bindings.json'));
  const { common, pricing, crafting } = consumers[0].shards;
  expect(pricing.slice(1)).toEqual(common);
  expect(crafting.slice(1)).toEqual(common);
  expect(snapshot).not.toHaveBeenCalled();
  expect(await read('../upstream', header)).toBe(original);
});

it('replaces a pristine custom path during a version change but preserves a dirty destination even with force', async () => {
  const previous = lock();
  await successful(previous);
  const moved = lock(item, '2'.repeat(64));
  await successful(moved, previous);
  expect(snapshot).toHaveBeenCalledTimes(2);
  await writeFile(path(destination, header), modified);
  expect(await execute(previous, moved, { force: true })).toMatchObject({ ok: false });
  expect(await execute(moved, moved)).toMatchObject({
    ok: true,
    diagnostics: [expect.objectContaining({ code: 'SHARD_MODIFIED' })],
  });
  expect(await execute(moved, moved, { frozen: true })).toMatchObject({ ok: false });
  expect(await read(destination, header)).toBe(modified);
});

it('rejects unowned destinations, replaced directories, and linked parents before writing', async () => {
  const graph = lock();
  await mkdir(path(destination), { recursive: true });
  expect(await execute(graph, null, { force: true })).toMatchObject({ ok: false });
  await rename(path(destination), path('Vendor/Owner'));
  await successful(graph);
  await rename(path(destination), path('Vendor/Old'));
  await cp(path('Vendor/Old'), path(destination), { recursive: true });
  expect((await execute(graph, graph, { force: true })).ok).toBe(false);
  await rename(path('Vendor'), path('Previous'));
  await symlink(path('Previous'), path('Vendor'), process.platform === 'win32' ? 'junction' : 'dir');
  expect((await execute(graph, graph, { force: true })).ok).toBe(false);
  expect(await read('Previous/Common', header)).toBe(original);
});

it('detects duplicate destinations, unauthorized lockfile paths and checkout overlaps during preview', async () => {
  const graph = lock();
  const duplicate = lock();
  duplicate.shards!['2'.repeat(64)] = item;
  expect((await execute(duplicate, null, { dryRun: true })).diagnostics[0]?.message).toContain('overlapping');
  expect((await execute(graph, null, { manifest: manifest('Elsewhere') })).ok).toBe(false);
  expect((await execute(graph, null, { manifest: manifest(destination, './Vendor') })).ok).toBe(false);
  expect((await execute(graph, null, { manifest: manifest(destination, '../upstream'), frozen: true })).ok).toBe(false);
  expect(snapshot).not.toHaveBeenCalled();
});

async function makePatch(source = original) {
  const before = Buffer.from(source),
    after = Buffer.from(modified);
  const text = serializePluginPatch(patchBase(item.name, item), [
    {
      path: header,
      before: patchHash(before),
      after: patchHash(after),
      binary: false,
      body: textPatch(header, before, after),
    },
  ]);
  await writeFile(path('common.patch'), text);
  const patched = LockShardSchema.parse({
    ...item,
    patch: { path: 'common.patch', digest: patchHash(text), binaryDigests: {} },
  });
  return patched;
}

it('reports shard patch conflicts and installs pristine bytes only when requested', async () => {
  const graph = lock(await makePatch(original + '// previous version\n'));
  expect(await execute(graph, null, { suggestIgnorePatchFailures: true })).toMatchObject({
    ok: false,
    diagnostics: [expect.objectContaining({ code: 'PROJECT_PATCH_APPLY_CONFLICT' })],
  });
  expect(existsSync(path(destination))).toBe(false);
  expect(await execute(graph, null, { ignorePatchFailures: true })).toMatchObject({
    ok: true,
    diagnostics: [expect.objectContaining({ code: 'PROJECT_PATCH_APPLY_SKIPPED' })],
    value: { ignoredPatchFailures: ['shard:' + id] },
  });
  expect(await read(destination, header)).toBe(original);
});

it('keeps pinned children of a linked shard without downloading or binding unused sources', async () => {
  const child = '2'.repeat(64);
  const graph = LockfileSchema.parse({
    ...lock(),
    shards: {
      [id]: { ...item, shards: { other: child } },
      [child]: { ...item, path: undefined, name: 'other', override: undefined },
    },
  });
  await successful(graph, null, { manifest: manifest(destination, '../upstream') });
  expect(await binding()).toContain('upstream/include/shard.h');
  expect(await binding()).not.toContain('other');
  expect(snapshot).not.toHaveBeenCalled();
});

it('patches the verified source, suspends the patch on link, and restores pristine bytes when the pin is removed', async () => {
  const patched = await makePatch();
  const graph = lock(patched);
  await successful(graph);
  expect(await read(destination, header)).toBe(modified);
  expect(await verifyShardOwnership(workspace, shardLocations({ [id]: patched }).get(id)!)).toBe(
    await gitSnapshotIntegrity(path(destination)),
  );
  await successful(graph, graph, { frozen: true });
  await installer.refreshShardBindings(graph, graph, { ...options(), manifest: manifest(destination, '../upstream') });
  expect(await binding()).toContain('/upstream/include/shard.h');
  expect(await read('../upstream', header)).toBe(original);
  await installer.refreshShardBindings(graph, graph, options());
  expect(await read(destination, header)).toBe(modified);
  await successful(lock(), graph);
  expect(await read(destination, header)).toBe(original);
});

it('never falls back to a shadowed plugin path when a qualified selector won', () => {
  const target = ProjectManifestSchema.parse({
    ...project,
    dependencies: { common: { version: '^1', path: 'Plugins/Custom' } },
    overrides: { common: { version: '2.0.0', path: 'Plugins/Unused' }, [rule]: '3.0.0' },
  });
  const graph = LockfileSchema.parse({
    lockfileVersion: 1,
    packages: { common: { version: '3.0.0', override: rule, registry: 'default', integrity: item.integrity } },
  });
  expect(pluginInstallPath('common', graph, target)).toBe('Plugins/Custom');
});

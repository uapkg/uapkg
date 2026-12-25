import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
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
import { entryIdentity, pluginInstallPath } from '../src/core/LocalPluginCheckout.ts';
import { shardLocations } from '../src/shards/ShardLocation.ts';
import { recoverShard, verifyShardOwnership } from '../src/shards/ShardStore.ts';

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
const original = '#pragma once\nnamespace UAPKG_EMBEDDED {}\n';
const modified = original + '// edited\n';
const rule = 'common@^1';
let root: string, workspace: string, item: LockShard;
const path = (...parts: string[]) => join(workspace, ...parts);
const read = (...parts: string[]) => readFile(path(...parts), 'utf8');
const manifest = (folder = destination, link?: string) =>
  ProjectManifestSchema.parse({
    ...project,
    dependencies: { common: '^1' },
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
  await writeFile(
    join(upstream, 'uapkg.json'),
    JSON.stringify({ kind: 'shard', shardType: 'embedded', name: 'common', version: '1.0.0' }),
  );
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

it('indexes the selected shard path, refreshes development links and respects the install opt-out', async () => {
  await writeFile(path('Game.uproject'), JSON.stringify({ Modules: [{ Name: 'Game' }] }));
  const graph = lock();
  const index = path('Source/UapkgIndex');
  const aliases = path('.uapkg/state/i');
  async function target() {
    const keys = (await readdir(aliases)).filter((key) => !key.startsWith('.'));
    expect(keys).toHaveLength(1);
    return realpath(join(aliases, keys[0], 's'));
  }
  await successful(graph, null, { dryRun: true });
  expect(existsSync(index)).toBe(false);
  await successful(graph);
  expect(await target()).toBe(await realpath(path(destination)));
  await cp(join(root, 'upstream'), join(root, 'dev'), { recursive: true });
  await installer.refreshShardBindings(graph, graph, { ...options(), manifest: manifest(destination, '../dev') });
  expect(await target()).toBe(await realpath(join(root, 'dev')));
  await installer.refreshShardBindings(graph, graph, options());
  expect(await target()).toBe(await realpath(path(destination)));
  const disabled = new Installer({
    registryCore: {} as RegistryCore,
    config: {
      get: (key: string) => (key === 'install.shardIndexing' ? false : undefined),
    } as unknown as ConstructorParameters<typeof Installer>[0]['config'],
  });
  const result = await disabled.execute(graph, graph, { ...options(), frozen: true });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect(existsSync(index)).toBe(false);
  expect(existsSync(aliases)).toBe(false);
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
  await successful(graph, graph, { frozen: true });
  expect(await target()).toBe(await realpath(path(destination)));
  expect(await read('../dev', header)).toBe(original);

  // Switching branches may replace both the manifest and the lockfile before install runs.
  const empty = LockfileSchema.parse({ lockfileVersion: 1, packages: {} });
  await successful(empty, empty, { manifest: ProjectManifestSchema.parse(project) });
  expect(existsSync(index)).toBe(false);
  expect(existsSync(aliases)).toBe(false);
  expect(await read('../dev', header)).toBe(original);
});

it('reports a conflicting navigation path as an optional indexing warning', async () => {
  await writeFile(path('Game.uproject'), JSON.stringify({ Modules: [{ Name: 'Game' }] }));
  await mkdir(path('Source/UapkgIndex'), { recursive: true });
  const result = await execute(lock(), null, { force: true });
  expect(result.ok).toBe(true);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHARD_INDEX_UNAVAILABLE' }));
  expect(await readdir(path('Source/UapkgIndex'))).toEqual([]);
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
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
  await writeFile(
    path('../dev/uapkg.json'),
    JSON.stringify({ kind: 'shard', shardType: 'embedded', name: 'common', version: '2.3.4-dev.1+local' }),
  );
  const linked = { ...options(), manifest: manifest(destination, '../dev') };
  await installer.refreshShardBindings(graph, graph, linked);
  expect(await binding()).toContain('/dev/include/shard.h');
  expect(await binding()).toContain('#define UAPKG_SHARD_VERSION "2.3.4-dev.1+local"');
  expect(await binding()).toContain('#define UAPKG_SHARD_VERSION_PATCH 4');
  expect(graph.shards![id].version).toBe('1.0.0');
  expect(await read(destination, header)).toBe(original);
  await expect(installer.refreshShardBindings(graph, graph, { ...linked, frozen: true })).rejects.toThrow('Frozen');
  await installer.refreshShardBindings(graph, graph, options());
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
  expect(await binding()).toContain('#define UAPKG_SHARD_VERSION "1.0.0"');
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
      shardType: 'embedded',
      build: { privateShards: ['common'] },
      dependencies: { common: '*' },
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
    manifest: ProjectManifestSchema.parse({ ...project, dependencies: { common: '*', pricing: 'local:./pricing' } }),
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
      JSON.stringify({
        kind: 'shard',
        shardType: 'embedded',
        name,
        version: '1.0.0',
        build: { privateShards: ['common'] },
        dependencies: { common: '*' },
      }),
    );
    const { integrity, local } = await readLocalPackage(workspace, name, name, 'shard');
    return { name, version: '1.0.0', local, integrity, registry: 'default', shards: { common: child } };
  };
  await writeFile(
    path('../upstream/uapkg.json'),
    JSON.stringify({ kind: 'shard', shardType: 'runtime', name: 'common', version: '1.0.0' }),
  );
  await mkdir(path('../upstream/include'), { recursive: true });
  await mkdir(path('../upstream/src'));
  const before = await read('../upstream', header);
  await writeFile(path('../upstream/src/State.cpp'), '// shared state');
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
    dependencies: { pricing: 'local:./pricing', crafting: 'local:./crafting', common: 'local:../upstream' },
    overrides: { 'common@1.1.0': 'link:../upstream', 'common@^2': 'link:../upstream' },
  });
  await successful(graph, null, { manifest: linked });
  const { consumers, nodes } = JSON.parse(await read('.uapkg/state/shards/bindings.json'));
  const { common, pricing, crafting } = consumers[0].shards;
  expect(nodes[pricing].dependencies).toEqual([common]);
  expect(nodes[crafting].dependencies).toEqual([common]);
  expect(nodes[common].aliases).toEqual([old, modern].map((key) => sha256(key).slice(0, 16)).sort());
  const runtime = nodes[common].modules[0];
  const generated = async () =>
    (await readdir(path('Source/UapkgShardRuntime'))).filter((f) => f.startsWith('UapkgRt_'));
  expect(await generated()).toEqual([runtime]);
  // Dropping the direct local edge makes a linked pin the canonical binding of the same checkout.
  const { [id]: removed, ...pins } = graph.shards!;
  expect(removed.local).toBe('../upstream');
  const linkedOnly = { ...graph, rootShards: { pricing: a, crafting: b }, shards: pins };
  await successful(linkedOnly, graph, {
    manifest: {
      ...linked,
      dependencies: { pricing: linked.dependencies!.pricing, crafting: linked.dependencies!.crafting },
    },
  });
  const rebound = JSON.parse(await read('.uapkg/state/shards/bindings.json'));
  const other = rebound.nodes[pricing].dependencies[0];
  expect(other).not.toBe(common);
  expect(rebound.nodes[other].modules[0]).toBe(runtime);
  expect(await generated()).toEqual([runtime]);
  expect(snapshot).not.toHaveBeenCalled();
  expect(await read('../upstream', header)).toBe(before);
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

it('refuses a custom destination in the navigation index before downloading a shard', async () => {
  const folder = 'Source/UapkgIndex/Common';
  const graph = lock(LockShardSchema.parse({ ...item, path: folder }));
  const result = await execute(graph, null, { force: true, manifest: manifest(folder) });
  expect(result.ok).toBe(false);
  expect(result.diagnostics[0]?.message).toContain('Reserved');
  expect(snapshot).not.toHaveBeenCalled();
  expect(existsSync(path('Source'))).toBe(false);
});

it('allows only the generated index link in a local checkout and refuses to resolve packages through it', async () => {
  const upstream = path('../upstream');
  const index = join(upstream, 'Source/UapkgIndex');
  const target = join(upstream, '.uapkg/state/UapkgIndex');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(join(upstream, 'Source'));
  await mkdir(target, { recursive: true });
  await symlink(target, index, linkType);
  const local = () => readLocalPackage(workspace, '../upstream', 'common', 'shard');
  await expect(local()).resolves.toMatchObject({ local: '../upstream' });
  await unlink(index);
  await symlink(workspace, index, linkType);
  await expect(local()).rejects.toThrow('unsupported symbolic link');
  await unlink(index);
  await mkdir(path('Source'));
  await symlink(upstream, path('Source/UapkgIndex'), linkType);
  await expect(readLocalPackage(workspace, 'Source/UapkgIndex', 'common', 'shard')).rejects.toThrow(
    'Unsafe local source',
  );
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

it('binds a runtime from a development link and preserves unrecorded cache edits on recovery', async () => {
  const graph = lock();
  const location = shardLocations(graph.shards).get(id)!;
  await successful(graph);
  const folder = path(destination);
  await writeFile(
    join(folder, 'uapkg.json'),
    JSON.stringify({ kind: 'shard', shardType: 'runtime', name: 'common', version: '1.0.0' }),
  );
  await mkdir(join(folder, 'include'), { recursive: true });
  await mkdir(join(folder, 'src'));
  await writeFile(join(folder, 'include/shard.h'), '// shared header');
  await writeFile(join(folder, 'src/State.cpp'), '// state');
  const staged = join(root, 'staged');
  await cp(folder, staged, { recursive: true });
  const linked = { manifest: manifest(destination, '../staged') };
  await successful(graph, graph, { ...linked, dryRun: true });
  expect(await binding()).not.toContain('runtime.h');
  await successful(graph, graph, linked);
  expect(await binding()).toContain('runtime.h');
  const unit = async (name: string) => {
    const dir = path('Source/UapkgShardRuntime', name, 'Private');
    return readFile(
      join(
        dir,
        (await readdir(dir)).find((file) => file.endsWith('.cxx'))!,
      ),
      'utf8',
    );
  };
  const key = sha256(id).slice(0, 16);
  const active = async () => JSON.parse(await read('.uapkg/state/shards/bindings.json')).nodes[key].modules[0];
  const linkedModule = await active();
  expect(linkedModule).not.toBe('UapkgRt_' + key);
  expect(await unit(linkedModule)).toContain('staged/src/State.cpp');
  const cached = await execute(graph, graph);
  expect(cached.ok).toBe(true);
  expect(JSON.stringify(cached.diagnostics)).toMatch(/Preserved modified shard/);
  expect(await active()).toBe('UapkgRt_' + key);
  expect(await unit(await active())).toContain('Vendor/Common/src/State.cpp');
  expect(existsSync(path('Source/UapkgShardRuntime', linkedModule))).toBe(false);
  await rm(path('.uapkg/state'), { recursive: true });
  const identity = (await entryIdentity(folder))!;
  await expect(recoverShard(workspace, location, join(root, 'upstream'), identity)).rejects.toThrow('Files differ');
  await writeFile(join(staged, 'src/State.cpp'), 'UCLASS() class UUnexpected {};');
  await expect(recoverShard(workspace, location, staged, identity)).rejects.toThrow('reflection');
  expect(await entryIdentity(folder)).toBe(identity);
  expect(existsSync(path('.uapkg/state/shard-receipts'))).toBe(false);
});

it('rejects removal before rewriting default-path bindings when a runtime receipt is missing', async () => {
  const upstream = join(root, 'upstream');
  await writeFile(
    join(upstream, 'uapkg.json'),
    JSON.stringify({ kind: 'shard', shardType: 'runtime', name: 'common', version: '1.0.0' }),
  );
  await writeFile(join(upstream, header), 'namespace UAPKG_RUNTIME {}');
  await mkdir(join(upstream, 'src'));
  await writeFile(join(upstream, 'src/Value.cpp'), 'namespace UAPKG_RUNTIME { int Value = 1; }');
  const graph = lock(
    LockShardSchema.parse({ ...item, integrity: await gitSnapshotIntegrity(upstream), path: undefined }),
  );
  await successful(graph, null, { manifest: manifest('') });
  const runtime = 'Source/UapkgShardRuntime';
  const marker = await read(runtime, '.uapkg-generated');
  const files = await readdir(path(runtime), { recursive: true });
  expect(files.some((file) => file.endsWith('.Build.cs'))).toBe(true);
  const source = shardLocations(graph.shards).get(id)!.path;
  const empty = LockfileSchema.parse({ lockfileVersion: 1, packages: {} });
  const next = ProjectManifestSchema.parse(project);
  await rm(path('.uapkg/state'), { recursive: true });
  for (const flags of [{ dryRun: true }, { force: true }, {}]) {
    const result = await execute(empty, graph, { manifest: next, ...flags });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'SHARD_INSTALL_FAILED', message: expect.stringContaining('install --frozen') }),
    );
    expect(await read(runtime, '.uapkg-generated')).toBe(marker);
    expect(await readdir(path(runtime), { recursive: true })).toEqual(files);
    expect(await gitSnapshotIntegrity(path(source))).toBe(graph.shards![id].integrity);
  }
  await successful(graph, graph, { manifest: manifest(''), frozen: true });
  await successful(empty, graph, { manifest: next });
  expect(existsSync(path(source))).toBe(false);
});

it('recovers a patched Git shard at a custom path and preserves unverified changes even with force', async () => {
  const graph = lock(await makePatch());
  const location = shardLocations(graph.shards).get(id)!;
  await successful(graph);
  const expected = await verifyShardOwnership(workspace, location);
  await rm(path('.uapkg/state'), { recursive: true });
  snapshot.mockClear();
  const preview = await execute(graph, graph, { dryRun: true });
  expect(preview.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHARD_RECEIPT_RECOVERY' }));
  expect(snapshot).not.toHaveBeenCalled();
  expect(existsSync(path('.uapkg/state'))).toBe(false);
  await successful(graph, graph, { frozen: true });
  expect(await verifyShardOwnership(workspace, location)).toBe(expected);
  expect(await read(destination, header)).toBe(modified);
  expect(await binding()).toContain('Vendor/Common/include/shard.h');
  await rm(path('.uapkg/state'), { recursive: true });
  await writeFile(path(destination, header), original);
  for (const flags of [{ force: true }, { frozen: true }]) {
    const result = await execute(graph, graph, flags);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].message).toContain('Files differ from the locked shard');
    expect(await read(destination, header)).toBe(original);
    expect(existsSync(path('.uapkg/state/shard-receipts'))).toBe(false);
  }
});

it('recovers a plain Git plugin without a packaged manifest but rejects a replacement with an existing receipt', async () => {
  const git = join(root, 'plain');
  await mkdir(git);
  await writeFile(join(git, 'Plain.uplugin'), '{}');
  snapshot.mockResolvedValue({ snapshotDir: git });
  const graph = LockfileSchema.parse({
    lockfileVersion: 1,
    packages: {
      plain: {
        version: '1.0.0',
        registry: 'default',
        integrity: await gitSnapshotIntegrity(git),
        git: { ...item.git, plain: true, descriptor: 'Plain.uplugin' },
      },
    },
  });
  const manifest = ProjectManifestSchema.parse(project);
  await successful(graph, null, { manifest });
  const first = await installer.getVerifiedRelease(graph, workspace, 'plain', manifest);
  await rm(path('.uapkg/state'), { recursive: true });
  await successful(graph, graph, { manifest });
  const recovered = await installer.getVerifiedRelease(graph, workspace, 'plain', manifest);
  expect(recovered.activationId).not.toBe(first.activationId);
  await rename(first.installedPath, path('retired'));
  await cp(git, first.installedPath, { recursive: true });
  expect(await execute(graph, graph, { manifest, force: true })).toMatchObject({
    ok: true,
    value: { failed: ['plain'] },
  });
  expect(await readFile(join(first.installedPath, 'Plain.uplugin'), 'utf8')).toBe('{}');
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

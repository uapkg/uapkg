import { expectPluginMount } from './fixtures/pluginMount.ts';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { getRegistryRepoPath, getRegistryMetadataPath } from '@uapkg/registry-core';
import { getRegistryPackagePathSegments } from '@uapkg/registry-schema';
import { expect, it, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { fixtureCli, patchedPluginRoundTrip } from './fixtures/patchedPluginWorkflow.ts';
import { verifyPatchInstallOptions } from './fixtures/patchInstallOptions.ts';
import { verifyWorkspaceRegistryWait } from './fixtures/workspaceRegistryWait.ts';

async function json(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

async function withRegistryProject(
  run: (game: string, checkout: string) => Promise<void>,
  shardFixture: boolean | 'runtime' = false,
) {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-patched-registry-'));
  const game = join(root, 'game'),
    checkout = join(root, 'MeshTools');
  const archives = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const bytes = archives.get(req.url ?? '');
    if (!bytes) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  try {
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await json(join(game, 'uapkg.json'), {
      kind: 'project',
      name: 'game',
      version: '1.0.0',
      dependencies: { terrain: '1.0.0', vehicles: '1.0.0' },
    });
    await json(join(game, 'Game.uproject'), {});
    await json(join(game, '.uapkg/config.json'), {
      registries: { default: { url: url + '/catalog', ref: { type: 'branch', value: 'main' }, ttlSeconds: 86400 } },
    });
    const registry = new CompositionRoot({ cwd: game }).registryCore.getOrCreateRegistry('default');
    if (!registry.ok) throw new Error(JSON.stringify(registry.diagnostics));
    const { id, shortId } = registry.value;
    const repo = getRegistryRepoPath(shortId);
    await json(getRegistryMetadataPath(shortId), {
      registryIdentifier: id,
      lastRegistrySyncAt: Math.floor(Date.now() / 1000),
    });
    await json(join(repo, '.uapkg/registry.meta.json'), {
      schemaVersion: 1,
      registry: { id: '00000000-0000-4000-a000-000000000020', name: 'Local', registryType: 'private' },
    });
    if (shardFixture) {
      const optIn = shardFixture === 'runtime' ? { experimental: { runtimeShardReflection: true } } : {};
      const versions: Record<string, unknown> = {};
      for (const version of ['1.0.0', '2.0.0']) {
        const folder = join(root, 'common-' + version);
        const runtime = shardFixture === 'runtime';
        const build = runtime
          ? {
              publicDependencyModuleNames: ['Json'],
              ...(version === '2.0.0' && { privateDependencyModuleNames: ['Projects'] }),
            }
          : undefined;
        await json(join(folder, 'uapkg.json'), {
          ...optIn,
          kind: 'shard',
          shardType: runtime ? 'runtime' : 'embedded',
          name: 'common',
          version,
          build,
        });
        if (!runtime) {
          await mkdir(join(folder, 'include'));
          await writeFile(join(folder, 'include', 'shard.h'), '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
        }
        if (runtime) {
          await mkdir(join(folder, 'include'), { recursive: true });
          await mkdir(join(folder, 'src'));
          await writeFile(join(folder, 'include/shard.h'), '#pragma once\nnamespace UAPKG_RUNTIME {}\n');
          await writeFile(join(folder, 'src/Step.cpp'), '#include "../include/shard.h"\n');
          if (version === '1.0.0') {
            await mkdir(join(folder, 'include/reflection'));
            await writeFile(
              join(folder, 'include/reflection/Item.h'),
              '#pragma once\n#include "Item.generated.h"\nUSTRUCT() struct UAPKG_EXPORT FItem { GENERATED_BODY() };\n',
            );
          }
        }
        const archive = join(root, version + '.tgz');
        await fixtureCli(folder, ['pack', '--outFile', archive]);
        const bytes = await readFile(archive);
        archives.set('/' + version, bytes);
        versions[version] = {
          ...optIn,
          meta: { publishedAt: 1700000000 },
          releaseFiles: {
            package: {
              url: url + '/' + version,
              integrity: { hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length },
            },
          },
        };
      }
      await json(join(repo, ...getRegistryPackagePathSegments('common')), {
        name: 'common',
        kind: 'shard',
        packageSource: { type: 'git', url: 'https://example.test/common' },
        versions,
      });
      await json(join(game, 'uapkg.json'), { ...optIn, name: 'game', kind: 'project', version: '1.0.0' });
      const shards = { common: '^1' };
      await json(join(checkout, 'uapkg.json'), {
        ...optIn,
        kind: 'plugin',
        name: 'mesh',
        version: '1.0.0',
        dependencies: shards,
      });
      await json(join(checkout, 'Mesh.uplugin'), { FileVersion: 3 });
      const archive = join(root, 'mesh.tgz');
      await fixtureCli(checkout, ['pack', '--outFile', archive]);
      const bytes = await readFile(archive);
      archives.set('/mesh.tgz', bytes);
      await json(join(repo, ...getRegistryPackagePathSegments('mesh')), {
        name: 'mesh',
        packageSource: { type: 'git', url: 'https://example.test/mesh' },
        versions: {
          '1.0.0': {
            ...optIn,
            dependencies: shards,
            meta: { publishedAt: 1700000000 },
            releaseFiles: {
              package: {
                url: url + '/mesh.tgz',
                integrity: { hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length },
              },
            },
          },
        },
      });
      await run(game, checkout);
      return;
    }
    for (const name of ['mesh', 'terrain', 'vehicles']) {
      const plugin = name === 'mesh' ? checkout : join(root, name);
      const version = name === 'mesh' ? '1.4.2' : '1.0.0';
      const dependencies = name === 'mesh' ? {} : { mesh: '^1.4.0' };
      await json(join(plugin, 'uapkg.json'), { kind: 'plugin', name, version, dependencies });
      await json(join(plugin, name + '.uplugin'), { FileVersion: 3, VersionName: version });
      await writeFile(join(plugin, 'asset.txt'), 'pristine registry asset\n');
      const archive = join(root, name + '.tgz');
      await fixtureCli(plugin, ['pack', '--outFile', archive]);
      const bytes = await readFile(archive);
      const resource = '/' + name + '.tgz';
      archives.set(resource, bytes);
      await json(join(repo, ...getRegistryPackagePathSegments(name)), {
        name,
        packageSource: { type: 'git', url: 'https://example.test/source' },
        versions: {
          [version]: {
            dependencies,
            meta: { publishedAt: 1700000000 },
            releaseFiles: {
              package: {
                url: url + resource,
                integrity: { hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length },
              },
            },
          },
        },
      });
    }
    await run(game, checkout);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

it('times out a second workspace writer without interrupting an install waiting for the registry', async () => {
  await withRegistryProject(verifyWorkspaceRegistryWait);
}, 30000);

it('restores the patched registry artifact after unlink and reproduces it in a clean frozen game', async () => {
  await withRegistryProject(patchedPluginRoundTrip);
}, 120000);

function meshProjectState(game: string, linked = false) {
  const paths = ['uapkg.json', 'uapkg.lock', 'Game.uproject', 'Plugins/uapkg/mesh/asset.txt'];
  if (linked) paths.push('Plugins/uapkg/mesh/.uapkg-mount.json');
  return Promise.all(paths.map((path) => readFile(join(game, path))));
}

it('blocks a temporary link through either path to a visible checkout until the alias is removed', async () => {
  await withRegistryProject(async (game, checkout) => {
    await fixtureCli(game, ['install']);
    const installed = join(game, 'Plugins/uapkg/mesh');
    const alias = join(game, 'Plugins/Company/Manual');
    await mkdir(dirname(alias));
    await symlink(checkout, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const original = await meshProjectState(game);
    await writeFile(join(checkout, 'asset.txt'), 'developer copy');
    for (const args of [
      ['link', 'mesh', alias, '--dry-run'],
      ['link', 'mesh', checkout, '--force'],
    ]) {
      const result = JSON.parse(await fixtureCli(game, [...args, '--json'], 1));
      expect(result.diagnostics).toMatchObject([
        {
          code: 'PLUGIN_LINK_DUPLICATE_VISIBLE',
          level: 'error',
          data: {
            packageName: 'mesh',
            descriptor: 'mesh',
            installPath: 'Plugins/uapkg/mesh',
            checkout: '../MeshTools',
            conflicts: ['Plugins/Company/Manual'],
          },
        },
      ]);
      expect(result.diagnostics[0].message).toContain('Plugins/Company/Manual');
      expect(result.diagnostics[0].message).toContain('Plugins/uapkg/mesh');
      expect(await meshProjectState(game)).toEqual(original);
      expect(await realpath(alias)).toBe(await realpath(checkout));
    }
    await unlink(alias);
    await fixtureCli(game, ['link', 'mesh', checkout]);
    await expectPluginMount(installed, checkout);
    expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe('developer copy');
  });
}, 60000);

it('blocks refresh after a duplicate appears but allows unlink to restore the registry release with a warning', async () => {
  await withRegistryProject(async (game, checkout) => {
    await fixtureCli(game, ['install']);
    const installed = join(game, 'Plugins/uapkg/mesh');
    const asset = join(installed, 'asset.txt');
    const pristine = await readFile(asset, 'utf8');
    await writeFile(join(checkout, 'asset.txt'), 'first edit');
    await fixtureCli(game, ['link', 'mesh', checkout]);
    const alias = join(game, 'Plugins/Manual');
    await symlink(checkout, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(checkout, 'asset.txt'), 'pending refresh');
    const linked = await meshProjectState(game, true);
    for (const args of [
      ['install', '--dry-run'],
      ['install'],
      ['sync'],
      ['unlink', 'mesh', '--dry-run'],
      ['unlink', 'mesh'],
    ]) {
      const restoring = args[0] === 'unlink';
      const result = JSON.parse(await fixtureCli(game, [...args, '--json'], restoring ? 0 : 1));
      expect(result.diagnostics).toMatchObject([
        {
          code: 'PLUGIN_LINK_DUPLICATE_VISIBLE',
          level: restoring ? 'warning' : 'error',
          data: { packageName: 'mesh', conflicts: ['Plugins/Manual'] },
        },
      ]);
      expect(await realpath(alias)).toBe(await realpath(checkout));
      expect(await readFile(join(alias, 'asset.txt'), 'utf8')).toBe('pending refresh');
      if (!restoring || args.includes('--dry-run')) expect(await meshProjectState(game, true)).toEqual(linked);
    }
    expect(await readFile(asset, 'utf8')).toBe(pristine);
    expect(JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8')).overrides?.mesh).toBeUndefined();
    await unlink(alias);
    await fixtureCli(game, ['install', '--frozen']);
  });
}, 60000);

it('allows each unlink when additional search paths expose two active checkouts', async () => {
  await withRegistryProject(async (game, checkout) => {
    await fixtureCli(game, ['install']);
    await fixtureCli(game, ['link', 'mesh', checkout]);
    await fixtureCli(game, ['link', 'terrain', join(dirname(checkout), 'terrain')]);
    const descriptor = join(game, 'Game.uproject');
    const roots = ['../MeshTools', '../terrain'];
    await json(descriptor, { ...JSON.parse(await readFile(descriptor, 'utf8')), AdditionalPluginDirectories: roots });
    for (const args of [['install', '--dry-run'], ['install'], ['sync']]) {
      const result = JSON.parse(await fixtureCli(game, [...args, '--json'], 1));
      expect(result.diagnostics).toHaveLength(2);
      for (const packageName of ['mesh', 'terrain'])
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            code: 'PLUGIN_LINK_DUPLICATE_VISIBLE',
            level: 'error',
            data: expect.objectContaining({ packageName }),
          }),
        );
    }
    for (const packageName of ['mesh', 'terrain']) {
      const result = JSON.parse(await fixtureCli(game, ['unlink', packageName, '--json']));
      expect(result.diagnostics).toMatchObject([
        { code: 'PLUGIN_LINK_DUPLICATE_VISIBLE', level: 'warning', data: { packageName } },
      ]);
      expect(JSON.parse(await readFile(descriptor, 'utf8')).AdditionalPluginDirectories).toEqual(roots);
    }
  });
}, 60000);

it('detects a cycle across linked checkouts while retaining the upstream lock', async () => {
  await withRegistryProject(async (game, checkout) => {
    const file = join(game, 'uapkg.json');
    const base = JSON.parse(await readFile(file, 'utf8'));
    const plugin = join(checkout, 'uapkg.json');
    await json(plugin, { ...JSON.parse(await readFile(plugin, 'utf8')), peerDependencies: { terrain: '^1' } });
    const terrain = join(dirname(checkout), 'terrain');
    const linked = join(terrain, 'uapkg.json');
    // The linked terrain checkout removes the back edge. Its upstream release still depends on mesh.
    await json(linked, { ...JSON.parse(await readFile(linked, 'utf8')), dependencies: {} });
    await json(file, { ...base, overrides: { mesh: 'link:../MeshTools', terrain: 'link:../terrain' } });
    await fixtureCli(game, ['install', '--json']);
    const before = await readFile(join(game, 'uapkg.lock'), 'utf8');
    expect(JSON.parse(before).packages.terrain.dependencies.mesh).toBe('1.4.2');
    await json(linked, { ...JSON.parse(await readFile(linked, 'utf8')), dependencies: { mesh: '^1' } });
    const rejected = await fixtureCli(game, ['install', '--force', '--json'], 1);
    expect(rejected).toMatch(/mesh → terrain → mesh|terrain → mesh → terrain/);
    expect(await readFile(join(game, 'uapkg.lock'), 'utf8')).toBe(before);
  });
}, 120000);

it('refuses to restore a redirected link at a custom plugin path even with force', async () => {
  await withRegistryProject(async (game, checkout) => {
    const file = join(game, 'uapkg.json');
    const base = JSON.parse(await readFile(file, 'utf8'));
    const mesh = { version: '1.4.2', path: 'Plugins/Custom/Mesh' };
    await json(file, { ...base, overrides: { mesh: { ...mesh, link: '../MeshTools' } } });
    await fixtureCli(game, ['install', '--json']);
    const dest = join(game, mesh.path);
    const other = join(dirname(checkout), 'terrain');
    await rename(dest, dest + '-original');
    await symlink(other, dest, process.platform === 'win32' ? 'junction' : 'dir');
    await json(file, { ...base, overrides: { mesh } });
    expect(await fixtureCli(game, ['install', '--force', '--json'], 1)).toContain('INSTALL_PATH_INVALID');
    expect(await realpath(dest)).toBe(await realpath(other));
    expect(JSON.parse(await readFile(join(dest + '-original', '.uapkg-mount.json'), 'utf8')).source).toBe(
      await realpath(checkout),
    );
  });
}, 120000);

it('skips unused or conflicting registry patches only for the requested install', async () => {
  await withRegistryProject(verifyPatchInstallOptions);
}, 120000);

it('retains authored aliases during shard add and update without pinning aliases globally', async () => {
  await withRegistryProject(async (game) => {
    const file = join(game, 'uapkg.json');
    const manifest = async () => JSON.parse(await readFile(file, 'utf8'));
    await json(file, { ...(await manifest()), dependencies: { common: { version: '^2', alias: 'LocalCommon' } } });
    await fixtureCli(game, ['add', 'common@^1']);
    expect((await manifest()).dependencies.common).toEqual({ version: '^1', alias: 'LocalCommon' });
    await fixtureCli(game, ['update', 'common@^2']);
    expect((await manifest()).dependencies.common).toEqual({ version: '^2', alias: 'LocalCommon' });
    await fixtureCli(game, ['add', 'common@2.0.0', '--pin']);
    const pinned = await manifest();
    expect(pinned.dependencies.common).toEqual({ version: '2.0.0', alias: 'LocalCommon' });
    expect(pinned.overrides.common).toBe('2.0.0');
    await fixtureCli(game, ['install', '--frozen']);
  }, true);
}, 120000);

it('packs, resolves, installs and updates shards through a private registry fixture', async () => {
  await withRegistryProject(async (game, checkout) => {
    const manifest = async () => JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8'));
    const before = await manifest();
    await fixtureCli(game, ['add', 'common', '--dry-run', '--json']);
    expect(await manifest()).toEqual(before);
    await fixtureCli(game, ['add', 'common']);
    expect((await manifest()).dependencies).toEqual({ common: '^2.0.0' });
    await fixtureCli(game, ['add', 'common@^1']);
    expect((await manifest()).dependencies).toEqual({ common: '^1' });
    expect(await manifest()).not.toHaveProperty('shards');
    await fixtureCli(game, ['add', 'common@^1']);
    const readLock = async () => JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const lock = await readLock();
    const first = lock.rootShards.common;
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(lock.shards[first].version).toBe('1.0.0');
    const common = join(game, 'Plugins/uapkg/.shards/common');
    const header = join(common, '1.0.0-' + first.slice(0, 8), 'include/shard.h');
    await fixtureCli(game, ['install', '--frozen']);
    // The recorded bytes are unchanged, but an altered catalog now claims a new child.
    const source = new CompositionRoot({ cwd: game }).registryCore.getOrCreateRegistry('default');
    if (!source.ok) throw new Error('Fixture registry unavailable.');
    const file = join(getRegistryRepoPath(source.value.shortId), ...getRegistryPackagePathSegments('common'));
    const catalog = JSON.parse(await readFile(file, 'utf8'));
    catalog.versions['1.0.0'].dependencies = { common: '^2' };
    await json(file, catalog);
    expect(await fixtureCli(game, ['install', '--json'], 1)).toContain('Cached shard manifest disagrees');
    expect(await readLock()).toEqual(lock);
    delete catalog.versions['1.0.0'].dependencies;
    await json(file, catalog);
    await writeFile(header, '// my changes\nnamespace UAPKG_EMBEDDED {}');
    const updated = JSON.parse(await fixtureCli(game, ['update', 'common@^2', '--json']));
    expect(updated.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHARD_MODIFIED' }));
    const after = await readLock();
    expect(after.shards[after.rootShards.common].version).toBe('2.0.0');
    const latest = join(common, '2.0.0-' + after.rootShards.common.slice(0, 8), 'include/shard.h');
    expect(await readFile(latest, 'utf8')).toContain('#pragma once');
    expect(await readFile(header, 'utf8')).toContain('my changes');
    await fixtureCli(game, ['install', '--frozen']);
    await fixtureCli(game, ['add', 'mesh']);
    expect((await manifest()).dependencies).toEqual({ mesh: '^1.0.0', common: '^2' });
    const linked = await readLock();
    expect(linked.packages.mesh.shards.common).toBe(first);
    expect(linked.rootShards.common).not.toBe(first);
    await fixtureCli(game, ['link', 'mesh', checkout]);
    await fixtureCli(game, ['install']);
    await fixtureCli(game, ['unlink', 'mesh']);
    expect(await readLock()).toEqual(linked);
    await fixtureCli(game, ['install', '--frozen'], 1);
    await writeFile(header, '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
    await fixtureCli(game, ['install', '--frozen']);
  }, true);
}, 60000);

it('installs two runtime releases, rebinds a selected link and deduplicates an override', async () => {
  await withRegistryProject(async (game, checkout) => {
    const modules = async () =>
      (await readdir(join(game, 'Source/UapkgShardRuntime'))).filter((name) => name.startsWith('UapkgRt_'));
    const read = (path: string) => readFile(join(game, path), 'utf8');
    const graph = async () => JSON.parse(await read('.uapkg/state/shards/bindings.json'));
    await fixtureCli(game, ['add', 'mesh']);
    const first = (await graph()).consumers[0].shards.common;
    const facade = (key: string) => read(`.uapkg/state/shards/${key}/binding.h`);
    expect((await graph()).nodes[first].modules).toContain('CoreUObject');
    const generated = await readdir(join(game, 'Source/UapkgShardRuntime/UapkgRt_' + first, 'Public'));
    expect(generated).toHaveLength(1);
    expect(await read(`.uapkg/state/shards/${first}/include/uapkg/common/Item.h`)).toContain(generated[0]);
    expect(await read(`Source/UapkgShardRuntime/UapkgRt_${first}/Public/${generated[0]}`)).toContain(
      `FUapkg${first}_Item`,
    );
    expect(await facade(first)).toContain(`= ::uapkg_runtime_${first};`);
    expect(await read(`.uapkg/state/shards/${first}/runtime.h`)).toContain(
      `#define UAPKG_RUNTIME uapkg_runtime_${first}`,
    );
    expect(await fixtureCli(game, ['link', 'mesh', checkout])).not.toContain('finish installing project dependencies');
    await fixtureCli(game, ['unlink', 'mesh']);
    await fixtureCli(game, ['add', 'common']);
    const bindings = await graph();
    const second = bindings.consumers[0].shards.common;
    expect(second).not.toBe(first);
    expect(await modules()).toHaveLength(2);
    expect(await facade(second)).toContain(`= ::uapkg_runtime_${second};`);
    expect(bindings.nodes[second].modules).toEqual(['UapkgRt_' + second, 'Core', 'Json']);
    expect(bindings.nodes[first].build.privateDependencyModuleNames).toBeUndefined();
    expect(bindings.nodes[second].build).toMatchObject({ privateDependencyModuleNames: ['Projects'] });
    const pin = JSON.parse(await read('uapkg.lock'));
    const dev = join(game, '../common-2.0.0');
    await fixtureCli(game, ['link', 'common@^2', dev]);
    expect(await read(`.uapkg/state/shards/${second}/runtime.h`)).toContain('common-2.0.0/include/shard.h');
    // A qualified override records its selector while preserving both upstream pins.
    const linked = JSON.parse(await read('uapkg.lock'));
    expect(linked.rootShards).toEqual(pin.rootShards);
    expect(linked.shards).toMatchObject(pin.shards);
    await fixtureCli(game, ['install', '--frozen'], 1);
    await fixtureCli(game, ['unlink', 'common@^2']);
    await fixtureCli(game, ['install', '--frozen']);
    expect(JSON.parse(await read('uapkg.lock'))).toEqual(pin);
    expect(await read(`.uapkg/state/shards/${second}/runtime.h`)).toContain('.shards/common/2.0.0-');
    await json(join(game, 'uapkg.json'), {
      ...JSON.parse(await read('uapkg.json')),
      overrides: { 'common@^1': '2.0.0' },
    });
    await fixtureCli(game, ['install']);
    expect(await modules()).toEqual(['UapkgRt_' + second]);
    expect((await graph()).consumers[1].shards.common).toBe(second);
    await fixtureCli(game, ['install', '--frozen']);
  }, 'runtime');
}, 60000);

it('syncs new directories and SDK files of a linked plugin offline with no shards and a suspended patch', async () => {
  await withRegistryProject(async (game, checkout) => {
    const installed = join(game, 'Plugins/uapkg/mesh');
    const sdk = 'Binaries/ThirdParty/Win64/Library.dll';
    const lockPath = join(game, 'uapkg.lock');
    const manifestPath = join(game, 'uapkg.json');
    await fixtureCli(game, ['install']);
    await writeFile(join(installed, 'asset.txt'), 'project patch\n');
    await fixtureCli(game, ['patch', 'update', 'mesh']);
    const lock = await readFile(lockPath);
    expect(JSON.parse(lock.toString()).shards ?? {}).toEqual({});
    const patches = JSON.parse(await readFile(manifestPath, 'utf8')).patchedDependencies;
    const patchPath = join(game, Object.values<string>(patches)[0]!);
    const patch = await readFile(patchPath);

    await mkdir(dirname(join(checkout, sdk)), { recursive: true });
    await writeFile(join(checkout, sdk), 'sdk-one');
    await fixtureCli(game, ['link', 'mesh', checkout]);
    const linkedManifest = await readFile(manifestPath);
    await writeFile(join(checkout, sdk), 'sdk-two');
    expect(await readFile(join(installed, sdk), 'utf8')).toBe('sdk-one');
    await mkdir(join(checkout, 'CustomData'));
    await writeFile(join(checkout, 'CustomData/Probe.txt'), 'new');
    const profile = process.env[INTERNAL_PROFILE_HOME_ENV];
    const registry = vi.spyOn(CompositionRoot.prototype, 'registryCore', 'get');
    try {
      vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(game, '../empty-profile'));
      const summary = JSON.parse(await fixtureCli(game, ['sync', '--json']));
      expect(summary).toMatchObject({ status: 'ok', data: { shards: 0, runtimes: 0 } });
      expect(registry).not.toHaveBeenCalled();
    } finally {
      registry.mockRestore();
      vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, profile);
    }
    expect(await realpath(join(installed, 'CustomData'))).toBe(await realpath(join(checkout, 'CustomData')));
    await writeFile(join(checkout, 'CustomData/Probe.txt'), 'live');
    expect(await readFile(join(installed, 'CustomData/Probe.txt'), 'utf8')).toBe('live');
    expect(await readFile(join(installed, sdk), 'utf8')).toBe('sdk-two');
    expect(await readFile(lockPath)).toEqual(lock);
    expect(await readFile(patchPath)).toEqual(patch);
    expect(await readFile(manifestPath)).toEqual(linkedManifest);
    const mesh = JSON.parse(await fixtureCli(game, ['list', '--json'])).data.plugins.mesh;
    expect(mesh).toMatchObject({ link: { state: 'linked' }, patch: { state: 'suspended' } });
    expect(mesh.link.needsSync).toBeUndefined();
    await fixtureCli(game, ['unlink', 'mesh']);
    expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe('project patch\n');
    expect(await readFile(join(checkout, sdk), 'utf8')).toBe('sdk-two');
  });
}, 60000);

it('syncs installed registry shards without consulting either cached or remote registry metadata', async () => {
  await withRegistryProject(async (game) => {
    await fixtureCli(game, ['add', 'mesh']);
    await fixtureCli(game, ['add', 'common']);
    const read = (file: string) => readFile(join(game, file), 'utf8');
    const lock = await read('uapkg.lock');
    const declarations = await read('uapkg.json');
    const registry = vi.spyOn(CompositionRoot.prototype, 'registryCore', 'get');
    try {
      const refresh = async () => {
        const summary = JSON.parse(await fixtureCli(game, ['sync', '--json']));
        expect(summary).toMatchObject({ status: 'ok', data: { shards: 2, runtimes: 2, consumers: 2 } });
        expect(registry).not.toHaveBeenCalled();
      };
      await refresh();
      vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(game, '../empty-profile'));
      await refresh();
    } finally {
      registry.mockRestore();
    }
    expect(await read('uapkg.lock')).toBe(lock);
    expect(await read('uapkg.json')).toBe(declarations);
  }, 'runtime');
}, 60000);

it.each(['mesh', 'mesh@^1'])(
  'syncs an unchanged shard graph after plugin link and unlink for %s without reinstalling',
  async (selector) => {
    await withRegistryProject(async (game, checkout) => {
      await fixtureCli(game, ['add', 'mesh']);
      const read = (file: string) => readFile(join(game, file), 'utf8');
      const consumer = async () => JSON.parse(await read('.uapkg/state/shards/bindings.json')).consumers[0];
      const initial = await consumer();
      const refresh = async (target: string) => {
        const lock = await read('uapkg.lock');
        const manifest = await read('uapkg.json');
        expect(JSON.parse(await fixtureCli(game, ['sync', '--json'])).data).toMatchObject({
          shards: 1,
          runtimes: 1,
          consumers: 1,
        });
        const current = await consumer();
        expect(current.shards).toEqual(initial.shards);
        if (target === checkout) await expectPluginMount(join(game, current.directory), target);
        else expect(await realpath(join(game, current.directory))).toBe(await realpath(target));
        expect(await read('uapkg.lock')).toBe(lock);
        expect(await read('uapkg.json')).toBe(manifest);
      };
      await fixtureCli(game, ['link', selector, checkout]);
      await refresh(checkout);
      await fixtureCli(game, ['unlink', selector]);
      await refresh(join(game, initial.directory));
    }, 'runtime');
  },
  60000,
);

it('syncs a saved shard patch, changed digest and removal without reinstalling', async () => {
  await withRegistryProject(async (game) => {
    await fixtureCli(game, ['add', 'common']);
    const read = (file: string) => readFile(join(game, file), 'utf8');
    const entry = JSON.parse(await fixtureCli(game, ['list', '--shards', '--json'])).data.shards[0];
    const source = join(game, entry.path, 'src/Extra.cpp');
    const wrappers = async () =>
      (await readdir(join(game, 'Source/UapkgShardRuntime', entry.runtime, 'Private'))).filter((file) =>
        file.endsWith('.cxx'),
      );
    const refresh = async (count: number) => {
      const lock = await read('uapkg.lock');
      expect(JSON.parse(lock).rootShards.common).toBe(entry.id);
      await fixtureCli(game, ['sync']);
      expect(await wrappers()).toHaveLength(count);
      expect(await read('uapkg.lock')).toBe(lock);
      return JSON.parse(lock).shards[entry.id].patch;
    };
    expect(await wrappers()).toHaveLength(1);
    await writeFile(source, '// extra translation unit\n');
    await fixtureCli(game, ['patch', 'update', 'common']);
    const saved = await refresh(2);
    expect(saved.digest).toBeTruthy();
    const declared = await read('uapkg.json');
    const withoutPatch = { ...JSON.parse(declared), patchedDependencies: undefined };
    await writeFile(join(game, 'uapkg.json'), JSON.stringify(withoutPatch));
    expect(await fixtureCli(game, ['sync', '--json'], 1)).toContain('uapkg install');
    await writeFile(join(game, 'uapkg.json'), declared);
    await writeFile(source, '// changed translation unit\n');
    await fixtureCli(game, ['patch', 'update', 'common']);
    expect((await refresh(2)).digest).not.toBe(saved.digest);
    await fixtureCli(game, ['patch', 'remove', 'common']);
    expect(await refresh(1)).toBeUndefined();
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 'runtime');
}, 60000);

it('does not suggest an exact selector shared by two vendored registry sources', async () => {
  await withRegistryProject(async (game) => {
    const config = join(game, '.uapkg/config.json');
    const { registries } = JSON.parse(await readFile(config, 'utf8'));
    await json(config, {
      registries: { ...registries, mirror: { ...registries.default, url: registries.default.url + '-mirror' } },
    });
    const core = new CompositionRoot({ cwd: game }).registryCore;
    const original = core.getOrCreateRegistry('default');
    const mirror = core.getOrCreateRegistry('mirror');
    if (!original.ok || !mirror.ok) throw new Error('Missing fixture registry.');
    const { id, shortId } = mirror.value;
    const repo = getRegistryRepoPath(shortId);
    await json(getRegistryMetadataPath(shortId), {
      registryIdentifier: id,
      lastRegistrySyncAt: Math.floor(Date.now() / 1000),
    });
    await json(join(repo, '.uapkg/registry.meta.json'), {
      schemaVersion: 1,
      registry: { id: '00000000-0000-4000-a000-000000000021', name: 'Mirror', registryType: 'private' },
    });
    const segments = getRegistryPackagePathSegments('common');
    const common = JSON.parse(await readFile(join(getRegistryRepoPath(original.value.shortId), ...segments), 'utf8'));
    await json(join(repo, ...segments), common);
    await json(join(game, 'uapkg.json'), {
      name: 'game',
      kind: 'project',
      version: '1.0.0',
      vendor: true,
      dependencies: { mesh: { version: '^1', registry: 'default' }, common: { version: '^1', registry: 'mirror' } },
    });
    await fixtureCli(game, ['install']);
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    expect(lock.rootShards.common).not.toBe(lock.packages.mesh.shards.common);
    const header = join(
      game,
      'Plugins/uapkg/.shards/common',
      '1.0.0-' + lock.rootShards.common.slice(0, 8),
      'include/shard.h',
    );
    await writeFile(header, '// dirty\n');
    const blocked = await fixtureCli(game, ['vendor', 'verify', '--json'], 1);
    expect(blocked).toContain('Multiple sources match common@1.0.0');
    expect(blocked).not.toContain('patch update');
    expect(await fixtureCli(game, ['patch', 'update', 'common@1.0.0', '--json'], 1)).toContain(
      'Multiple sources match',
    );
    expect(await readFile(header, 'utf8')).toBe('// dirty\n');
  }, true);
}, 60000);

it('only recommends an unambiguous vendored patch when other sources are clean', async () => {
  await withRegistryProject(async (game) => {
    await json(join(game, 'uapkg.json'), {
      name: 'game',
      kind: 'project',
      version: '1.0.0',
      vendor: true,
      dependencies: { mesh: '^1', common: '^2' },
    });
    await fixtureCli(game, ['install']);
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const header = (id: string) =>
      join(game, 'Plugins/uapkg/.shards/common', lock.shards[id].version + '-' + id.slice(0, 8), 'include/shard.h');
    const one = header(lock.packages.mesh.shards.common);
    const two = header(lock.rootShards.common);
    const original = await readFile(one, 'utf8');
    await writeFile(one, '// one\n' + original);
    await writeFile(two, '// two\n' + original);
    const blocked = await fixtureCli(game, ['vendor', 'verify', '--json'], 1);
    expect(blocked).toContain('one package at a time');
    expect(blocked).not.toContain('patch update');
    expect(await fixtureCli(game, ['patch', 'update', 'common', '--json'], 1)).toContain('Choose the exact package');
    expect(await fixtureCli(game, ['patch', 'update', 'common@2.0.0', '--json'], 1)).toContain(
      'Save that edit separately',
    );
    await writeFile(one, original);
    expect(await fixtureCli(game, ['sync', '--index', '--json'], 1)).toContain('uapkg patch update common@2.0.0');
    await fixtureCli(game, ['patch', 'update', 'common@2.0.0']);
    await fixtureCli(game, ['vendor', 'verify']);
  }, true);
}, 60000);

it('keeps registry shard patches isolated by version and suspends them for a development link', async () => {
  await withRegistryProject(async (game) => {
    const lock = async () => JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const manifest = async () => JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8'));
    const save = async (overrides: unknown) => json(join(game, 'uapkg.json'), { ...(await manifest()), overrides });
    await json(join(game, 'uapkg.json'), {
      ...(await manifest()),
      dependencies: { mesh: '^1', common: '^2' },
    });
    await fixtureCli(game, ['install']);
    const before = await lock();
    const v1 = before.packages.mesh.shards.common;
    const v2 = before.rootShards.common;
    const dir = (id: string) =>
      join(game, 'Plugins/uapkg/.shards/common', before.shards[id].version + '-' + id.slice(0, 8));
    const header = (id: string) => join(dir(id), 'include/shard.h');
    const original = await readFile(header(v1), 'utf8');
    const extra = join(dir(v2), 'include/extra.h');
    await writeFile(header(v1), '// one\n' + original);
    await writeFile(header(v2), '// two\n' + original);
    await writeFile(extra, '// extra\n');
    expect(await fixtureCli(game, ['patch', 'update', 'common', '--json'], 1)).toContain('Choose the exact package');
    for (const selector of ['common@1.0.0', 'common@2.0.0']) {
      const preview = JSON.parse(await fixtureCli(game, ['patch', 'status', selector, '--diff', '--json']));
      expect(preview.data.changes[0].diff).toBeTruthy();
      await fixtureCli(game, ['patch', 'update', selector]);
    }
    const saved = await lock();
    expect(saved.shards[v1].patch.registryId).toBeTruthy();
    expect(saved.shards[v2].patch.path).not.toBe(saved.shards[v1].patch.path);
    expect(Object.keys((await manifest()).patchedDependencies)).toHaveLength(2);
    const shown = JSON.parse(await fixtureCli(game, ['patch', 'show', 'common@2.0.0', '--json']));
    expect(shown.data.patches).toHaveLength(1);
    expect(shown.data.patches[0].files).toHaveLength(2);
    await fixtureCli(game, ['install', '--frozen']);
    await fixtureCli(game, ['patch', 'remove', 'common@2.0.0', '--include', 'include/extra.h']);
    await expect(readFile(extra)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(header(v2), 'utf8')).toContain('// two');
    await fixtureCli(game, ['install', '--frozen']);
    const patch = join(game, saved.shards[v1].patch.path);
    const valid = await readFile(patch, 'utf8');
    await writeFile(patch, 'bad patch');
    await fixtureCli(game, ['install', '--frozen'], 1);
    await save({ 'common@^1': 'link:../common-1.0.0' });
    await fixtureCli(game, ['install']);
    const linked = JSON.parse(await fixtureCli(game, ['patch', 'status', 'common@1.0.0', '--json']));
    expect(linked.data).toMatchObject({ linked: true, suspended: true });
    expect((await lock()).shards[v1].patch).toEqual(saved.shards[v1].patch);
    await fixtureCli(game, ['patch', 'update', 'common@1.0.0'], 1);
    expect(await readFile(join(game, '../common-1.0.0/include/shard.h'), 'utf8')).toBe(original);
    await writeFile(patch, valid);
    await save(undefined);
    await fixtureCli(game, ['install']);
    await writeFile(header(v1), '// unsaved\n' + original);
    const blocked = await fixtureCli(game, ['patch', 'remove', 'common@1.0.0', '--dry-run', '--json'], 1);
    expect(blocked).toContain('uapkg patch remove common@1.0.0 --force');
    expect((await lock()).shards[v1].patch).toEqual(saved.shards[v1].patch);
    await fixtureCli(game, ['patch', 'remove', 'common@1.0.0'], 1);
    expect(await readFile(header(v1), 'utf8')).toContain('// unsaved');
    await fixtureCli(game, ['patch', 'remove', 'common@1.0.0', '--force']);
    expect(await readFile(header(v1), 'utf8')).toBe(original);
    expect((await lock()).shards[v1].patch).toBeUndefined();
    expect((await lock()).shards[v2].patch).toBeDefined();
    expect(await readFile(header(v2), 'utf8')).toContain('// two');
    await fixtureCli(game, ['install', '--frozen']);
  }, true);
}, 60000);

it('keeps qualified plugin links attached until the matching selector is unlinked', async () => {
  await withRegistryProject(async (game, checkout) => {
    await fixtureCli(game, ['install']);
    const installed = join(game, 'Plugins/uapkg/mesh/asset.txt');
    const pristine = await readFile(installed, 'utf8');
    await writeFile(join(checkout, 'asset.txt'), 'temporary checkout');
    await fixtureCli(game, ['link', 'mesh@^1', checkout]);
    expect(await readFile(installed, 'utf8')).toBe('temporary checkout');
    expect(await fixtureCli(game, ['unlink', 'mesh', '--json'], 1)).toContain('uapkg unlink mesh@^1');
    expect(await readFile(installed, 'utf8')).toBe('temporary checkout');
    await fixtureCli(game, ['unlink', 'mesh@^1']);
    expect(await readFile(installed, 'utf8')).toBe(pristine);
    await fixtureCli(game, ['install', '--frozen']);
  });
}, 60000);

it('pins, overrides and links a single shard version while preserving the other consumer', async () => {
  await withRegistryProject(async (game) => {
    const read = async (name: string) => JSON.parse(await readFile(join(game, name), 'utf8'));
    const lock = () => read('uapkg.lock');
    const project = () => read('uapkg.json');
    const save = (manifest: unknown) => json(join(game, 'uapkg.json'), manifest);
    await fixtureCli(game, ['add', 'common@1.0.0', '--pin']);
    expect((await project()).overrides).toEqual({ common: '1.0.0' });
    await fixtureCli(game, ['install', '--frozen']);
    await fixtureCli(game, ['remove', 'common']);
    expect((await project()).overrides).toBeUndefined();
    await fixtureCli(game, ['add', 'mesh']);
    await fixtureCli(game, ['add', 'common@^2']);
    const initial = await lock();
    const v1 = initial.packages.mesh.shards.common;
    const v2 = initial.rootShards.common;
    const cache = join(game, 'Plugins/uapkg/.shards/common');
    const defaultHeader = join(cache, '2.0.0-' + v2.slice(0, 8), 'include/shard.h');
    const installed = await readFile(defaultHeader, 'utf8');
    const base = await project();
    const path = 'ThirdParty/CustomCommon';
    const byVersion = { 'common@^2': { version: '2.0.0', path } };
    await save({ ...base, overrides: byVersion });
    await fixtureCli(game, ['install']);
    expect((await lock()).shards[v2].path).toBe(path);
    const source = join(game, path, 'include/shard.h');
    const upstream = await readFile(source, 'utf8');
    expect(upstream).toBe(installed);
    await expect(readFile(defaultHeader)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(cache, '1.0.0-' + v1.slice(0, 8), 'include/shard.h'), 'utf8')).toContain('#pragma once');
    await fixtureCli(game, ['install', '--frozen']);
    const checkout = join(game, '../CommonDev');
    await json(join(checkout, 'uapkg.json'), {
      kind: 'shard',
      shardType: 'embedded',
      name: 'common',
      version: '2.0.0',
    });
    await mkdir(join(checkout, 'include'));
    const header = join(checkout, 'include/shard.h');
    await writeFile(header, upstream + '// local\n');
    const before = await lock();
    await fixtureCli(game, ['link', 'common@^2', checkout, '--dry-run']);
    expect((await project()).overrides).toEqual(byVersion);
    const result = JSON.parse(await fixtureCli(game, ['link', 'common@^2', checkout, '--json']));
    expect(result.data).toMatchObject({ kind: 'shard', link: '../CommonDev' });
    expect((await project()).overrides['common@^2']).toEqual({ ...byVersion['common@^2'], link: '../CommonDev' });
    expect(await lock()).toEqual(before);
    const list = JSON.parse(await fixtureCli(game, ['list', '--json']));
    expect(list.data.shardLinks).toEqual({ [v2]: '../CommonDev' });
    expect(await fixtureCli(game, ['install', '--frozen', '--json'], 1)).toContain('LINK_OVERRIDE_FROZEN');
    await fixtureCli(game, ['install']);
    expect((await lock()).packages.mesh.shards.common).toBe(v1);
    await fixtureCli(game, ['unlink', 'common@^2']);
    expect((await project()).overrides).toEqual(byVersion);
    expect(await readFile(source, 'utf8')).toBe(upstream);
    expect(await readFile(header, 'utf8')).toBe(upstream + '// local\n');
    await fixtureCli(game, ['install', '--frozen']);

    await save({ ...base, overrides: { 'common@1.0.0': '2.0.0' } });
    const overridden = JSON.parse(await fixtureCli(game, ['install', '--json']));
    expect(overridden.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'OVERRIDE_RANGE_MISMATCH', level: 'warning' }),
    );
    const collapsed = await lock();
    expect(collapsed.packages.mesh.shards.common).toBe(v2);
    expect(Object.keys(collapsed.shards)).toHaveLength(1);
    await fixtureCli(game, ['install', '--frozen']);
    await save(base);
    await fixtureCli(game, ['install', '--frozen'], 1);
    await fixtureCli(game, ['install']);
    expect(await lock()).toEqual(initial);
    expect(await readFile(defaultHeader, 'utf8')).toBe(installed);
  }, true);
}, 90000);

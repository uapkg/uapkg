import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { getRegistryRepoPath, getRegistryMetadataPath } from '@uapkg/registry-core';
import { getRegistryPackagePathSegments } from '@uapkg/registry-schema';
import { expect, it, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { fixtureCli, patchedPluginRoundTrip } from './fixtures/patchedPluginWorkflow.ts';
import { verifyPatchInstallOptions } from './fixtures/patchInstallOptions.ts';

async function json(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

async function withRegistryProject(run: (game: string, checkout: string) => Promise<void>, shardFixture = false) {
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
      const versions: Record<string, unknown> = {};
      for (const version of ['1.0.0', '2.0.0']) {
        const folder = join(root, 'common-' + version);
        await json(join(folder, 'uapkg.json'), { kind: 'shard', name: 'common', version });
        await mkdir(join(folder, 'include'));
        await writeFile(join(folder, 'include', 'shard.h'), '#pragma once\nnamespace UAPKG_SHARD_NAMESPACE {}\n');
        const archive = join(root, version + '.tgz');
        await fixtureCli(folder, ['pack', '--outFile', archive]);
        const bytes = await readFile(archive);
        archives.set('/' + version, bytes);
        versions[version] = {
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
      await json(join(game, 'uapkg.json'), { name: 'game', kind: 'project', version: '1.0.0' });
      const shards = { common: '^1' };
      await json(join(checkout, 'uapkg.json'), { kind: 'plugin', name: 'mesh', version: '1.0.0', shards });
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
            shards,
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

it('restores the patched registry artifact after unlink and reproduces it in a clean frozen game', async () => {
  await withRegistryProject(patchedPluginRoundTrip);
}, 120000);

it('skips unused or conflicting registry patches only for the requested install', async () => {
  await withRegistryProject(verifyPatchInstallOptions);
}, 120000);

it('packs, resolves, installs and updates shards through a private registry fixture', async () => {
  await withRegistryProject(async (game, checkout) => {
    const manifest = async () => JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8'));
    const before = await manifest();
    expect(await fixtureCli(game, ['add', 'mesh', '--shard', '--json'], 1)).toContain('PACKAGE_KIND_MISMATCH');
    expect(await fixtureCli(game, ['add', 'common', '--dev', '--json'], 1)).toContain('Shards do not support');
    await fixtureCli(game, ['add', 'common', '--dry-run', '--json']);
    expect(await manifest()).toEqual(before);
    await fixtureCli(game, ['add', 'common']);
    expect((await manifest()).shards).toEqual({ common: '^2.0.0' });
    await fixtureCli(game, ['add', 'common@^1']);
    expect((await manifest()).shards).toEqual({ common: '^1' });
    expect((await manifest()).dependencies).toBeUndefined();
    await fixtureCli(game, ['add', 'common@^1', '--shard']);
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
    catalog.versions['1.0.0'].shards = { common: '^2' };
    await json(file, catalog);
    expect(await fixtureCli(game, ['install', '--json'], 1)).toContain('Cached shard manifest disagrees');
    expect(await readLock()).toEqual(lock);
    delete catalog.versions['1.0.0'].shards;
    await json(file, catalog);
    await writeFile(header, '// my changes\nnamespace UAPKG_SHARD_NAMESPACE {}');
    const updated = JSON.parse(await fixtureCli(game, ['update', 'common@^2', '--shard', '--json']));
    expect(updated.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHARD_MODIFIED' }));
    const after = await readLock();
    expect(after.shards[after.rootShards.common].version).toBe('2.0.0');
    const latest = join(common, '2.0.0-' + after.rootShards.common.slice(0, 8), 'include/shard.h');
    expect(await readFile(latest, 'utf8')).toContain('#pragma once');
    expect(await readFile(header, 'utf8')).toContain('my changes');
    await fixtureCli(game, ['install', '--frozen']);
    await fixtureCli(game, ['add', 'mesh']);
    expect((await manifest()).dependencies).toEqual({ mesh: '^1.0.0' });
    const linked = await readLock();
    expect(linked.packages.mesh.shards.common).toBe(first);
    expect(linked.rootShards.common).not.toBe(first);
    await fixtureCli(game, ['link', 'mesh', checkout]);
    await fixtureCli(game, ['install']);
    await fixtureCli(game, ['unlink', 'mesh']);
    expect(await readLock()).toEqual(linked);
    await fixtureCli(game, ['install', '--frozen'], 1);
    await writeFile(header, '#pragma once\nnamespace UAPKG_SHARD_NAMESPACE {}\n');
    await fixtureCli(game, ['install', '--frozen']);
  }, true);
}, 60000);

it('keeps registry shard patches isolated by version and suspends them for a development link', async () => {
  await withRegistryProject(async (game) => {
    const lock = async () => JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const manifest = async () => JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8'));
    const save = async (overrides: unknown) => json(join(game, 'uapkg.json'), { ...(await manifest()), overrides });
    await json(join(game, 'uapkg.json'), {
      ...(await manifest()),
      dependencies: { mesh: '^1' },
      shards: { common: '^2' },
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
    await fixtureCli(game, ['remove', '--shard', 'common']);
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
    await json(join(checkout, 'uapkg.json'), { kind: 'shard', name: 'common', version: '2.0.0' });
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

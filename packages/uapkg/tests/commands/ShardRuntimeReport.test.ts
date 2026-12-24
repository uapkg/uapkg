import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV, sha256 } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const project = { name: 'game', kind: 'project', version: '1.0.0' };
const bindings = '.uapkg/state/shards/bindings.json';
function put(path: string, data: unknown) {
  const file = join(game, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}
async function report(args: string[], expected = 0) {
  return JSON.parse(await fixtureCli(game, [...args, '--json'], expected));
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-report-'));
  game = join(root, 'Game');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  vi.stubEnv('UAPKG_OFFLINE', '1');
  put('Game.uproject', { FileVersion: 3 });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([false, true])('reports locked consumers by version and selected workspace (vendor=%s)', async (vendor) => {
  put('uapkg.json', {
    ...project,
    vendor,
    dependencies: { common: 'local:Shards/v1' },
    workspaces: ['Plugins/A', 'Plugins/B'],
  });
  for (const [name, version] of [
    ['A', '1.0.0'],
    ['B', '2.0.0'],
  ]) {
    const dir = 'Plugins/' + name;
    put(dir + '/' + name + '.uplugin', { FileVersion: 3 });
    put(dir + '/uapkg.json', {
      kind: 'plugin',
      name: name.toLowerCase(),
      version,
      dependencies: { pricing: 'local:../../Shards/' + name },
    });
    const common = 'v' + version[0];
    put('Shards/' + name + '/uapkg.json', {
      name: 'pricing',
      kind: 'shard',
      shardType: 'embedded',
      version,
      build: { privateShards: ['common'] },
      dependencies: { common: 'local:../' + common },
    });
    put('Shards/' + name + '/include/shard.h', '#pragma once\n');
    put('Shards/' + common + '/uapkg.json', { name: 'common', kind: 'shard', shardType: 'runtime', version });
    put('Shards/' + common + '/include/shard.h', '#pragma once\n');
    put('Shards/' + common + '/src/Run.cpp', '// shared unit\n');
  }
  await fixtureCli(game, ['install']);
  if (vendor) rmSync(join(game, '.uapkg/state'), { recursive: true, force: true });
  const all = (await report(['list', '--shards'])).data;
  expect(all).toMatchObject({
    runtimeCount: 2,
    shards: [
      { name: 'common', version: '1.0.0', mode: 'runtime', source: 'local' },
      { name: 'common', version: '2.0.0', mode: 'runtime' },
      { name: 'pricing', version: '1.0.0', mode: 'embedded' },
      { name: 'pricing', version: '2.0.0', mode: 'embedded' },
    ],
  });
  expect(all.shards[0].runtime).not.toBe(all.shards[1].runtime);
  for (const { id, runtime } of all.shards.slice(0, 2)) {
    expect(runtime).not.toBe('UapkgRt_' + sha256(id).slice(0, 16));
    expect(existsSync(join(game, 'Source/UapkgShardRuntime', runtime, runtime + '.Build.cs'))).toBe(true);
  }
  const direct = (await report(['list', '--shards', '--depth', '0'])).data;
  expect(direct.shards).toEqual([all.shards[0]]);
  const explanation = (await report(['why', 'common', '--runtime'])).data;
  expect(explanation.shards[0].declaredBy).toMatchObject([{ name: 'game' }, { name: 'pricing', version: '1.0.0' }]);
  expect(explanation.shards[0].consumers).toMatchObject([{ name: 'game' }, { name: 'a' }]);
  expect(explanation.shards[1].consumers).toMatchObject([{ name: 'b' }]);
  const runtime = all.shards[0].runtime;
  const byModule = (await report(['why', runtime])).data;
  expect(byModule).toMatchObject({
    target: runtime,
    runtimeCount: 1,
    shards: [
      {
        ...explanation.shards[0],
        modulePath: 'Source/UapkgShardRuntime/' + runtime,
        header: 'Shards/v1/include/shard.h',
        sources: 'Shards/v1/src',
      },
    ],
  });
  expect((await report(['why', runtime, '--runtime'])).data).toEqual(byModule);
  expect((await report(['why', runtime, '--workspace', 'b'], 3)).data.shards).toEqual([]);
  const description = await fixtureCli(game, ['why', runtime]);
  expect(description).toContain('common@1.0.0');
  expect(description).toContain('Shards/v1/src');
  expect(description).toContain('Source/UapkgShardRuntime/' + runtime);
  expect(description).toContain('plugin a@1.0.0');
  expect(description).not.toContain('common@2.0.0');
  const generated = join(game, byModule.shards[0].modulePath, 'Private');
  expect(await fixtureCli(generated, ['why', runtime])).toBe(description);
  const selected = await fixtureCli(game, ['why', 'common', '--runtime', '--workspace', 'a']);
  expect(selected).toContain(all.shards[0].runtime);
  expect(selected).not.toContain(all.shards[1].runtime);
  expect(selected).toContain('plugin a@1.0.0');
  const multiple = (await report(['list', '--shards', '--workspaces'])).data;
  expect(multiple.workspaces).toMatchObject([
    { workspace: 'a', runtimeCount: 1 },
    { workspace: 'b', runtimeCount: 1 },
  ]);
  expect((await report(['why', 'unknown', '--runtime'], 3)).data.shards).toEqual([]);
  expect((await report(['list'])).data.shards).toEqual(
    JSON.parse(readFileSync(join(game, 'uapkg.lock'), 'utf8')).shards,
  );
  if (vendor) expect(existsSync(join(game, '.uapkg/state'))).toBe(false);
});

it('requires a lock without attempting resolution and handles unavailable build metadata offline', async () => {
  put('uapkg.json', { ...project, dependencies: { common: '^1' } });
  expect((await report(['why', 'UapkgRt_0123456789abcdef'], 1)).diagnostics).toContainEqual(
    expect.objectContaining({ code: 'LOCKFILE_MISSING' }),
  );
  expect((await report(['list', '--shards'], 1)).diagnostics).toContainEqual(
    expect.objectContaining({ code: 'LOCKFILE_MISSING' }),
  );
  const id = 'a'.repeat(64);
  put('uapkg.lock', {
    lockfileVersion: 4,
    packages: {},
    rootShards: { common: id },
    shards: {
      [id]: { name: 'common', registry: 'default', integrity: 'sha256:' + id, version: '1.0.0' },
    },
  });
  const args = ['why', 'common', '--runtime'];
  expect((await report(args)).data).toMatchObject({
    runtimeCount: 0,
    shards: [{ source: 'registry', mode: 'unknown' }],
  });
  expect(existsSync(join(game, '.uapkg/state'))).toBe(false);
  put(bindings, 'unreadable');
  expect(await fixtureCli(game, args)).toContain('no matching build bindings');
  expect(await fixtureCli(game, ['why', 'UapkgRt_0123456789abcdef'], 3)).toContain('uapkg sync');
});

it('finds a local runtime across binding key changes and retires it when the checkout version changes', async () => {
  put('uapkg.json', { ...project, dependencies: { common: 'local:Shards/Common' } });
  const shard = { name: 'common', kind: 'shard', shardType: 'runtime', version: '1.0.0' };
  put('Shards/Common/uapkg.json', shard);
  put('Shards/Common/include/shard.h', '#pragma once\n');
  put('Shards/Common/src/Run.cpp', '// shared unit\n');
  await fixtureCli(game, ['install']);
  const { id, runtime } = (await report(['list', '--shards'])).data.shards[0];
  expect((await report(['why', runtime])).data.shards).toMatchObject([{ id, mode: 'runtime' }]);
  put('Shards/Common/uapkg.json', { ...shard, build: { publicDependencyModuleNames: ['Core'] } });
  await fixtureCli(game, ['install']);
  const updated = (await report(['why', runtime])).data.shards[0];
  expect(updated.id).not.toBe(id);
  expect(updated.mode).toBe('runtime');
  put('Shards/Common/uapkg.json', { ...shard, version: '2.0.0' });
  await fixtureCli(game, ['install']);
  expect((await report(['why', runtime], 3)).data.shards).toEqual([]);
  const current = (await report(['list', '--shards'])).data.shards[0];
  expect(current.runtime).not.toBe(runtime);
  expect((await report(['why', current.runtime])).data.shards).toMatchObject([{ version: '2.0.0' }]);
});

it('checks registry runtime identities offline and ignores mismatched bindings', async () => {
  put('uapkg.json', { ...project, dependencies: { common: '^1' } });
  const id = 'a'.repeat(64);
  const key = sha256(id).slice(0, 16);
  const runtime = 'UapkgRt_' + key;
  const entry = {
    name: 'common',
    registry: 'default',
    integrity: 'sha256:' + id,
    version: '1.0.0',
    path: 'Lib/Common',
  };
  put('uapkg.lock', { lockfileVersion: 4, packages: {}, rootShards: { common: id }, shards: { [id]: entry } });
  const node = {
    name: entry.name,
    version: entry.version,
    directory: entry.path,
    dependencies: [],
    shardType: 'runtime',
    modules: [runtime],
  };
  put(bindings, { nodes: { [key]: node } });
  expect((await report(['why', runtime])).data.shards).toMatchObject([
    { runtime, source: 'registry', sources: 'Lib/Common/src' },
  ]);
  for (const replacement of [
    { name: 'other' },
    { version: '2.0.0' },
    { directory: '../Other' },
    { modules: ['UapkgRt_../../Elsewhere'] },
    { modules: ['UapkgRt_0123456789abcdef'] },
  ]) {
    put(bindings, { nodes: { [key]: { ...node, ...replacement } } });
    expect((await report(['list', '--shards'])).data).toMatchObject({ runtimeCount: 0, shards: [{ mode: 'unknown' }] });
  }
  expect((await report(['why', 'UapkgRt_0123456789abcdef'], 3)).data.shards).toEqual([]);
});

it('retains both upstream pins only while their links resolve to the same generated runtime', async () => {
  // The same checkout keeps its module name when it substitutes multiple upstream pins.
  put('uapkg.json', { ...project, dependencies: { common: 'local:../Dev' } });
  put('../Dev/uapkg.json', { name: 'common', kind: 'shard', shardType: 'runtime', version: '3.0.0' });
  put('../Dev/include/shard.h', '#pragma once\n');
  put('../Dev/src/Run.cpp', '// shared unit\n');
  await fixtureCli(game, ['install']);
  const runtime = (await report(['list', '--shards'])).data.shards[0].runtime;
  expect(runtime).toMatch(/^UapkgRt_[a-f0-9]{16}$/);
  const manifest = {
    ...project,
    dependencies: { common: '^1' },
    overrides: { 'common@^1': 'link:../Dev', 'common@^2': 'link:../Dev' },
  };
  put('uapkg.json', manifest);
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64);
  const entry = { name: 'common', registry: 'default', integrity: 'sha256:' + a };
  put('uapkg.lock', {
    lockfileVersion: 4,
    packages: { owner: { version: '1.0.0', registry: 'default', integrity: entry.integrity, shards: { common: b } } },
    rootShards: { common: a },
    shards: {
      [a]: { ...entry, override: 'common@^1', version: '1.0.0' },
      [b]: { ...entry, override: 'common@^2', version: '2.0.0' },
    },
  });
  const key = sha256(a).slice(0, 16);
  const node = {
    name: 'common',
    directory: '../Dev',
    version: '3.0.0',
    shardType: 'runtime',
    modules: [runtime, 'Core'],
    dependencies: [],
    aliases: [sha256(b).slice(0, 16)],
  };
  put(bindings, { nodes: { [key]: node } });
  expect((await report(['why', 'common', '--runtime'])).data).toMatchObject({
    runtimeCount: 1,
    shards: [
      { version: '1.0.0', source: 'link', path: '../Dev', boundVersion: '3.0.0', runtime },
      { version: '2.0.0', source: 'link', path: '../Dev', boundVersion: '3.0.0', runtime },
    ],
  });
  const byModule = (await report(['why', runtime])).data;
  expect(byModule.runtimeCount).toBe(1);
  expect(byModule.shards).toMatchObject([
    { version: '1.0.0', sources: '../Dev/src', consumers: [{ name: 'game' }] },
    { version: '2.0.0', sources: '../Dev/src', consumers: [{ name: 'owner' }] },
  ]);
  symlinkSync(join(root, 'Dev'), join(root, 'Alias'), process.platform === 'win32' ? 'junction' : 'dir');
  manifest.overrides['common@^2'] = 'link:../Alias';
  put('uapkg.json', manifest);
  expect((await report(['why', runtime])).data.shards).toHaveLength(2);
  manifest.overrides['common@^2'] = 'link:../Other';
  put('uapkg.json', manifest);
  expect((await report(['why', runtime])).data.shards).toMatchObject([{ version: '1.0.0' }]);

  // A replaced checkout or the old upstream-based module name must never be reported for this link.
  const oldRuntime = 'UapkgRt_' + key;
  put(bindings, { nodes: { [key]: { ...node, modules: [oldRuntime] } } });
  expect((await report(['why', oldRuntime], 3)).data.shards).toEqual([]);
  put(bindings, { nodes: { [key]: { ...node, directory: '../Other' } } });
  expect((await report(['why', runtime], 3)).data.shards).toEqual([]);
});

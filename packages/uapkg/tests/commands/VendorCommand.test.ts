import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV, sha256 } from '@uapkg/common';
import { ManifestSchema } from '@uapkg/package-manifest-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const manifest = { kind: 'project', name: 'sample', version: '1.0.0', vendor: true };
const inventory = '.uapkg/vendor.json';
const native = '.uapkg/bindings/shards/bindings.json';
const helper = 'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs';
const runtime = 'Source/UapkgShardRuntime';
const put = (file: string, value: unknown) => {
  const target = join(game, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
};
const read = (path: string) => readFileSync(join(game, path), 'utf8');
const run = async (args: string[], expected = 0) => JSON.parse(await fixtureCli(game, [...args, '--json'], expected));
function relocate(...extra: string[]) {
  const copy = join(root, 'Relocated');
  for (const path of [
    'Game.uproject',
    'uapkg.json',
    'uapkg.lock',
    inventory,
    '.uapkg/bindings',
    'Plugins',
    'Shards',
    ...extra,
  ])
    cpSync(join(game, path), join(copy, path), { recursive: true });
  game = copy;
}
function source() {
  put('Game.uproject', { FileVersion: 3, Modules: [{ Name: 'Game', Type: 'Runtime' }] });
  put('Shards/Price/uapkg.json', { kind: 'shard', shardType: 'embedded', name: 'price', version: '1.0.0' });
  put('Shards/Price/include/shard.h', '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
  put('Shards/Price/src/Price.cpp', '#include "../include/shard.h"\n');
  put('uapkg.json', { ...manifest, dependencies: { price: 'local:Shards/Price' } });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-vendor-cli-'));
  game = join(root, 'Game');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  source();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('builds a relocatable snapshot and verifies it without state or a registry', async () => {
  await run(['install', '--dry-run']);
  expect(existsSync(join(game, inventory))).toBe(false);
  await run(['install']);
  const files = [inventory, native, helper, 'uapkg.lock'];
  const contents = files.map(read);
  for (const text of contents) expect(text).not.toContain(root.replaceAll('\\', '/'));
  relocate();
  expect((await run(['vendor', 'verify'])).data).toMatchObject({ action: 'verify', plugins: 0, shards: 1 });
  expect(existsSync(join(game, '.uapkg/state'))).toBe(false);
  await run(['vendor', 'verify', '--index']);
  expect(lstatSync(join(game, 'Source/UapkgIndex')).isSymbolicLink()).toBe(true);
  expect(existsSync(join(game, '.uapkg/state/installed'))).toBe(false);
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await run(['install', '--frozen']);
  expect(files.map(read)).toEqual(contents);
  expect(existsSync(join(game, 'Source/UapkgIndex'))).toBe(false);
  put('Shards/Price/src/Extra.cpp', '// new unit');
  await run(['vendor', 'verify', '--index'], 1);
  await run(['install']);
  await run(['vendor', 'verify']);
  put(native, 'modified');
  await run(['vendor', 'verify'], 1);
  await run(['install', '--force'], 1);
  expect(read(native)).toBe('modified');
});

it('updates, removes and switches the snapshot without claiming unexpected files', async () => {
  put('uapkg.json', manifest);
  await run(['add', './Shards/Price']);
  await run(['vendor', 'verify']);
  await run(['update', 'price']);
  await run(['vendor', 'verify']);
  const enabled = JSON.parse(read('uapkg.json'));
  put('uapkg.json', { ...enabled, vendor: false });
  await run(['install']);
  expect(existsSync(join(game, inventory))).toBe(false);
  expect(existsSync(join(game, native))).toBe(false);
  expect(existsSync(join(game, '.uapkg/state/shards/bindings.json'))).toBe(true);
  put('uapkg.json', enabled);
  await run(['install']);
  await run(['remove', 'price']);
  expect((await run(['vendor', 'verify'])).data.shards).toBe(0);
  expect(existsSync(join(game, native))).toBe(false);
  put(inventory, '{"mine":true}');
  put('uapkg.json', { ...manifest, vendor: false });
  await run(['install'], 1);
  expect(read(inventory)).toBe('{"mine":true}');
});

it('relocates workspace runtimes selected through a catalog, then regenerates only the local index offline', async () => {
  put('uapkg.json', {
    ...manifest,
    workspaces: ['Shards/*'],
    dependencies: { price: 'workspace:*' },
    catalogs: { current: { counter: 'workspace:^1' } },
  });
  put('Shards/Price/uapkg.json', {
    kind: 'shard',
    shardType: 'runtime',
    name: 'price',
    version: '1.0.0',
    dependencies: { counter: 'catalog:current' },
    build: { privateShards: ['counter'], dynamicallyLoadedModuleNames: ['ImageWrapper'] },
  });
  put('Shards/Counter/uapkg.json', {
    kind: 'shard',
    shardType: 'runtime',
    name: 'counter',
    version: '1.0.0',
    build: { publicDependencyModuleNames: ['Json'], privateDependencyModuleNames: ['Projects'] },
  });
  for (const folder of ['Price', 'Counter']) {
    put('Shards/' + folder + '/include/shard.h', '// public runtime');
    put('Shards/' + folder + '/src/nested/State.cpp', '// runtime implementation');
  }
  await run(['install', '--dry-run']);
  expect(existsSync(join(game, runtime))).toBe(false);
  await run(['install']);
  const map = JSON.parse(read(native));
  const price = map.consumers[0].shards.price;
  const [counter] = map.nodes[price].dependencies;
  const [priceModule] = map.nodes[price].modules;
  const [counterModule] = map.nodes[counter].modules;
  expect(priceModule).toMatch(/^UapkgRt_[a-f0-9]{16}$/);
  expect(counterModule).toMatch(/^UapkgRt_[a-f0-9]{16}$/);
  expect(priceModule).not.toBe(counterModule);
  expect(map.nodes[price].build).toEqual({
    privateShards: ['counter'],
    dynamicallyLoadedModuleNames: ['ImageWrapper'],
  });
  expect(map.nodes[counter].modules).toEqual([counterModule, 'Core', 'Json']);
  const rules = `${runtime}/${counterModule}/${counterModule}.Build.cs`;
  const parentRules = `${runtime}/${priceModule}/${priceModule}.Build.cs`;
  expect(read(parentRules)).toContain(`Uapkg.ConfigureRuntime(this, "${price}", ConditionalAddModuleDirectory)`);
  expect(read(rules)).toContain(`Uapkg.ConfigureRuntime(this, "${counter}", ConditionalAddModuleDirectory)`);
  expect(read(rules)).toContain('"Projects"');
  const units = readdirSync(join(game, runtime), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.cxx'))
    .map((file) => runtime + '/' + file);
  expect(units).toHaveLength(3);
  expect(units.map(read).join('')).toContain(`.uapkg/bindings/shards/${counter}/binding.h`);
  const outputs = [inventory, helper, native, rules, parentRules, ...units, runtime + '/.uapkg-generated'];
  const expected = outputs.map(read);
  for (const content of expected) {
    expect(content).not.toContain(game.replaceAll('\\', '/'));
    expect(content).not.toContain('.uapkg/state/shards');
  }
  relocate(runtime);
  await run(['vendor', 'verify']);
  expect(existsSync(join(game, '.uapkg/state'))).toBe(false);
  await run(['vendor', 'verify', '--index']);
  const views = JSON.parse(read('.uapkg/state/shard-index/views.json'));
  expect(views.views.Game.keys[counter]).toBeUndefined();
  const alias = views.views.Game.keys[price];
  const header = read('.uapkg/state/i/' + alias + '/binding.h');
  expect(header).toContain('#include "runtime.h"');
  const view = '.uapkg/state/i/' + alias;
  expect(read(view + '/runtime.h')).toContain(join(game, view, 's/include/shard.h').replaceAll('\\', '/'));
  expect(read(view + '/s/include/shard.h')).toEqual(read('Shards/Price/include/shard.h'));
  const key = priceModule.slice('UapkgRt_'.length);
  expect(header).toContain(`= ::uapkg_runtime_${key}`);
  expect(existsSync(join(game, '.uapkg/state/shards'))).toBe(false);
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await run(['install', '--frozen']);
  expect(outputs.map(read)).toEqual(expected);
  const member = read('Shards/Counter/uapkg.json');
  put('Shards/Counter/uapkg.json', { ...JSON.parse(member), build: { publicDependencyModuleNames: ['Core'] } });
  await run(['vendor', 'verify'], 1);
  await run(['install', '--frozen'], 1);
  expect(outputs.map(read)).toEqual(expected);
  await run(['install']);
  await run(['vendor', 'verify']);
  const updated = JSON.parse(read(native));
  const [next] = updated.nodes[price].dependencies;
  expect(next).not.toBe(counter);
  expect(updated.nodes[price].modules[0]).toBe(priceModule);
  expect(updated.nodes[next].modules).toEqual([counterModule, 'Core']);
  expect(read(rules)).toContain(`Uapkg.ConfigureRuntime(this, "${next}", ConditionalAddModuleDirectory)`);
  expect(read(rules)).not.toContain('"Projects"');
  expect(read(parentRules)).not.toContain('"Json"');
  expect(units.map(read).join('')).toContain(`.uapkg/bindings/shards/${next}/binding.h`);
  put('Shards/Counter/uapkg.json', member);
  await run(['install']);
  expect(outputs.map(read)).toEqual(expected);
  put('Shards/Price/src/Extra.cpp', '// new translation unit');
  await run(['vendor', 'verify', '--index'], 1);
  await run(['install', '--frozen']);
  await run(['vendor', 'verify']);
  put(rules, '// user edited');
  expect(JSON.stringify(await run(['vendor', 'verify', '--index'], 1))).toContain('UapkgShardRuntime');
  await run(['install', '--force'], 1);
  expect(read(rules)).toBe('// user edited');
});

it('keeps runtime navigation on authored sources while switching native binding locations and removes unchanged generated modules', async () => {
  put('Shards/Price/uapkg.json', { ...JSON.parse(read('Shards/Price/uapkg.json')), shardType: 'runtime' });
  put('Shards/Price/include/shard.h', '// header');
  put('Shards/Price/src/State.cpp', '// implementation');
  const project = JSON.parse(read('uapkg.json'));
  for (const vendor of [true, false, true]) {
    put('uapkg.json', { ...project, vendor });
    await run(['install']);
    const aliases = readdirSync(join(game, '.uapkg/state/i')).filter((name) => /^[a-f0-9]+$/.test(name));
    expect(aliases).toHaveLength(2); // Game and the runtime implementation.
    for (const key of aliases) {
      const view = '.uapkg/state/i/' + key;
      expect(read(view + '/runtime.h')).toContain('/s/include/shard.h');
      expect(read(view + '/s/include/shard.h')).toEqual('// header');
    }
    const location = vendor ? '.uapkg/bindings/shards/' : '.uapkg/state/shards/';
    expect(existsSync(join(game, location, 'bindings.json'))).toBe(true);
    const units = readdirSync(join(game, runtime), { recursive: true, encoding: 'utf8' }).filter((file) =>
      file.endsWith('.cxx'),
    );
    expect(units).toHaveLength(2);
    for (const unit of units) expect(read(runtime + '/' + unit)).toContain(location);
    expect(existsSync(join(game, runtime, '.uapkg-generated'))).toBe(true);
  }
  await run(['remove', 'price']);
  await run(['vendor', 'verify']);
  expect(existsSync(join(game, runtime))).toBe(false);
  expect(read('Shards/Price/src/State.cpp')).toBe('// implementation');
});

it('blocks links, mounted local plugins, and external dependencies without touching sources', async () => {
  async function expectInvalidSource(reason: string, message: RegExp) {
    const { diagnostics } = await run(['install'], 1);
    expect(diagnostics).toMatchObject([
      {
        code: 'VENDOR_SOURCE_INVALID',
        data: { packageName: 'tool', reason },
        message: expect.stringMatching(message),
      },
    ]);
  }
  for (const kind of ['shard', 'plugin']) expect(ManifestSchema.safeParse({ ...manifest, kind }).success).toBe(false);
  expect(ManifestSchema.safeParse({ ...manifest, vendor: 'true' }).success).toBe(false);
  put('Tools/A/uapkg.json', { kind: 'plugin', name: 'tool', version: '1.0.0' });
  put('Tools/A/Tool.uplugin', { FileVersion: 3 });
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:Tools/A' } });
  await expectInvalidSource('mount', /mount/i);
  expect(existsSync(join(game, 'Plugins/uapkg/tool'))).toBe(false);
  put('Game.uproject', { FileVersion: 3, AdditionalPluginDirectories: [join(game, 'Tools')] });
  await expectInvalidSource('mount', /mount/i);
  renameSync(join(game, 'Tools'), join(root, 'External'));
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:../External/A' } });
  await expectInvalidSource('external', /external/i);
  put('uapkg.json', { ...manifest, overrides: { tool: 'link:../External/A' } });
  expect((await run(['install'], 1)).diagnostics).toMatchObject([
    { code: 'VENDOR_LINK_OVERRIDE', data: { selector: 'tool' }, message: expect.stringMatching(/unlink/i) },
  ]);
  expect(existsSync(join(root, 'External/A/Tool.uplugin'))).toBe(true);
  expect(existsSync(join(game, inventory))).toBe(false);
  renameSync(join(root, 'External'), join(game, 'Tools'));
  put('Game.uproject', { FileVersion: 3, AdditionalPluginDirectories: ['Tools'] });
  put('uapkg.json', { ...manifest, dependencies: { tool: 'local:Tools/A' } });
  await run(['install']);
  await run(['vendor', 'verify']);
  expect(existsSync(join(game, 'Plugins/uapkg/tool'))).toBe(false);
});

it('reports Git exclusions and byte conversions and leaves project Git files intact', async () => {
  execFileSync('git', ['init', '--quiet'], { cwd: game, windowsHide: true });
  put('.gitignore', '/Plugins/uapkg/\n');
  put('.gitattributes', '/.uapkg/bindings/** text eol=crlf\n');
  const diagnostics = (await run(['install'])).diagnostics;
  expect(diagnostics.map((d: { code: string }) => d.code)).toEqual(
    expect.arrayContaining(['VENDOR_GIT_IGNORED', 'VENDOR_GIT_CONVERSION']),
  );
  expect(read('.gitignore')).toBe('/Plugins/uapkg/\n');
  expect(read('.gitattributes')).toBe('/.uapkg/bindings/** text eol=crlf\n');
  put('.gitignore', '/.uapkg/integration-ownership.json\n');
  put('.uapkg/integration-ownership.json', { version: 1, plugins: [] });
  put('.gitattributes', '* -text\n/.uapkg/vendor.json filter=custom\n');
  const warnings = (await run(['vendor', 'verify'])).diagnostics;
  expect(warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'VENDOR_GIT_IGNORED',
        message: expect.stringContaining('integration-ownership.json'),
      }),
      expect.objectContaining({
        code: 'VENDOR_GIT_CONVERSION',
        message: expect.stringContaining('.uapkg/vendor.json'),
      }),
    ]),
  );
  const old = read(inventory);
  put('uapkg.json', { ...manifest, dependencies: { price: 'local:Shards/Price', missing: '^1' } });
  await run(['vendor', 'verify'], 1);
  expect(read(inventory)).toBe(old);
});

it('leaves a committed vendor installation for explicit recovery during previews and offline operations', async () => {
  await run(['install']);
  const snapshot = read(inventory);
  const { project, lock } = JSON.parse(snapshot);
  const journal = '.uapkg/state/transactions/vendor-38641eca-5faa-4b04-af97-fffbb95574fd.json';
  const stats = lstatSync(join(game, inventory), { bigint: true });
  put(journal, {
    version: 1,
    operation: 'publish',
    phase: 'install',
    project,
    lock,
    previous: { id: stats.dev + ':' + stats.ino, hash: sha256(snapshot) },
  });
  const original = read(journal);
  for (const args of [
    ['install', '--dry-run'],
    ['vendor', 'verify'],
    ['vendor', 'verify', '--index'],
    ['sync'],
    ['update'],
  ]) {
    const failure = await run(args, 1);
    expect(failure.diagnostics[0].code).toBe('VENDOR_FINALIZATION_PENDING');
    expect(read(journal)).toBe(original);
    expect(read(inventory)).toBe(snapshot);
  }
  await run(['install', '--frozen']);
  expect(existsSync(join(game, journal))).toBe(false);
  expect(read(inventory)).toBe(snapshot);
  await run(['vendor', 'verify']);
});

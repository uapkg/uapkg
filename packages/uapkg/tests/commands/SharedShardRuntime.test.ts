import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const runtime = 'Source/UapkgShardRuntime';
const moduleRoot = (id: string) => runtime + '/UapkgRt_' + id;
const registration = (id: string) => moduleRoot(id) + '/Private/UapkgRt_' + id + '.cpp';
const rules = 'Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs';
const bindings = '.uapkg/state/shards';
const project = {
  kind: 'project',
  name: 'game',
  version: '1.0.0',
  dependencies: { legacy: 'local:Shards/Legacy', pricing: 'local:Shards/Pricing' },
};
const inputs = {
  'Game.uproject': '{"FileVersion":3,"Modules":[{"Name":"Game","Type":"Runtime"}]}',
  'Source/Game.Target.cs': '// Game target\n',
  'Source/Game/Game.Build.cs': '// Game rules\n',
  'Plugins/Inventory/Inventory.uplugin': '{"FileVersion":3}',
  'Plugins/Inventory/Source/Inventory/Inventory.Build.cs': '// Inventory rules\n',
};
function put(path: string, value: unknown) {
  const file = join(game, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
const read = (path: string) => readFileSync(join(game, path), 'utf8');
const exists = (path: string) => existsSync(join(game, path));
const graph = () => JSON.parse(read(bindings + '/bindings.json'));
// The binding selects metadata in the current graph. The module identifies the checkout across graph changes.
function runtimeKey(binding: string, nodes: Record<string, { modules: string[] }> = graph().nodes) {
  const module = nodes[binding]!.modules[0]!;
  expect(module).toMatch(/^UapkgRt_[a-f0-9]{16}$/);
  return module.slice('UapkgRt_'.length);
}
const getRules = (key: string) => read(`${moduleRoot(key)}/UapkgRt_${key}.Build.cs`);
const moduleNames = () =>
  readdirSync(join(game, runtime))
    .filter((name) => name.startsWith('UapkgRt_'))
    .sort();
const install = (args: string[] = [], expected = 0) => fixtureCli(game, ['install', ...args, '--json'], expected);
function shard(folder: string, name: string, version: string, shards: Record<string, string> = {}) {
  put('Shards/' + folder + '/uapkg.json', {
    kind: 'shard',
    shardType: 'embedded',
    name,
    version,
    dependencies: shards,
    ...(Object.keys(shards).length && { build: { publicShards: Object.keys(shards) } }),
  });
  put('Shards/' + folder + '/include/shard.h', '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
}
function addRuntime(folder: string, version: string) {
  put('Shards/' + folder + '/uapkg.json', { kind: 'shard', shardType: 'runtime', name: 'runtime', version });
  put('Shards/' + folder + '/include/shard.h', 'namespace UAPKG_RUNTIME { UAPKG_EXPORT int& State(); }\n');
  put(
    'Shards/' + folder + '/src/State.cpp',
    '#include "../include/shard.h"\nnamespace UAPKG_RUNTIME { int& State() { static int N; return N; } }\n',
  );
}
function runtimeShard(name: string, dependencies: string[] = [], build?: object) {
  put(`Shards/${name}/uapkg.json`, {
    kind: 'shard',
    shardType: 'runtime',
    name,
    version: '1.0.0',
    build: dependencies.length ? { privateShards: dependencies, ...build } : build,
    dependencies: Object.fromEntries(dependencies.map((child) => [child, 'local:../' + child])),
  });
  put(`Shards/${name}/include/shard.h`, '#pragma once\nnamespace UAPKG_RUNTIME { UAPKG_EXPORT int Step(); }\n');
  const calls = dependencies.map((dep) => `deps::pkg::${dep}::Step()`).join(' + ') || '1';
  put(
    `Shards/${name}/src/State.cpp`,
    `#include "../include/shard.h"\nnamespace UAPKG_RUNTIME { int Step() { return ${calls}; } }\n`,
  );
}
function units() {
  return readdirSync(join(game, runtime), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.cxx'))
    .map((name) => read(runtime + '/' + name));
}

function routes() {
  const { consumers, nodes } = graph();
  function route(name: string) {
    const first = consumers[0].shards[name];
    const [framework] = nodes[first].dependencies;
    const [runtimeId] = nodes[framework].dependencies;
    return [first, framework, runtimeId];
  }
  return { legacy: route('legacy'), pricing: route('pricing') };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-runtime-'));
  game = join(root, 'Game');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  for (const [path, content] of Object.entries(inputs)) put(path, content);
  put('uapkg.json', project);
  shard('Legacy', 'legacy', '1.0.0', { framework: 'local:../Framework1' });
  shard('Pricing', 'pricing', '1.0.0', { framework: 'local:../Framework2' });
  shard('Framework1', 'framework', '1.0.0', { runtime: 'local:../CommonRuntime' });
  shard('Framework2', 'framework', '2.0.0', { runtime: 'local:../CommonRuntime' });
  addRuntime('CommonRuntime', '1.0.0');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('binds multiple aliases to one runtime and keeps package scopes distinct from hyphens', async () => {
  runtimeShard('@acme/common');
  runtimeShard('acme');
  runtimeShard('acme-common');
  runtimeShard('suite');
  const shards = {
    '@acme/common': 'local:../@acme/common',
    acme: 'local:../acme',
    'acme-common': 'local:../acme-common',
  };
  const suite = {
    kind: 'shard',
    shardType: 'runtime',
    name: 'suite',
    version: '1.0.0',
    dependencies: shards,
    build: { privateShards: Object.keys(shards) },
  };
  put('Shards/suite/uapkg.json', suite);
  put('uapkg.json', {
    ...project,
    dependencies: {
      suite: 'local:Shards/suite',
      acme: 'local:Shards/acme',
      '@acme/common': { local: 'Shards/@acme/common', alias: 'base' },
      'acme-common': 'local:Shards/acme-common',
    },
  });
  await install();
  const {
    consumers: [consumer],
    nodes,
  } = graph();
  const common = consumer.shards['@acme/common'];
  const names = moduleNames();
  expect(Object.keys(nodes)).toHaveLength(4);
  expect(names).toHaveLength(4);
  const facade = consumer.facades['@acme/common'];
  expect(read(`${bindings}/${common}/${facade}/uapkg/@acme/common.h`)).toContain(
    `namespace base = ::UAPKG_SHARD_NS_${common}`,
  );
  const wrapper = units().find((unit) => unit.includes('::deps'))!;
  expect(wrapper).toContain(`namespace org::acme { namespace common = ::UAPKG_SHARD_NS_${common}; }`);
  expect(wrapper).toContain(`namespace pkg { namespace acme = ::UAPKG_SHARD_NS_${consumer.shards.acme}`);
  expect(wrapper).toContain(
    `namespace pkg { namespace acme_common = ::UAPKG_SHARD_NS_${consumer.shards['acme-common']}`,
  );
  put('Shards/suite/uapkg.json', {
    ...suite,
    dependencies: { ...shards, '@acme/common': { local: '../@acme/common', alias: 'inner' } },
  });
  await install();
  expect(units().filter((unit) => unit.includes(`namespace inner = ::UAPKG_SHARD_NS_${common};`))).toHaveLength(1);
  expect(moduleNames()).toEqual(names);
  await install(['--frozen']);
});

it.each([true, false])(
  'binds a runtime diamond once, keeping runtime dependencies private (index=%s)',
  async (indexing) => {
    put('.uapkg/config.json', { install: { shardIndexing: indexing } });
    put('uapkg.json', { ...project, dependencies: { suite: 'local:Shards/suite', common: 'local:Shards/common' } });
    runtimeShard('common', [], {
      publicDependencyModuleNames: ['Core', 'Json'],
      privateDependencyModuleNames: ['Projects'],
    });
    runtimeShard('left', ['common']);
    runtimeShard('right', ['common']);
    runtimeShard('suite', ['left', 'right']);
    await install();
    const { consumers, nodes } = graph();
    const { suite, common } = consumers[0].shards;
    const suiteKey = runtimeKey(suite, nodes);
    const commonKey = runtimeKey(common, nodes);
    const names = moduleNames();
    expect(names).toHaveLength(4);
    expect(Object.keys(nodes)).toHaveLength(4);
    expect(nodes[common]).toMatchObject({
      name: 'common',
      directory: 'Shards/common',
      sources: ['src/State.cpp'],
      version: '1.0.0',
      shardType: 'runtime',
      modules: ['UapkgRt_' + commonKey, 'Core', 'Json'],
      dependencies: [],
    });
    expect(nodes[suite]).toMatchObject({
      name: 'suite',
      directory: 'Shards/suite',
      sources: ['src/State.cpp'],
      version: '1.0.0',
      shardType: 'runtime',
      modules: ['UapkgRt_' + suiteKey, 'Core'],
      dependencies: expect.any(Array),
    });
    expect(units()).toHaveLength(4);
    expect(getRules(commonKey)).toContain('PublicDependencyModuleNames.AddRange(new[] { "Core", "Json" })');
    expect(getRules(commonKey)).toContain('PrivateDependencyModuleNames.AddRange(new[] { "Projects" })');
    expect(getRules(suiteKey)).not.toMatch(/Json|Projects/);
    expect(getRules(suiteKey)).not.toContain('UapkgRt_' + commonKey);
    const branches = Object.keys(nodes).filter((id) => id !== common && id !== suite);
    for (const id of branches) {
      const key = runtimeKey(id, nodes);
      expect(nodes[suite].dependencies).toContain(id);
      expect(nodes[id].dependencies).toEqual([common]);
      expect(getRules(key)).not.toContain('Projects');
      const wrapper = units().find((unit) => unit.includes(`#define UAPKG_RUNTIME uapkg_runtime_${key}`))!;
      expect(wrapper).toContain(
        `namespace uapkg_runtime_${key}::deps { namespace pkg { namespace common = ::UAPKG_SHARD_NS_${common}; } }`,
      );
      expect(wrapper).toContain(`/${common}/binding.h"`);
    }
    const header = read(`${bindings}/${suite}/binding.h`);
    expect(header).toContain(`namespace UAPKG_SHARD_NS_${suite} = ::uapkg_runtime_${suiteKey};`);
    expect(header).not.toContain('binding.h');
    expect(header).not.toContain('include/shard.h');
    expect(read(`${bindings}/${suite}/include/uapkg/suite.h`)).toContain('namespace pkg { namespace suite = ');
    expect(exists('Source/UapkgIndex')).toBe(indexing);
    if (indexing) {
      // Runtime implementation views are separate. Only the two direct facades belong to Game.
      const gameBindings = readdirSync(join(game, '.uapkg/state/i'))
        .filter((key) => /^[a-f0-9]+$/.test(key))
        .map((key) => read(`.uapkg/state/i/${key}/binding.h`))
        .filter((header) => header.includes('namespace uapkg_shard_Game_'));
      expect(gameBindings).toHaveLength(2);
      for (const id of [suite, common])
        expect(gameBindings.join('\n')).toContain(
          `namespace uapkg_shard_Game_${id} = ::uapkg_runtime_${runtimeKey(id, nodes)};`,
        );
      for (const id of branches) expect(read(rules)).toContain(`("UapkgRt_${suiteKey}", "${id}")`);
    }
    const original = read('uapkg.lock');
    await install(['--frozen']);
    expect(read('uapkg.lock')).toEqual(original);
    const conditions = [{ target: 'Editor', publicDependencyModuleNames: ['Json'] }];
    runtimeShard('common', [], {
      publicDependencyModuleNames: ['Core', 'JsonUtilities'],
      privateDependencyModuleNames: ['Engine'],
      conditions,
    });
    await install(['--frozen'], 1);
    expect(read('uapkg.lock')).toEqual(original);
    expect(getRules(commonKey)).toContain('Projects');
    await install();
    expect(read('uapkg.lock')).not.toBe(original);
    const updated = graph();
    const next = updated.consumers[0].shards.common;
    expect(next).not.toBe(common);
    expect(runtimeKey(next, updated.nodes)).toBe(commonKey);
    expect(updated.nodes[next].build.conditions).toEqual(conditions);
    expect(moduleNames()).toEqual(names);
    expect(getRules(commonKey)).toContain('PrivateDependencyModuleNames.AddRange(new[] { "Engine" })');
    expect(getRules(commonKey)).toContain(`Uapkg.ConfigureRuntime(this, "${next}", ConditionalAddModuleDirectory)`);
    for (const id of branches) {
      expect(updated.nodes[id].dependencies).toEqual([next]);
      expect(updated.nodes[next].modules).toContain('JsonUtilities');
      expect(getRules(runtimeKey(id, nodes))).toContain(
        `Uapkg.ConfigureRuntime(this, "${id}", ConditionalAddModuleDirectory)`,
      );
    }
    expect(exists(`${bindings}/${common}/runtime.h`)).toBe(false);
    expect(units().filter((unit) => unit.includes(`/${next}/binding.h"`))).toHaveLength(2);
    expect(units()).toHaveLength(4);
    expect(read(registration(suiteKey))).toContain('UapkgRt_' + suiteKey);
    await install(['--frozen']);
  },
);

it('rejects a mixed layout and a missing type before overwriting existing bindings', async () => {
  await install();
  const saved = read('uapkg.lock');
  const map = read(bindings + '/bindings.json');
  const folder = 'Shards/CommonRuntime/';
  put(folder + 'shared/include/shard.h', '#pragma once\n');
  expect(await install([], 1)).toMatch(/split mixed/i);
  rmSync(join(game, folder, 'shared/include/shard.h'));
  put(folder + 'uapkg.json', { kind: 'shard', name: 'runtime', version: '1.0.0' });
  expect(await install([], 1)).toMatch(/shardType/);
  expect(read('uapkg.lock')).toBe(saved);
  expect(read(bindings + '/bindings.json')).toBe(map);
});

it('routes nested consumer imports through the embedded graph and pins them in frozen installs', async () => {
  const child = 'Shards/Framework1/uapkg.json';
  const shared = 'Shards/CommonRuntime/uapkg.json';
  const consumer = { conditions: [{ target: 'Game', privateDependencyModuleNames: ['Json'] }] };
  put(child, { ...JSON.parse(read(child)), build: { ...consumer, publicShards: ['runtime'] } });
  put(shared, { ...JSON.parse(read(shared)), build: { dynamicallyLoadedModuleNames: ['ImageWrapper'] } });
  await install();
  const { legacy, pricing } = routes();
  const map = bindings + '/bindings.json';
  const before = read(map);
  const { nodes } = JSON.parse(before);
  expect(nodes[legacy[1]].build).toEqual({ ...consumer, publicShards: ['runtime'] });
  expect(nodes[pricing[1]].build).toEqual({ publicShards: ['runtime'] });
  expect(nodes[legacy[2]].build).toEqual({ dynamicallyLoadedModuleNames: ['ImageWrapper'] });
  const key = runtimeKey(legacy[2], nodes);
  expect(getRules(key)).toContain('ImageWrapper');
  await install(['--frozen']);
  const lock = read('uapkg.lock');
  put(shared, { ...JSON.parse(read(shared)), build: consumer });
  put(child, {
    ...JSON.parse(read(child)),
    build: { publicShards: ['runtime'], privateDependencyModuleNames: ['Engine'] },
  });
  await install(['--frozen'], 1);
  expect(read(map)).toBe(before);
  expect(read('uapkg.lock')).toBe(lock);
  await install();
  const next = routes().legacy;
  expect(read('uapkg.lock')).not.toBe(lock);
  expect(next[2]).not.toBe(legacy[2]);
  expect(runtimeKey(next[2])).toBe(key);
  expect(moduleNames()).toEqual(['UapkgRt_' + key]);
  expect(graph().nodes[next[2]].build).toEqual(consumer);
  expect(getRules(key)).toContain(`Uapkg.ConfigureRuntime(this, "${next[2]}", ConditionalAddModuleDirectory)`);
  expect(graph().nodes[next[1]].build).toEqual({ publicShards: ['runtime'], privateDependencyModuleNames: ['Engine'] });
  await install(['--frozen']);
});

it('binds a runtime to nested embedded sources without leaking their graph into host facades', async () => {
  put('uapkg.json', { ...project, dependencies: { suite: 'local:Shards/suite' } });
  runtimeShard('suite', ['left', 'right']);
  for (const branch of ['left', 'right']) shard(branch, branch, '1.0.0', { counter: 'local:../counter' });
  shard('counter', 'counter', '3.0.0', { runtime: 'local:../CommonRuntime' });
  put('Shards/counter/src/State.cpp', 'namespace UAPKG_EMBEDDED {int Value;}');
  await install(['--dry-run']);
  expect(exists(runtime)).toBe(false);
  await install();
  const { nodes, consumers } = graph();
  const suite = consumers[0].shards.suite;
  const [left, right] = nodes[suite].dependencies;
  const [counter] = nodes[left].dependencies;
  expect(nodes[right].dependencies).toEqual([counter]);
  expect(nodes[counter].shardType).toBe('embedded');
  expect(nodes[nodes[counter].dependencies[0]].shardType).toBe('runtime');
  expect(moduleNames()).toHaveLength(2);
  expect(read(`${bindings}/${suite}/binding.h`)).not.toMatch(/::deps|counter|left|right/);
  const unit = units().find((x) => x.includes('suite@'))!;
  for (const branch of [left, right]) {
    expect(unit).toContain(`/${branch}/binding.h`);
    expect(unit).toContain(`::UAPKG_SHARD_NS_${branch}`);
  }
  expect(unit).not.toContain(counter);
  expect(readdirSync(join(game, bindings, counter, 'src'))).toHaveLength(1);
  expect(getRules(runtimeKey(suite))).toContain('ConditionalAddModuleDirectory');
  await install(['--frozen']);
});

it('shares one runtime through two framework versions and removes stale units when the graph changes', async () => {
  await install(['--dry-run']);
  expect(exists(runtime)).toBe(false);
  await install();
  const lock = read('uapkg.lock');
  const { legacy, pricing } = routes();
  expect(legacy[1]).not.toBe(pricing[1]);
  expect(legacy[2]).toBe(pricing[2]);
  const id = legacy[2];
  const key = runtimeKey(id);
  const original = units();
  expect(original).toHaveLength(1);
  expect(original[0]).toContain('Shards/CommonRuntime/src/State.cpp');
  expect(original[0]).toContain('#define UAPKG_RUNTIME uapkg_runtime_' + key);
  expect(read(bindings + '/' + id + '/binding.h')).toContain('= ::uapkg_runtime_' + key);
  expect(read(bindings + '/' + id + '/runtime.h')).toContain('Shards/CommonRuntime/include/shard.h');
  expect(read(registration(key))).toContain(`IMPLEMENT_MODULE(FUapkgRt_${key}, UapkgRt_${key})`);
  expect(read(registration(key))).toContain('SupportsDynamicReloading() override { return false; }');
  expect(read('Plugins/uapkg/UapkgShardRules/Source/Private/UapkgShardRules.cpp')).toContain(
    'LoadModuleChecked(Runtime)',
  );
  expect(read(rules)).toContain('owner.PrivateDependencyModuleNames.Add(module)');
  expect(original[0]).toContain(`#define UAPKG_EXPORT UAPKGRT_${key.toUpperCase()}_API`);

  await install(['--frozen']);
  expect(read('uapkg.lock')).toBe(lock);
  expect(units()).toEqual(original);
  addRuntime('Next', '2.0.0');
  shard('Framework2', 'framework', '2.0.0', { runtime: 'local:../Next' });
  await install(['--frozen'], 1);
  expect(read('uapkg.lock')).toBe(lock);
  expect(units()).toEqual(original);
  await install();
  const split = units();
  expect(split).toHaveLength(2);
  expect(split).toContain(original[0]);
  expect(split.join('')).toContain('Shards/Next/src/State.cpp');
  await fixtureCli(game, ['remove', 'pricing']);
  expect(units()).toEqual(original);
  await fixtureCli(game, ['remove', 'legacy']);
  expect(exists(runtime)).toBe(false);
  expect(exists('Shards/CommonRuntime/src/State.cpp')).toBe(true);
  for (const [path, content] of Object.entries(inputs)) expect(read(path)).toBe(content);
});

it('isolates distinct checkouts of the same version and changes identities on version bumps in place', async () => {
  addRuntime('Fork', '1.0.0');
  shard('Framework2', 'framework', '2.0.0', { runtime: 'local:../Fork' });
  await install();
  const { legacy, pricing } = routes();
  expect(legacy[2]).not.toBe(pricing[2]);
  const common = runtimeKey(legacy[2]);
  const fork = runtimeKey(pricing[2]);
  expect(common).not.toBe(fork);
  const split = units();
  expect(split).toHaveLength(2);
  for (const [folder, id] of [
    ['CommonRuntime', common],
    ['Fork', fork],
  ]) {
    const unit = split.find((text) => text.includes('Shards/' + folder + '/src/State.cpp'));
    expect(unit).toContain('#define UAPKG_RUNTIME uapkg_runtime_' + id);
  }
  addRuntime('Fork', '2.0.0');
  await install(['--frozen'], 1);
  await install();
  const next = routes();
  expect(runtimeKey(next.legacy[2])).toBe(common);
  expect(runtimeKey(next.pricing[2])).not.toBe(fork);
  expect(exists(moduleRoot(fork))).toBe(false);
  expect(moduleNames()).toHaveLength(2);
});

it('keeps explicit visibility across sync, frozen installs and changes to preprocessor guards', async () => {
  put('uapkg.json', { ...project, dependencies: { shop: 'local:Shards/shop' } });
  runtimeShard('shop', ['inventory']);
  runtimeShard('inventory');
  const manifest = 'Shards/shop/uapkg.json';
  const conditions = [
    { withEditor: true, publicShards: ['inventory'] },
    { withEditor: false, privateShards: ['inventory'] },
  ];
  put(manifest, { ...JSON.parse(read(manifest)), build: { conditions } });
  await install();
  const header = 'Shards/shop/include/shard.h';
  const original = read(header);
  const lock = read('uapkg.lock');
  put(header, original + '#if WITH_EDITOR\n#include "uapkg/deps/inventory/shard.h"\n#endif\n');
  await fixtureCli(game, ['sync', '--json']);
  const { consumers, nodes } = graph();
  const shop = consumers[0].shards.shop;
  expect(nodes[shop].build.conditions).toEqual(conditions);
  const edge = shop + '_' + nodes[shop].dependencies[0];
  expect(read(bindings + '/' + shop + '/runtime.h')).toContain('defined(UAPKG_PUBLIC_' + edge + ')');
  expect(units().some((unit) => unit.includes('defined(UAPKG_PRIVATE_' + edge + ')'))).toBe(true);
  await install(['--frozen']);
  expect(read('uapkg.lock')).toBe(lock);
});

it('refreshes nested translation units without indexing or lock changes on frozen installs', async () => {
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await install();
  const lock = read('uapkg.lock');
  put('Shards/CommonRuntime/src/Other/State.cpp', '// second unit with the same basename\n');
  await install(['--frozen']);
  expect(exists('Source/UapkgIndex')).toBe(false);
  expect(units()).toHaveLength(2);
  expect(units().join('')).toContain('Shards/CommonRuntime/src/Other/State.cpp');
  expect(read(bindings + '/bindings.json')).toContain('UapkgRt_');
  rmSync(join(game, 'Shards/CommonRuntime/src/Other/State.cpp'));
  await install(['--frozen']);
  expect(read('uapkg.lock')).toBe(lock);
  expect(units()).toHaveLength(1);
  rmSync(join(game, 'Shards/CommonRuntime/src/State.cpp'));
  expect(await install(['--frozen'], 1)).toContain('at least one .cpp');
});

it('syncs vendored private and shared units without changing the inventory or requiring receipts', async () => {
  put('uapkg.json', { ...project, vendor: true });
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await install();
  const saved = read('.uapkg/vendor.json');
  const lock = read('uapkg.lock');
  const path = '.uapkg/bindings/shards/bindings.json';
  const before = read(path);
  rmSync(join(game, '.uapkg/state'), { recursive: true, force: true });
  put('Shards/Legacy/src/Nested/Embedded.cpp', '// private\n');
  put('Shards/CommonRuntime/src/Nested/Extra.cpp', '// shared\n');
  await fixtureCli(game, ['vendor', 'verify', '--json'], 1);
  expect(read(path)).toBe(before);
  const result = JSON.parse(await fixtureCli(game, ['sync', '--json']));
  expect(result.data).toMatchObject({ consumers: 1, runtimes: 1 });
  const updated = read(path);
  expect(updated).toContain('"src/Nested/Embedded.cpp"');
  expect(updated).toContain('"src/Nested/Extra.cpp"');
  expect(units()).toHaveLength(2);
  expect(read('.uapkg/vendor.json')).toBe(saved);
  expect(read('uapkg.lock')).toBe(lock);
  await fixtureCli(game, ['vendor', 'verify']);
  put('Shards/Legacy/src/OneMore.cpp', '// extra\n');
  put('uapkg.json', { ...project, vendor: true, dependencies: {} });
  await fixtureCli(game, ['sync', '--json'], 1);
  expect(read(path)).toBe(updated);
});

it.each(['unowned', 'modified'])('preserves %s runtime files under --force', async (ownership) => {
  if (ownership === 'modified') await install();
  const path = registration(ownership === 'modified' ? runtimeKey(routes().legacy[2]) : 'aaaaaaaaaaaaaaaa');
  put(path, '// developer-owned\n');
  await fixtureCli(game, ['sync', '--json'], 1);
  expect(read(path)).toBe('// developer-owned\n');
  expect(await install(['--force'], 1)).toContain('UapkgShardRuntime');
  expect(read(path)).toBe('// developer-owned\n');
  if (ownership === 'unowned') expect(exists(runtime + '/.uapkg-generated')).toBe(false);
});

it('keeps the same transitive module when switching between vendored and machine-local bindings', async () => {
  await install();
  const id = routes().legacy[2];
  const key = runtimeKey(id);
  put('uapkg.json', { ...project, vendor: true });
  await install();
  expect(exists(registration(key))).toBe(true);
  expect(exists(bindings + '/bindings.json')).toBe(false);
  const portable = JSON.parse(read('.uapkg/bindings/shards/bindings.json'));
  expect(runtimeKey(id, portable.nodes)).toBe(key);
  await fixtureCli(game, ['vendor', 'verify', '--index']);
  put('uapkg.json', project);
  await install();
  expect(routes().legacy[2]).toBe(id);
  expect(runtimeKey(id)).toBe(key);
  expect(exists('.uapkg/vendor.json')).toBe(false);
  expect(exists('.uapkg/bindings/shards/bindings.json')).toBe(false);
  expect(units()).toHaveLength(1);
});

it.each(['plugin', 'shard'])(
  'installs runtime dependencies for a standalone %s without writing project modules',
  async (kind) => {
    put('uapkg.json', {
      ...project,
      kind,
      ...(kind === 'shard' && { shardType: 'embedded', build: { publicShards: ['legacy', 'pricing'] } }),
    });
    if (kind === 'plugin') put('Game.uplugin', { FileVersion: 3 });
    else put('include/shard.h', '#pragma once\n');
    await install(['--dry-run']);
    expect(exists('uapkg.lock')).toBe(false);
    expect(await install()).toMatch(/from the host project/i);
    expect(read('uapkg.lock')).toContain('Shards/CommonRuntime');
    expect(routes().legacy[2]).toBe(routes().pricing[2]);
    expect(exists(runtime)).toBe(false);
    await install(['--frozen']);
    expect(exists(runtime)).toBe(false);
  },
);

it('leaves a redirected runtime destination and its target untouched', async () => {
  const target = join(root, 'other');
  mkdirSync(target);
  writeFileSync(join(target, 'Mine.cpp'), 'my code');
  symlinkSync(target, join(game, runtime), process.platform === 'win32' ? 'junction' : 'dir');
  expect(await install(['--force'], 1)).toContain('UapkgShardRuntime');
  expect(read(runtime + '/Mine.cpp')).toBe('my code');
  expect(readdirSync(target)).toEqual(['Mine.cpp']);
});

it('cleans the unchanged module after switching to a branch with no shards, lock or state', async () => {
  await install();
  expect(exists(registration(runtimeKey(routes().legacy[2])))).toBe(true);
  rmSync(join(game, '.uapkg/state'), { recursive: true });
  rmSync(join(game, 'uapkg.lock'));
  put('uapkg.json', { kind: 'project', name: 'game', version: '1.0.0' });
  await install();
  expect(exists(runtime)).toBe(false);
  expect(exists('Shards/CommonRuntime/src/State.cpp')).toBe(true);
});

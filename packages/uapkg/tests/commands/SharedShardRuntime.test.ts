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
  shards: { legacy: 'local:Shards/Legacy', pricing: 'local:Shards/Pricing' },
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
  put('Shards/' + folder + '/uapkg.json', { kind: 'shard', name, version, shards });
  put('Shards/' + folder + '/include/shard.h', '#pragma once\nnamespace UAPKG_PRIVATE {}\n');
}
function addRuntime(folder: string, version: string) {
  shard(folder, 'runtime', version);
  put('Shards/' + folder + '/shared/include/shard.h', 'namespace UAPKG_SHARED { UAPKG_EXPORT int& State(); }\n');
  put(
    'Shards/' + folder + '/shared/src/State.cpp',
    '#include "../include/shard.h"\nnamespace UAPKG_SHARED { int& State() { static int N; return N; } }\n',
  );
}
function sharedOnly(name: string, dependencies: string[] = [], shared?: object) {
  put(`Shards/${name}/uapkg.json`, {
    kind: 'shard',
    name,
    version: '1.0.0',
    shared,
    shards: Object.fromEntries(dependencies.map((child) => [child, 'local:../' + child])),
  });
  put(`Shards/${name}/shared/include/shard.h`, '#pragma once\nnamespace UAPKG_SHARED { UAPKG_EXPORT int Step(); }\n');
  const calls = dependencies.map((dep) => `deps::pkg::${dep}::shared::Step()`).join(' + ') || '1';
  put(
    `Shards/${name}/shared/src/State.cpp`,
    `#include "../include/shard.h"\nnamespace UAPKG_SHARED { int Step() { return ${calls}; } }\n`,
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
  sharedOnly('@acme/common');
  sharedOnly('acme');
  sharedOnly('acme-common');
  sharedOnly('suite');
  const shards = {
    '@acme/common': 'local:../@acme/common',
    acme: 'local:../acme',
    'acme-common': 'local:../acme-common',
  };
  const suite = { kind: 'shard', name: 'suite', version: '1.0.0', shards };
  put('Shards/suite/uapkg.json', suite);
  put('uapkg.json', {
    ...project,
    shards: {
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
  const commonKey = runtimeKey(common, nodes);
  const names = moduleNames();
  expect(Object.keys(nodes)).toHaveLength(4);
  expect(names).toHaveLength(4);
  const facade = consumer.facades['@acme/common'];
  expect(read(`${bindings}/${common}/${facade}/uapkg/@acme/common.h`)).toContain(
    `namespace base = ::UAPKG_SHARD_NS_${common}`,
  );
  const wrapper = units().find((unit) => unit.includes('::deps'))!;
  expect(wrapper).toContain(`namespace org::acme { namespace common = ::uapkg_runtime_${commonKey}; }`);
  expect(wrapper).toContain(
    `namespace pkg { namespace acme = ::uapkg_runtime_${runtimeKey(consumer.shards.acme, nodes)}`,
  );
  expect(wrapper).toContain(
    `namespace pkg { namespace acme_common = ::uapkg_runtime_${runtimeKey(consumer.shards['acme-common'], nodes)}`,
  );
  put('Shards/suite/uapkg.json', {
    ...suite,
    shards: { ...shards, '@acme/common': { local: '../@acme/common', alias: 'inner' } },
  });
  await install();
  expect(units().filter((unit) => unit.includes(`namespace inner = ::uapkg_runtime_${commonKey};`))).toHaveLength(1);
  expect(moduleNames()).toEqual(names);
  await install(['--frozen']);
});

it.each([true, false])(
  'binds a shared-only diamond once, keeping runtime dependencies private (index=%s)',
  async (indexing) => {
    put('.uapkg/config.json', { install: { shardIndexing: indexing } });
    put('uapkg.json', { ...project, shards: { suite: 'local:Shards/suite', common: 'local:Shards/common' } });
    sharedOnly('common', [], {
      publicDependencyModuleNames: ['Core', 'Json'],
      privateDependencyModuleNames: ['Projects'],
    });
    sharedOnly('left', ['common']);
    sharedOnly('right', ['common']);
    sharedOnly('suite', ['left', 'right']);
    await install();
    const { consumers, nodes } = graph();
    const { suite, common } = consumers[0].shards;
    const suiteKey = runtimeKey(suite, nodes);
    const commonKey = runtimeKey(common, nodes);
    const names = moduleNames();
    expect(names).toHaveLength(4);
    expect(Object.keys(nodes)).toHaveLength(4);
    expect(nodes[common]).toEqual({
      name: 'common',
      directory: 'Shards/common',
      sources: ['shared/src/State.cpp'],
      version: '1.0.0',
      sharedOnly: true,
      modules: ['UapkgRt_' + commonKey, 'Core', 'Json'],
      dependencies: [],
    });
    expect(nodes[suite]).toEqual({
      name: 'suite',
      directory: 'Shards/suite',
      sources: ['shared/src/State.cpp'],
      version: '1.0.0',
      sharedOnly: true,
      modules: ['UapkgRt_' + suiteKey, 'Core'],
      dependencies: [],
    });
    expect(units()).toHaveLength(4);
    expect(getRules(commonKey)).toContain('PublicDependencyModuleNames.AddRange(new[] { "Core", "Json" })');
    expect(getRules(commonKey)).toContain('PrivateDependencyModuleNames.AddRange(new[] { "Projects" })');
    expect(getRules(suiteKey)).not.toMatch(/Json|Projects/);
    expect(getRules(suiteKey)).not.toContain('UapkgRt_' + commonKey);
    const branches = Object.keys(nodes).filter((id) => id !== common && id !== suite);
    for (const id of branches) {
      const key = runtimeKey(id, nodes);
      expect(getRules(suiteKey)).toContain('UapkgRt_' + key);
      expect(getRules(key)).toContain('UapkgRt_' + commonKey);
      expect(getRules(key)).toContain('"Json"');
      expect(getRules(key)).not.toContain('Projects');
      const wrapper = units().find((unit) => unit.includes(`#define UAPKG_SHARED uapkg_shared_${key}`))!;
      expect(wrapper).toContain(
        `namespace uapkg_shared_${key}::deps { namespace pkg { namespace common = ::uapkg_runtime_${commonKey}; } }`,
      );
      expect(wrapper).toContain(`/${common}/shared.h"`);
    }
    const header = read(`${bindings}/${suite}/binding.h`);
    expect(header).toContain(`namespace UAPKG_SHARD_NS_${suite} = ::uapkg_runtime_${suiteKey};`);
    expect(header).not.toContain('binding.h');
    expect(header).not.toContain('include/shard.h');
    expect(read(`${bindings}/${suite}/include/uapkg/suite.h`)).toContain('namespace pkg { namespace suite = ');
    expect(exists('Source/UapkgIndex')).toBe(indexing);
    if (indexing) {
      const aliases = readdirSync(join(game, '.uapkg/state/i'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      expect(aliases).toHaveLength(2); // The game does not see the two internal branches.
      for (const key of aliases) expect(read(`.uapkg/state/i/${key}/binding.h`)).toContain('= ::uapkg_runtime_');
    }
    const original = read('uapkg.lock');
    await install(['--frozen']);
    expect(read('uapkg.lock')).toEqual(original);
    const conditions = [{ target: 'Editor', publicDependencyModuleNames: ['Json'] }];
    sharedOnly('common', [], {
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
    expect(updated.nodes[next].conditions).toEqual(conditions);
    expect(moduleNames()).toEqual(names);
    expect(getRules(commonKey)).toContain('PrivateDependencyModuleNames.AddRange(new[] { "Engine" })');
    expect(getRules(commonKey)).toContain(`Uapkg.ConfigureRuntime(this, "${next}")`);
    for (const id of branches) {
      const rules = getRules(runtimeKey(id, nodes));
      expect(rules).toContain('UapkgRt_' + commonKey);
      expect(rules).toContain('"JsonUtilities"');
      expect(rules).not.toContain('"Json"');
      expect(rules).toContain(`Uapkg.ConfigureRuntime(this, "${id}", "${next}")`);
    }
    expect(exists(`${bindings}/${common}/shared.h`)).toBe(false);
    expect(units().filter((unit) => unit.includes(`/${next}/shared.h"`))).toHaveLength(2);
    expect(units()).toHaveLength(4);
    expect(read(registration(suiteKey))).toContain('UapkgRt_' + suiteKey);
    await install(['--frozen']);
  },
);

it('keeps shared calls and package metadata stable as a dependency gains and loses a private API', async () => {
  sharedOnly('common');
  sharedOnly('suite', ['common']);
  put('uapkg.json', { ...project, shards: { common: 'local:Shards/common', suite: 'local:Shards/suite' } });
  const consumer = 'Shards/suite/shared/src/State.cpp';
  const original = read(consumer);
  expect(original).toContain('deps::pkg::common::shared::Step()');
  const run = async (mixed: boolean) => {
    if (exists('uapkg.lock')) {
      const lock = read('uapkg.lock');
      const map = read(`${bindings}/bindings.json`);
      await install(['--frozen'], 1);
      expect(read('uapkg.lock')).toBe(lock);
      expect(read(`${bindings}/bindings.json`)).toBe(map);
    }
    await install();
    const { consumers, nodes } = graph();
    const { common, suite } = consumers[0].shards;
    const commonKey = runtimeKey(common, nodes);
    const suiteKey = runtimeKey(suite, nodes);
    expect(!!nodes[common].sharedOnly).toBe(!mixed);
    const native = read(`${bindings}/${common}/binding.h`);
    const api = read(`${bindings}/${common}/shared.h`);
    expect(native).toContain('#include "shared.h"');
    expect(native).not.toContain(`namespace UAPKG_SHARD_NS_${common} = ::uapkg_shared_${commonKey};`);
    if (mixed) {
      expect(native).toContain(`namespace shared = ::uapkg_shared_${commonKey};`);
      expect(native).toContain('#define UAPKG_PRIVATE');
    } else {
      expect(native).toContain(`namespace UAPKG_SHARD_NS_${common} = ::uapkg_runtime_${commonKey};`);
      expect(native).not.toContain('UAPKG_PRIVATE');
    }
    expect(api).toContain(`namespace shared = ::uapkg_shared_${commonKey};`);
    for (const name of ['package', 'version'])
      expect(api).toContain(`namespace ${name} = ::uapkg_shared_${commonKey}::${name};`);
    const caller = units().find((unit) => unit.includes(`#define UAPKG_SHARED uapkg_shared_${suiteKey}`))!;
    expect(caller).toContain(`namespace common = ::uapkg_runtime_${commonKey};`);
    expect(caller).toContain(`/${common}/shared.h"`);
    expect(caller).not.toContain(`${common}/binding.h`);
    expect(getRules(commonKey)).toContain(`Uapkg.ConfigureRuntime(this, "${common}")`);
    expect(read(consumer)).toBe(original);
    expect(units()).toHaveLength(2);
    return { lock: read('uapkg.lock'), common, commonKey, suiteKey, names: moduleNames() };
  };
  const before = await run(false);
  const entry = 'Shards/common/include/shard.h';
  put(entry, '#pragma once\nnamespace UAPKG_PRIVATE { inline int Step() { return shared::Step() + 10; } }\n');
  const mixed = await run(true);
  expect(mixed.lock).not.toBe(before.lock);
  expect(mixed.common).not.toBe(before.common);
  expect(mixed.commonKey).toBe(before.commonKey);
  expect(mixed.suiteKey).toBe(before.suiteKey);
  expect(mixed.names).toEqual(before.names);
  rmSync(join(game, entry));
  expect(await run(false)).toEqual(before);
  await install(['--frozen']);
});

it('routes nested consumer imports through the private graph and pins them in frozen installs', async () => {
  const child = 'Shards/Framework1/uapkg.json';
  const shared = 'Shards/CommonRuntime/uapkg.json';
  const consumer = { conditions: [{ target: 'Game', privateDependencyModuleNames: ['Json'] }] };
  put(child, { ...JSON.parse(read(child)), consumer });
  put(shared, { ...JSON.parse(read(shared)), consumer: { dynamicallyLoadedModuleNames: ['ImageWrapper'] } });
  await install();
  const { legacy, pricing } = routes();
  const map = bindings + '/bindings.json';
  const before = read(map);
  const { nodes } = JSON.parse(before);
  expect(nodes[legacy[1]].consumer).toEqual(consumer);
  expect(nodes[pricing[1]].consumer).toBeUndefined();
  expect(nodes[legacy[2]].consumer).toEqual({ dynamicallyLoadedModuleNames: ['ImageWrapper'] });
  const key = runtimeKey(legacy[2], nodes);
  expect(getRules(key)).not.toContain('ImageWrapper');
  await install(['--frozen']);
  const lock = read('uapkg.lock');
  put(shared, { ...JSON.parse(read(shared)), consumer });
  put(child, { ...JSON.parse(read(child)), consumer: { privateDependencyModuleNames: ['Engine'] } });
  await install(['--frozen'], 1);
  expect(read(map)).toBe(before);
  expect(read('uapkg.lock')).toBe(lock);
  await install();
  const next = routes().legacy;
  expect(read('uapkg.lock')).not.toBe(lock);
  expect(next[2]).not.toBe(legacy[2]);
  expect(runtimeKey(next[2])).toBe(key);
  expect(moduleNames()).toEqual(['UapkgRt_' + key]);
  expect(graph().nodes[next[2]].consumer).toEqual(consumer);
  expect(getRules(key)).toContain(`Uapkg.ConfigureRuntime(this, "${next[2]}")`);
  expect(graph().nodes[next[1]].consumer).toEqual({
    privateDependencyModuleNames: ['Engine'],
  });
  await install(['--frozen']);
});

it('rejects private-only dependencies of shared-only shards before generating any output', async () => {
  put('uapkg.json', { ...project, shards: { suite: 'local:Shards/suite' } });
  shard('ordinary', 'ordinary', '1.0.0');
  sharedOnly('suite', ['ordinary']);
  for (const args of [['--dry-run'], []]) {
    expect(await install(args, 1)).toMatch(/suite.*ordinary.*shared runtime/i);
    expect(exists(runtime)).toBe(false);
    expect(exists('uapkg.lock')).toBe(false);
  }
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
  expect(original[0]).toContain('Shards/CommonRuntime/shared/src/State.cpp');
  expect(original[0]).toContain('#define UAPKG_SHARED uapkg_shared_' + key);
  expect(read(bindings + '/' + id + '/binding.h')).toContain('namespace shared = ::uapkg_shared_' + key);
  expect(read(bindings + '/' + id + '/shared.h')).toContain('Shards/CommonRuntime/shared/include/shard.h');
  expect(read(registration(key))).toContain(`IMPLEMENT_MODULE(FDefaultModuleImpl, UapkgRt_${key})`);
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
  expect(split.join('')).toContain('Shards/Next/shared/src/State.cpp');
  await fixtureCli(game, ['remove', '--shard', 'pricing']);
  expect(units()).toEqual(original);
  await fixtureCli(game, ['remove', '--shard', 'legacy']);
  expect(exists(runtime)).toBe(false);
  expect(exists('Shards/CommonRuntime/shared/src/State.cpp')).toBe(true);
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
    const unit = split.find((text) => text.includes('Shards/' + folder + '/shared/src/State.cpp'));
    expect(unit).toContain('#define UAPKG_SHARED uapkg_shared_' + id);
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

it('refreshes nested translation units without indexing or lock changes on frozen installs', async () => {
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await install();
  const lock = read('uapkg.lock');
  put('Shards/CommonRuntime/shared/src/Other/State.cpp', '// second unit with the same basename\n');
  await install(['--frozen']);
  expect(exists('Source/UapkgIndex')).toBe(false);
  expect(units()).toHaveLength(2);
  expect(units().join('')).toContain('Shards/CommonRuntime/shared/src/Other/State.cpp');
  expect(read(bindings + '/bindings.json')).toContain('UapkgRt_');
  rmSync(join(game, 'Shards/CommonRuntime/shared'), { recursive: true });
  await install(['--frozen']);
  expect(read('uapkg.lock')).toBe(lock);
  expect(exists(runtime)).toBe(false);
  expect(read(bindings + '/bindings.json')).not.toContain('UapkgRt_');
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
  put('Shards/Legacy/src/Nested/Extra.cpp', '// private\n');
  put('Shards/CommonRuntime/shared/src/Nested/Extra.cpp', '// shared\n');
  await fixtureCli(game, ['vendor', 'verify', '--json'], 1);
  expect(read(path)).toBe(before);
  const result = JSON.parse(await fixtureCli(game, ['sync', '--json']));
  expect(result.data).toMatchObject({ consumers: 1, runtimes: 1 });
  const updated = read(path);
  expect(updated).toContain('"src/Nested/Extra.cpp"');
  expect(updated).toContain('"shared/src/Nested/Extra.cpp"');
  expect(units()).toHaveLength(2);
  expect(read('.uapkg/vendor.json')).toBe(saved);
  expect(read('uapkg.lock')).toBe(lock);
  await fixtureCli(game, ['vendor', 'verify']);
  put('Shards/Legacy/src/OneMore.cpp', '// extra\n');
  put('uapkg.json', { ...project, vendor: true, shards: {} });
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
  'installs shared dependencies for a standalone %s without writing project modules',
  async (kind) => {
    put('uapkg.json', { ...project, kind });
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
  expect(exists('Shards/CommonRuntime/shared/src/State.cpp')).toBe(true);
});

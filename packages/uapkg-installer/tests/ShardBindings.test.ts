import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import {
  renderVendorShardBindings,
  verifyVendorShardBindings,
  writeShardBindings,
} from '../src/shards/ShardBindings.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-bindings-'));
  roots.push(root);
  const workspace = join(root, 'game');
  const state = join(workspace, '.uapkg/state/shards');
  const helper = join(workspace, 'Plugins/uapkg/UapkgShardRules');
  const { consumers, nodes } = await shardProbe(workspace);
  const install = () => writeShardBindings(workspace, consumers, nodes);
  const clean = () => writeShardBindings(workspace, [], {});
  return { root, workspace, state, helper, consumers, nodes, install, clean };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('defaults runtimes to Core and adds private CoreUObject only while reflection is present', async () => {
  const { workspace, nodes, consumers } = await fixture();
  const node = nodes.v1!;
  node.shardType = 'runtime';
  const inactive = await renderVendorShardBindings(workspace, consumers, nodes);
  const text = Object.values(inactive).join('\n');
  expect(text).not.toContain('UAPKG_REFLECTED');
  expect(text).not.toContain('ConfigureReflection');
  const rules = async () => {
    const files = await renderVendorShardBindings(workspace, consumers, nodes);
    return Object.entries(files).find(([path]) => path.endsWith('.Build.cs') && path.includes('/UapkgRt_'))![1];
  };
  const plain = await rules();
  expect(plain).toContain('PublicDependencyModuleNames.AddRange(new[] { "Core" })');
  expect(plain).not.toContain('PrivateDependencyModuleNames');
  node.build = {};
  expect(await rules()).toBe(plain);

  delete node.build;
  const header = join(node.directory, 'src/reflection/Item.h');
  const item = '#pragma once\n#include "Item.generated.h"\nUSTRUCT() struct FItem {};';
  await put(header, item);
  await expect(rules()).rejects.toThrow('experimental.runtimeShardReflection');
  node.experimental = { runtimeShardReflection: true };
  const reflected = await rules();
  expect(reflected).toContain('PrivateDependencyModuleNames.AddRange(new[] { "CoreUObject" })');
  expect(reflected).not.toContain('"Engine"');
  node.build = {};
  expect(await rules()).toBe(reflected);
  await rm(header);
  expect(await rules()).toBe(plain);

  node.build = { publicDependencyModuleNames: ['CoreUObject'], privateDependencyModuleNames: ['Core', 'Engine'] };
  const explicit = await rules();
  expect(explicit).toContain('PublicDependencyModuleNames.AddRange(new[] { "CoreUObject" })');
  expect(explicit).toContain('PrivateDependencyModuleNames.AddRange(new[] { "Core", "Engine" })');
  await put(header, item);
  expect(await rules()).toBe(explicit);
});

it('isolates reflected types per runtime without changing consumer rules or public bindings', async () => {
  const { workspace, nodes, consumers, install, state } = await fixture();
  const text = [
    '#pragma once',
    '#include "CoreMinimal.h"',
    '#include "reflection.generated.h"',
    '// FCounter and UStore',
    'USTRUCT() struct FCounter { GENERATED_BODY() };',
    'UCLASS() class UStore : public UObject { GENERATED_BODY() public: UPROPERTY() UAPKG_REFLECTED(FCounter) Value; };',
    'UENUM() enum class EMode : uint8 { On UMETA(DisplayName="FCounter") };',
    'UINTERFACE() class UProbe : public UInterface {}; class IProbe {};',
    'UDELEGATE() DECLARE_DYNAMIC_DELEGATE(FChanged);',
    'VMODULE(Verse=(Name="Example")) namespace Example {}',
  ].join('\n');
  for (const id of ['v1', 'v2']) {
    const node = nodes[id]!;
    node.shardType = 'runtime';
    node.experimental = { runtimeShardReflection: true };
    node.build = { privateDependencyModuleNames: ['Core'] };
    await put(join(node.directory, 'src/reflection.h'), text);
  }
  await install();
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  const headers = Object.entries(files).filter(
    ([path]) => path.endsWith('.h') && path.includes('/Private/UapkgReflection_'),
  );
  expect(headers).toHaveLength(2);
  for (const [path, body] of headers) {
    const id = /UapkgRt_(\w+)\//.exec(path)![1];
    const basename = path.split('/').pop()!.slice(0, -2);
    expect(body).toContain('#include "' + basename + '.generated.h"');
    expect(body).toContain('namespace uapkg_runtime_' + id);
    for (const type of ['FCounter', 'UStore', 'EMode', 'IProbe', 'UProbe', 'FChanged'])
      expect(body).toContain('using ' + type + ' = ::' + type[0] + 'Uapkg' + id + '_' + type.slice(1) + ';');
    expect(body).toContain('UPROPERTY() FUapkg' + id + '_Counter Value;');
    expect(body).toContain('#define UAPKG_REFLECTED_' + id + '_UStore UUapkg' + id + '_Store');
    expect(body).toContain('UMETA(DisplayName="FCounter")');
    expect(body).toContain('VMODULE(Verse=(Name="Uapkg' + id + '_Example")) namespace Uapkg' + id + '_Example');
    expect(body).toContain('// FCounter and UStore');
    const unit = Object.entries(files).find(([p]) => p.includes('/UapkgRt_' + id + '/') && p.endsWith('.cxx'));
    expect(unit![1]).not.toContain('UapkgReflection_');
    expect(files[path.replace(basename + '.h', 'uapkg/reflection/reflection.h')]).toBe(
      '#pragma once\n#include "../../' + basename + '.h"\n',
    );
    const rules = Object.entries(files).find(([p]) => p.endsWith('UapkgRt_' + id + '.Build.cs'))![1];
    expect(rules).toContain('"CoreUObject"');
    expect(rules).not.toContain('bAllowUETypesInNamespaces');
  }
  expect(nodes.v1!.build).toEqual({ privateDependencyModuleNames: ['Core'] });
  expect(await readFile(join(nodes.v1!.directory, 'src/reflection.h'), 'utf8')).toBe(text);
  expect(
    Object.entries(files)
      .filter(([p]) => p.endsWith('/runtime.h'))
      .every(([, txt]) => !txt.includes('FCounter')),
  ).toBe(true);
  const bindings = () => readFile(join(state, 'bindings.json'), 'utf8');
  const initial = await bindings();
  expect(initial).toContain('reflectionHash');
  await put(join(nodes.v1!.directory, 'src/reflection.h'), text + '\n// edited');
  await install();
  expect(await bindings()).not.toEqual(initial);
  await rm(join(nodes.v1!.directory, 'src/reflection.h'));
  await install();
  const updated = await renderVendorShardBindings(workspace, consumers, nodes);
  expect(Object.keys(updated).filter((p) => p.includes('/Private/UapkgReflection_'))).toHaveLength(1);
  expect(Object.keys(updated).filter((p) => p.endsWith('/Private/uapkg/reflection/reflection.h'))).toHaveLength(1);
});

it('generates module-private sources, scopes nested aliases, and shares a diamond node', async () => {
  const { workspace, state, helper, install, clean, nodes, consumers, root } = await fixture();
  const external = join(root, 'external');
  await put(join(external, 'MyModule.Build.cs'), 'unchanged');
  consumers.push(
    { directory: workspace, shards: { counter: 'v1' } },
    { directory: external, shards: { counter: 'v2' } },
  );
  await install();
  const map = join(state, 'bindings.json');
  const contents = await readFile(map, 'utf8');
  const { consumers: entries, nodes: edges } = JSON.parse(contents);
  expect(contents).toBe(JSON.stringify({ consumers: entries, nodes: edges }, null, 2) + '\n');
  const [inventory, crafting, serialization, project, local] = entries;
  const v1 = serialization.shards.counter;
  const v2 = inventory.shards.counter;
  expect(v1).not.toEqual(v2);
  expect(edges[v2]).toMatchObject({
    name: 'counter',
    version: '2.0.0',
    sources: ['src/Common.cpp', 'src/nested/Common.cpp'],
  });
  expect(project).toEqual({ directory: '.', shards: { counter: v1 } });
  expect(local).toEqual({ directory: '../external', shards: { counter: v2 } });
  expect(crafting.shards.counter).toEqual(v2);
  const legacy = inventory.shards['@scope/legacy'];
  const modern = inventory.shards['via-modern'];
  expect(edges[legacy].dependencies).toEqual([v1]);
  expect(edges[modern].dependencies).toEqual([v2]);
  expect(await readFile(join(state, legacy, 'include/uapkg/@scope/legacy.h'), 'utf8')).toContain(
    'namespace org::scope { namespace legacy = ::UAPKG_SHARD_NS_' + legacy,
  );
  expect(await readFile(join(state, modern, 'binding.h'), 'utf8')).toContain(
    'namespace pkg { namespace counter = ::UAPKG_SHARD_NS_' + v2,
  );
  const sources = await readdir(join(state, v2, 'src'));
  expect(sources).toHaveLength(2);
  for (const file of sources) {
    expect(file).toMatch(/\.cxx$/);
    const wrapper = await readFile(join(state, v2, 'src', file), 'utf8');
    expect(wrapper).toContain('#define UAPKG_EMBEDDED UAPKG_SHARD_NS_' + v2);
    expect(wrapper).toContain('#pragma pop_macro("UAPKG_EMBEDDED")');
  }
  const timestamp = (await lstat(map)).mtimeMs;
  await install();
  expect((await lstat(map)).mtimeMs).toBe(timestamp);
  const originalUnit = join(state, v2, 'src', sources[0]);
  const previous = (await lstat(originalUnit)).mtimeMs;
  await put(join(nodes.v2.directory, 'src/Another.cpp'), '// added\n');
  await install();
  expect(Math.abs((await lstat(originalUnit)).mtimeMs - previous)).toBeLessThan(2);
  expect(await readdir(join(state, v2, 'src'))).toHaveLength(3);
  consumers.splice(0, consumers.length, { directory: workspace, shards: { counter: 'v1' } });
  await install();
  await expect(lstat(join(state, v2))).rejects.toMatchObject({ code: 'ENOENT' });
  await clean();
  await clean();
  for (const path of [state, helper]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(external)).toEqual(['MyModule.Build.cs']);
  expect(await readFile(join(external, 'MyModule.Build.cs'), 'utf8')).toBe('unchanged');
  expect(await readdir(nodes.v2.directory)).toContain('include');
});

it('gives consumers their own public alias while sharing a single native binding, including vendored builds', async () => {
  const { workspace, consumers, nodes } = await fixture();
  consumers[0].cppAliases = { counter: 'Items' };
  consumers[1].cppAliases = { counter: 'items' };
  nodes['@scope/legacy'].cppAliases = { counter: 'prior' };
  const entryHeader = join(nodes['@scope/legacy'].directory, 'include/shard.h');
  await put(entryHeader, (await readFile(entryHeader, 'utf8')).replaceAll('deps::pkg::counter', 'deps::prior'));
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  const root = '.uapkg/bindings/shards/';
  const { consumers: entries } = JSON.parse(files[root + 'bindings.json']);
  const [crafting, inventory] = entries;
  const id = inventory.shards.counter;
  expect(crafting.shards.counter).toBe(id);
  expect(crafting.facades.counter).not.toBe(inventory.facades.counter);
  for (const entry of [inventory, crafting]) {
    const alias = entry.directory.endsWith('Inventory') ? 'Items' : 'items';
    const file = files[root + id + '/' + entry.facades.counter + '/uapkg/counter.h'];
    expect(file).toContain('#include "../../binding.h"');
    expect(file).toContain(`namespace ${alias} = ::UAPKG_SHARD_NS_${id}`);
  }
  const legacy = inventory.shards['@scope/legacy'];
  expect(files[root + legacy + '/binding.h']).toContain('namespace prior = ::UAPKG_SHARD_NS_');
});

it('rejects unowned rules plugins and preserves modifications during refresh and cleanup', async () => {
  const { helper, state, install, clean } = await fixture();
  const custom = join(helper, 'user.cpp');
  await put(custom, 'user');
  await expect(install()).rejects.toThrow('unowned');
  await clean();
  expect(await readFile(custom, 'utf8')).toBe('user');
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preflights both generated trees before deleting even one file', async () => {
  const { helper, state, install, clean } = await fixture();
  await install();
  const map = join(state, 'bindings.json');
  await put(map, 'changed');
  await expect(install()).rejects.toThrow('modified');
  await expect(clean()).rejects.toThrow('modified');
  expect(await readFile(map, 'utf8')).toBe('changed');
  expect(await readdir(helper)).toContain('UapkgShardRules.uplugin');
});

it.each(['helper', 'state', 'source'])('rejects a directory link in the %s', async (place) => {
  const { root, workspace, nodes, helper, install } = await fixture();
  const outside = join(root, 'outside');
  await mkdir(outside);
  const link = { helper, state: join(workspace, '.uapkg'), source: join(nodes.v2.directory, 'src/link') }[place]!;
  await symlink(outside, link, 'junction');
  await expect(install()).rejects.toThrow(/link/i);
  expect(await readdir(outside)).toEqual([]);
});

it('rejects ambiguous C++ namespaces, incomplete graphs and cycles before generation', async () => {
  const { helper, nodes, install, consumers } = await fixture();
  nodes.v1.shards = { counter: 'v1' };
  await expect(install()).rejects.toThrow('Circular');
  nodes.v1.shards = { counter: 'missing' };
  await expect(install()).rejects.toThrow('Missing shard binding');
  nodes.v1.shards = {};
  consumers[0].cppAliases = { counter: 'conflict', '@scope/legacy': 'conflict' };
  await expect(install()).rejects.toThrow(/namespace.*@scope\/legacy.*"alias"/);
  await expect(lstat(helper)).rejects.toMatchObject({ code: 'ENOENT' });
});

async function describeProject({ workspace, consumers }: Awaited<ReturnType<typeof fixture>>) {
  await put(join(workspace, 'Game.uproject'), '{}');
  for (const { directory } of consumers) await mkdir(directory, { recursive: true });
  await put(join(consumers[0].directory, 'Inventory.uplugin'), '{"Modules":[{"Name":"Inventory"}]}');
}

it('renders identical vendor output in different checkouts independent of index settings and consumer order', async () => {
  const original = await fixture();
  const { workspace, consumers, nodes } = original;
  const clone = await fixture();
  for (const project of [original, clone]) {
    const counter = project.nodes.v2;
    counter.shardType = 'runtime';
    await put(join(counter.directory, 'include/shard.h'), '// shared header');
    await put(join(counter.directory, 'src/Counter.cpp'), '// shared source');
  }
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  expect(await renderVendorShardBindings(clone.workspace, clone.consumers.reverse(), clone.nodes)).toEqual(files);
  expect(Object.keys(files).filter((name) => name.endsWith('.uapkg-generated'))).toHaveLength(3);
  expect(files['Source/UapkgShardRuntime/.uapkg-generated']).toMatch(/^[a-f0-9]{64}\n$/);
  expect(Object.keys(files).some((name) => name.includes('\\'))).toBe(false);
  for (const content of Object.values(files)) {
    expect(content).not.toContain(workspace);
    expect(content).not.toContain(workspace.replaceAll('\\', '/'));
  }
  await expect(lstat(join(workspace, '.uapkg'))).rejects.toMatchObject({ code: 'ENOENT' });
  await describeProject(original);
  const lookup = join(workspace, '.uapkg/state/shard-index/views.json');
  for (const indexing of [true, false, true]) {
    const warnings: string[] = [];
    await writeShardBindings(workspace, consumers, nodes, indexing, (message) => warnings.push(message), 'vendor');
    expect(warnings).toEqual([]);
    for (const [path, contents] of Object.entries(files))
      expect(await readFile(join(workspace, path), 'utf8')).toBe(contents);
    expect((await verifyVendorShardBindings(workspace, consumers, nodes)).files).toEqual(Object.keys(files).sort());
    if (indexing) {
      const { graph, project, views } = JSON.parse(await readFile(lookup, 'utf8'));
      expect(project).toBe(workspace);
      expect(views.Inventory.name).toMatch(/^UapkgIndex_/);
      const rules = files['Plugins/uapkg/UapkgShardRules/Source/UapkgShardRules.Build.cs'];
      expect(rules).toContain(graph);
      expect(rules).not.toContain(views.Inventory.name);
    } else await expect(lstat(lookup)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('refuses to verify or refresh runtime modules through a redirected Source directory', async () => {
  const { root, workspace, nodes, consumers } = await fixture();
  nodes.v1.shardType = 'runtime';
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  const outside = join(root, 'outside');
  for (const [name, contents] of Object.entries(files))
    await put(
      name.startsWith('Source/') ? join(outside, name.slice('Source/'.length)) : join(workspace, name),
      contents,
    );
  await symlink(outside, join(workspace, 'Source'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(verifyVendorShardBindings(workspace, consumers, nodes)).rejects.toThrow(/link/i);
  await expect(writeShardBindings(workspace, consumers, nodes, true, undefined, 'vendor')).rejects.toThrow(/link/i);
  expect(await readFile(join(outside, 'UapkgShardRuntime/.uapkg-generated'), 'utf8')).toBe(
    files['Source/UapkgShardRuntime/.uapkg-generated'],
  );
});

it('verifies a clean checkout without writing any state, then recreates only the local index on request', async () => {
  const clone = await fixture();
  const { workspace, consumers, nodes, helper } = clone;
  await describeProject(clone);
  const state = join(workspace, '.uapkg/state');
  const map = join(workspace, '.uapkg/bindings/shards/bindings.json');
  const rules = join(helper, 'Source/UapkgShardRules.Build.cs');
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  for (const [name, contents] of Object.entries(files)) await put(join(workspace, name), contents);
  const identity = () => Promise.all([map, rules].map(async (file) => (await lstat(file, { bigint: true })).mtimeNs));
  const before = await identity();
  const { index, files: checked } = await verifyVendorShardBindings(workspace, consumers, nodes);
  expect(checked).toEqual(Object.keys(files).sort());
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  const warnings: string[] = [];
  await index(true, (message) => warnings.push(message));
  expect(warnings).toEqual([]);
  expect(await realpath(join(workspace, 'Source/UapkgIndex'))).toBe(await realpath(join(state, 'UapkgIndex')));
  await expect(lstat(join(state, 'shards'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await identity()).toEqual(before);
  await index(false);
  await expect(lstat(join(workspace, 'Source/UapkgIndex'))).rejects.toMatchObject({ code: 'ENOENT' });
  await put(rules, 'user edit');
  await expect(verifyVendorShardBindings(workspace, consumers, nodes)).rejects.toThrow('UapkgShardRules.Build.cs');
  expect(await readFile(rules, 'utf8')).toBe('user edit');
});

it('switches locations only after both binding trees and helper pass ownership checks', async () => {
  const { workspace, consumers, nodes, state, helper, install, clean } = await fixture();
  const vendor = () => writeShardBindings(workspace, consumers, nodes, false, undefined, 'vendor');
  const portable = join(workspace, '.uapkg/bindings/shards');
  const rules = () => readFile(join(helper, 'Source/UapkgShardRules.Build.cs'), 'utf8');
  await install();
  await vendor();
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  const portableRules = await rules();
  expect(portableRules).toContain('"bindings", "shards"');
  await install();
  await expect(lstat(portable)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await rules()).toContain('"state", "shards"');
  await vendor();
  const map = join(portable, 'bindings.json');
  await put(map, 'user edit');
  await expect(install()).rejects.toThrow('modified');
  await expect(clean()).rejects.toThrow('modified');
  await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(map, 'utf8')).toBe('user edit');
  expect(await rules()).toBe(portableRules);
});

it('disables a modified local index without changing portable files or deleting the edited lookup', async () => {
  const project = await fixture();
  await describeProject(project);
  const { workspace, consumers, nodes } = project;
  await writeShardBindings(workspace, consumers, nodes, true, undefined, 'vendor');
  const lookup = join(workspace, '.uapkg/state/shard-index/views.json');
  const source = join(workspace, 'Source/UapkgIndex');
  expect((await lstat(source)).isSymbolicLink()).toBe(true);
  await put(lookup, 'user edit');
  const warnings: string[] = [];
  const { index, files } = await verifyVendorShardBindings(workspace, consumers, nodes);
  await index(true, (message) => warnings.push(message));
  expect(warnings).toEqual([expect.stringContaining('Using native bindings')]);
  await expect(lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(lookup, 'utf8')).toBe('user edit');
  expect((await verifyVendorShardBindings(workspace, consumers, nodes)).files).toEqual(files);
});

it('rejects external sources and redirected portable output without writing into the destination', async () => {
  const { root, workspace, nodes, consumers } = await fixture();
  const outside = join(root, 'external');
  await mkdir(outside);
  await expect(
    renderVendorShardBindings(workspace, [{ directory: outside, shards: { counter: 'v2' } }], nodes),
  ).rejects.toThrow('external');
  await mkdir(join(workspace, '.uapkg'));
  await symlink(outside, join(workspace, '.uapkg/bindings'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(verifyVendorShardBindings(workspace, consumers, nodes)).rejects.toThrow(/link/i);
  await expect(writeShardBindings(workspace, consumers, nodes, true, undefined, 'vendor')).rejects.toThrow(/link/i);
  expect(await readdir(outside)).toEqual([]);
});

it('rewrites explicit references and local includes only, even with repeated header basenames', async () => {
  const { workspace, nodes, consumers, install } = await fixture();
  const node = nodes.v1!;
  node.shardType = 'runtime';
  node.experimental = { runtimeShardReflection: true };
  const dir = join(node.directory, 'src/reflection');
  await put(join(dir, 'Inner/Value.h'), '#pragma once\n#include "Value.generated.h"\nUSTRUCT() struct FItem {};');
  const original = [
    '#pragma once',
    '#include "Inner/Value.h"',
    '#include "Value.generated.h"',
    'UCLASS() class UStore : public UObject { GENERATED_BODY()',
    '  UFUNCTION() void Update();',
    '  UPROPERTY() UAPKG_REFLECTED(FItem) Value;',
    '  OtherLibrary::FItem Other;',
    '  void Set() { Other.FItem = OtherLibrary::FItem{}; }',
    '  const char* Text = "UAPKG_REFLECTED(FItem)";',
    '};',
  ].join('\n');
  await put(join(dir, 'Value.h'), original);
  const implementation = [
    '#include "uapkg/reflection/Value.h"',
    'using UAPKG_RUNTIME::UStore;',
    'void UStore::Update() { Value = {}; }',
  ].join('\n');
  await put(join(node.directory, 'src/Store.cpp'), implementation);
  await install();
  const files = await renderVendorShardBindings(workspace, consumers, nodes);
  const generated = Object.entries(files).filter(([path]) => path.includes('/Private/UapkgReflection_'));
  expect(generated).toHaveLength(2);
  const inner = generated
    .find(([, body]) => body.includes('USTRUCT()'))![0]
    .split('/')
    .pop();
  const store = generated.find(([, body]) => body.includes('UCLASS()'))![1];
  const forwarders = Object.entries(files).filter(([path]) => path.includes('/Private/uapkg/reflection/'));
  expect(forwarders).toHaveLength(2);
  expect(forwarders.find(([p]) => p.endsWith('/Inner/Value.h'))![1]).toBe(
    '#pragma once\n#include "../../../' + inner + '"\n',
  );
  expect(forwarders.find(([p]) => p.endsWith('/reflection/Value.h'))![1]).not.toContain(inner!);
  expect(Object.values(files).find((body) => body.includes('/Store.cpp'))).not.toContain('UapkgReflection_');
  expect(await readFile(join(node.directory, 'src/Store.cpp'), 'utf8')).toBe(implementation);
  expect(store).toContain('#include "' + inner + '"');
  expect(store).toMatch(/UPROPERTY\(\) FUapkg\w+_Item Value;/);
  expect(store).toContain('OtherLibrary::FItem Other;');
  expect(store).toContain('Other.FItem = OtherLibrary::FItem{};');
  expect(store).toContain('"UAPKG_REFLECTED(FItem)"');
  expect(await readFile(join(dir, 'Value.h'), 'utf8')).toBe(original);
  await rm(join(dir, 'Inner/Value.h'));
  await expect(install()).rejects.toThrow('Unknown reflected type FItem');
});

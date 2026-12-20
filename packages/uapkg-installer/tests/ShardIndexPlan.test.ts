import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { runtimeName, token } from '../src/shards/ShardCpp.ts';
import { planShardIndex, shortIndexKeys } from '../src/shards/ShardIndexPlan.ts';
import { shardRules } from '../src/shards/ShardRules.ts';
import { put, shardProbe } from './fixtures/shardProbe.ts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function descriptor(file: string, ...names: string[]) {
  return put(file, '\uFEFF' + JSON.stringify({ Modules: names.map((Name) => ({ Name })) }));
}

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'uapkg index-'));
  roots.push(workspace);
  const { nodes, consumers } = await shardProbe(workspace);
  const sources = new Map(
    Object.entries(nodes).map(([id, node]) => [
      id,
      node.name === 'counter' ? ['src/Common.cpp', 'src/nested/Common.cpp'] : [],
    ]),
  );
  const project = join(workspace, 'Game.uproject');
  const inventory = join(consumers[0].directory, 'Inventory.uplugin');
  await descriptor(inventory, 'Inventory', 'InventoryEditor');
  await descriptor(join(consumers[1].directory, 'Crafting.uplugin'), 'Crafting');
  await descriptor(join(consumers[2].directory, 'Serialization.uplugin'), 'Serialization');
  consumers.push({ directory: workspace, shards: { counter: 'v2' } });
  const plan = () => planShardIndex(workspace, consumers, nodes, sources);
  return { project, inventory, workspace, consumers, nodes, sources, plan };
}

it('uses only declared consumers and valid descriptors, without parsing module constructors', async () => {
  const { workspace, project, inventory, consumers, plan } = await fixture();
  expect(await plan()).toBeUndefined();
  await descriptor(project, 'Game');
  await descriptor(join(workspace, 'Plugins/Unrelated/Other.uplugin'), 'Unrelated');
  expect([...(await plan())!.views.keys()]).toEqual([
    'Crafting',
    'Game',
    'Inventory',
    'InventoryEditor',
    'Serialization',
  ]);
  await descriptor(inventory, 'Inventory");');
  await expect(plan()).rejects.toThrow('Invalid Unreal module name');
  await descriptor(inventory, 'game');
  await expect(plan()).rejects.toThrow('Ambiguous Unreal module name');
  consumers.splice(0, 3);
  await descriptor(project);
  expect(await plan()).toBeUndefined();
});

it('isolates the same source across modules and versions and shares a diamond within one module', async () => {
  const { project, nodes, plan } = await fixture();
  await descriptor(project, 'Game');
  const { views, aliases, modules } = (await plan())!;
  const { name, keys } = views.get('Inventory')!;
  expect(Object.keys(keys)).toHaveLength(4);
  const v1 = keys[token('v1')],
    v2 = keys[token('v2')];
  expect(v1).not.toBe(v2);
  for (const owner of ['InventoryEditor', 'Crafting', 'Game']) {
    const other = views.get(owner)!.keys[token('v2')];
    expect(other).not.toBe(v2);
    expect(aliases[other].target).toBe(await realpath(nodes.v2.directory));
  }
  const legacy = aliases[keys[token('@scope/legacy')]].files;
  expect(legacy['include/uapkg/@scope/legacy.h']).toContain('#include "../../../binding.h"');
  expect(legacy['binding.h']).toContain(`#include "../${v1}/binding.h"`);
  expect(legacy['binding.h']).toContain('namespace counter = ::uapkg_shard_Inventory_' + token('v1'));
  expect(aliases[keys[token('via-modern')]].files['binding.h']).toContain(`#include "../${v2}/binding.h"`);
  const wrapper = modules[name];
  const sources = Object.keys(wrapper).filter((file) => file.endsWith('.cpp'));
  expect(sources).toHaveLength(4);
  for (const file of sources) {
    expect(file).toMatch(/^u_[a-f0-9]{12}\.cpp$/);
    expect(wrapper[file]).toMatch(/^#ifdef UAPKG_SHARD_NS_[a-f0-9]+\n/);
    expect(wrapper[file]).toContain('#define UAPKG_EMBEDDED uapkg_shard_Inventory_');
    expect(wrapper[file]).toContain('#pragma pop_macro("UAPKG_EMBEDDED")\n#pragma pop_macro("UAPKG_OWNER")\n#endif');
  }
  for (const key of [v1, v2]) {
    const version = key === v1 ? '1.0.0' : '2.0.0';
    expect(aliases[key].files['binding.h']).toContain(`#define UAPKG_SHARD_VERSION "${version}"`);
    expect(aliases[key].files['binding.h']).toContain(`/i/${key}/s/include/shard.h"`);
    for (const file of ['Common.cpp', 'nested/Common.cpp'])
      expect(
        sources.filter(
          (path) =>
            wrapper[path].includes(`/i/${key}/s/src/${file}"`) &&
            wrapper[path].includes(`#define UAPKG_SHARD_VERSION "${version}"`),
        ),
      ).toHaveLength(1);
  }
});

it('uses the consumer alias for IDE facades and the parent shard alias for its own dependencies', async () => {
  const { project, consumers, nodes, plan } = await fixture();
  await descriptor(project, 'Game');
  const before = (await plan())!.views.get('Inventory')!.name;
  consumers[0].cppAliases = { counter: 'items' };
  nodes['via-modern'].cppAliases = { counter: 'inner' };
  const { views, aliases } = (await plan())!;
  const inventory = views.get('Inventory')!;
  expect(inventory.name).not.toBe(before);
  expect(aliases[inventory.keys[token('v2')]].files['include/uapkg/counter.h']).toContain('namespace items =');
  expect(aliases[views.get('Game')!.keys[token('v2')]].files['include/uapkg/counter.h']).toContain(
    'namespace counter =',
  );
  expect(aliases[inventory.keys[token('via-modern')]].files['binding.h']).toContain('namespace inner =');
});

it('changes only affected module names for dependency and source-list changes', async () => {
  const { project, nodes, consumers, sources, plan } = await fixture();
  await descriptor(project, 'Game');
  const original = (await plan())!;
  consumers.reverse();
  sources.get('v2')!.reverse();
  await put(join(nodes.v2.directory, 'src/Common.cpp'), '// Edited in place');
  expect(await plan()).toEqual(original);
  nodes['via-modern'].shards.counter = 'v1';
  const next = (await plan())!;
  expect(next.views.get('Inventory')!.name).not.toBe(original.views.get('Inventory')!.name);
  expect(next.views.get('Game')).toEqual(original.views.get('Game'));
  sources.get('v2')!.push('src/Added.cpp');
  expect((await plan())!.views.get('Game')!.name).not.toBe(original.views.get('Game')!.name);
});

it('keeps repeated diamonds flat and exposes header-only shards without compiling extra sources', async () => {
  const { project, nodes, consumers, sources, plan } = await fixture();
  await descriptor(project, 'Game');
  consumers.splice(0, 3);
  // Twelve layers with two branches each would visit thousands of leaf nodes without deduplication.
  let child = 'v1';
  for (let i = 0; i < 12; i++) {
    const name = 'level-' + i;
    const left = 'left-' + i;
    const right = 'right-' + i;
    for (const branch of [left, right]) {
      nodes[branch] = {
        name: branch,
        version: '1.0.0',
        shardType: 'embedded',
        directory: nodes.v1.directory,
        shards: { [nodes[child].name]: child },
      };
      sources.set(branch, []);
    }
    nodes[name] = {
      name,
      version: '1.0.0',
      shardType: 'embedded',
      directory: nodes.v1.directory,
      shards: { [left]: left, [right]: right },
    };
    sources.set(name, []);
    child = name;
  }
  consumers[0].shards = { [child]: child };
  const { aliases, modules, views } = (await plan())!;
  expect(Object.keys(aliases)).toHaveLength(37);
  const owner = views.get('Game')!;
  expect(Object.keys(modules[owner.name]).filter((file) => file.endsWith('.cpp'))).toHaveLength(2);
  for (const [key, { files }] of Object.entries(aliases)) {
    expect(files['binding.h']).toContain(`/i/${key}/s/include/shard.h"`);
    expect(files['binding.h']).not.toContain('../../');
  }
});

it('adds generated modules only for project files and leaves native compilation available', async () => {
  const { workspace, project, plan } = await fixture();
  await descriptor(project, 'Game');
  const index = (await plan())!;
  const file = 'Source/UapkgShardRules.Build.cs';
  expect(shardRules()[file]).not.toContain('TryIndex');
  expect(shardRules()[file]).toContain('public static void ConfigureIndex(ModuleRules index, string name) { }');
  const helper = shardRules(index)[file];
  expect(helper).not.toContain(workspace);
  expect(helper).toContain('owner.Target.bGenerateProjectFiles && TryIndex(');
  expect(helper).toContain('if (browsing) continue;');
  expect(helper).toContain('if (!addDirectory(src))');
  expect(helper).toContain('owner.PrivateDefinitions');
  for (const [owner, { name, keys }] of index.views) {
    expect(helper).toContain(`{ "${owner}", "${name}" }`);
    expect(index.modules[name][name + '.Build.cs']).toContain(`Uapkg.ConfigureIndex(this, "${owner}")`);
    for (const [id, key] of Object.entries(keys)) expect(helper).toContain(`{ ("${owner}", "${id}"), "${key}" }`);
  }
});

it('extends only colliding prefixes deterministically and fails closed for identical hashes', () => {
  const hashes = ['a'.repeat(64), 'a'.repeat(16) + 'b'.repeat(48), 'c'.repeat(64)];
  const keys = shortIndexKeys(hashes);
  expect([...keys.values()].map((key) => key.length)).toEqual([20, 20, 12]);
  expect(shortIndexKeys([...hashes].reverse())).toEqual(keys);
  expect(() => shortIndexKeys([hashes[0], hashes[0]])).toThrow('Duplicate');
});

it('indexes authored runtime declarations and implementations in their own module view', async () => {
  const { workspace, project, consumers, nodes, sources } = await fixture();
  await descriptor(project, 'Game');
  nodes.v2.shardType = 'runtime';
  nodes.v2.experimental = { runtimeShardReflection: true };
  const index = (await planShardIndex(
    workspace,
    consumers,
    nodes,
    sources,
    new Map([
      [
        'v2',
        [
          { file: 'src/reflection/Item.h', includes: ['#include "CoreMinimal.h"'] },
          { file: 'src/reflection/Other.h', includes: ['#include "OtherLibrary.h"'] },
        ],
      ],
    ]),
  ))!;
  const runtime = index.views.get(runtimeName(token('v2')))!;
  const consumer = index.views.get('Game')!;
  const headers = index.aliases[consumer.keys[token('v2')]].files;
  expect(headers['runtime.h']).toContain('/s/include/shard.h');
  const body = Object.values(index.modules[runtime.name]).join('\n');
  const path = 'include/uapkg/reflection/Item.h';
  const forward = index.aliases[runtime.keys[token('v2')]].files[path];
  expect(headers[path]).toBeUndefined();
  expect(body).not.toContain('src/reflection/');
  expect(body).toContain('#define UAPKG_REFLECTED(Type) Type');
  expect(forward).toContain('/s/src/reflection/Item.h');
  expect(body).toContain('#pragma pop_macro("UAPKG_REFLECTED")');
  expect(forward).toContain('#include "CoreMinimal.h"\nnamespace uapkg_runtime_' + token('v2') + ' {\n#include');
  expect(forward).not.toContain('OtherLibrary.h');
  expect(body).toContain('/s/src/nested/Common.cpp');
  expect(body).not.toContain('UapkgReflection_');
  expect(Object.values(index.modules[consumer.name]).join('\n')).not.toContain('Common.cpp');
});

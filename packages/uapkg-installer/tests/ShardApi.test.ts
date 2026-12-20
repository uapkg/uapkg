import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { renderVendorShardBindings, type ShardBindingNode, type ShardConsumer } from '../src/shards/ShardBindings.ts';
import { token } from '../src/shards/ShardCpp.ts';
import { put } from './fixtures/shardProbe.ts';

const temp: string[] = [];
afterEach(async () => {
  for (const root of temp.splice(0)) await rm(root, { recursive: true, force: true });
});
const map = '.uapkg/bindings/shards/';
const dependency = '@acme/item-kit';
const header = 'uapkg/deps/@acme/item-kit/Data/Item.h';
const type = 'deps::org::acme::item_kit::UItem';
const item =
  '#pragma once\n#include "Item.generated.h"\nUCLASS() class UAPKG_EXPORT UItem : public UObject { GENERATED_BODY() };';
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'shard-public-'));
  temp.push(root);
  const nodes: Record<string, ShardBindingNode> = {};
  async function add(key: string, name: string, shards: Record<string, string> = {}) {
    const directory = join(root, key);
    const node: ShardBindingNode = {
      name,
      directory,
      experimental: { runtimeShardReflection: true },
      shardType: 'runtime',
      version: '1.0.0',
      shards,
      build: { publicShards: Object.keys(shards) },
    };
    nodes[key] = node;
    await put(join(directory, 'include/shard.h'), '#pragma once\n');
    await put(join(directory, 'src/Impl.cpp'), '// empty');
    return node;
  }
  const child = await add('v1', dependency);
  await put(join(child.directory, 'include/reflection/Data/Item.h'), item);
  const parent = await add('shop', 'shop', { [dependency]: 'v1' });
  const consumers: ShardConsumer[] = [{ directory: root, shards: { shop: 'shop' } }];
  const render = () => renderVendorShardBindings(root, consumers, nodes);
  const read = (files: Record<string, string>, id: string) => JSON.parse(files[map + 'bindings.json']).nodes[token(id)];
  return { root, parent, child, consumers, render, read, add };
}

it('uses public headers and declared aliases to bind UHT to the exact instance without rewriting other types', async () => {
  const { root, render, read, parent, consumers, add } = await fixture();
  const v2 = await add('v2', dependency);
  v2.version = '2.0.0';
  await put(join(v2.directory, 'include/reflection/Data/Item.h'), item);
  const second = await add('trade', 'trade', { [dependency]: 'v2' });
  second.cppAliases = { [dependency]: 'stock' };
  consumers.push({
    directory: join(root, 'Other'),
    shards: { trade: 'trade', [dependency]: 'v2' },
    cppAliases: { [dependency]: 'latest' },
  });
  for (const n of [parent, second]) {
    const ref = n === parent ? type : 'deps::stock::UItem';
    await put(
      join(n.directory, 'include/reflection/Cart.h'),
      [
        '#pragma once',
        '#include "' + header + '"',
        '#include "Cart.generated.h"',
        'UCLASS() class UAPKG_EXPORT UCart : public ' + ref + ' { GENERATED_BODY()',
        'UPROPERTY() TObjectPtr<' + ref + '> Item;',
        'UFUNCTION() ' + ref + '* Echo(' + ref + '* Value);',
        '// ' + ref,
        'Other::UItem* Unrelated;',
        '};',
      ].join('\n'),
    );
  }
  const files = await render();
  for (const [pkg, version] of [
    ['shop', 'v1'],
    ['trade', 'v2'],
  ] as const) {
    const id = token(pkg),
      target = token(version);
    const owner = read(files, pkg);
    expect(owner.build.publicShards).toEqual([dependency]);
    expect(owner.modules).toContain('CoreUObject');
    const cpp = Object.entries(files).find(([p]) =>
      p.startsWith('Source/UapkgShardRuntime/UapkgRt_' + id + '/Public/'),
    )![1];
    const concrete = 'UUapkg' + target + '_Item';
    expect(cpp).toContain('class UAPKGRT_' + id.toUpperCase() + '_API UUapkg' + id + '_Cart : public ' + concrete);
    expect(cpp).toContain('TObjectPtr<' + concrete + '>');
    expect(cpp).toContain(concrete + '* Echo(' + concrete + '* Value)');
    expect(cpp).toContain('// deps::');
    expect(cpp).toContain('Other::UItem* Unrelated');
    expect(cpp).toContain('#include "UapkgReflection_' + target);
    expect(files[map + 'imports/' + header]).toContain('0x' + id + 'ULL');
    expect(files[map + id + '/runtime.h']).toContain('uapkg_runtime_' + target);
  }
  expect(files[map + token('v2') + '/' + token('latest') + '/uapkg/@acme/item-kit/Data/Item.h']).toContain(
    'UapkgReflection_' + token('v2'),
  );
  consumers.reverse();
  expect(await render()).toEqual(files);
});

it('uses explicit target visibility, preserves literal guards and never infers public edges', async () => {
  const { parent, render, read } = await fixture();
  const file = join(parent.directory, 'include/nested/More.hpp');
  const directive = '#  include /* header */ <' + header + '>';
  const text = '// ' + type + '\n/*\n' + directive + '\n*/\nauto doc=R"doc(' + type + ')doc";\n';
  parent.build = { privateShards: [dependency] };
  await put(file, text);
  expect(read(await render(), 'shop').build).toEqual(parent.build);
  await put(file, text + '#if WITH_EDITOR\n' + directive + '\n#endif\n');
  await expect(render()).rejects.toThrow('Private shard');
  parent.build = {
    conditions: [
      { withEditor: true, publicShards: [dependency] },
      { withEditor: false, privateShards: [dependency] },
    ],
  };
  const files = await render();
  const edge = token('shop') + '_' + token('v1');
  expect(read(files, 'shop').build).toEqual(parent.build);
  expect(files[map + token('shop') + '/runtime.h']).toContain('#if defined(UAPKG_PUBLIC_' + edge + ')');
  expect(Object.values(files).some((s) => s.includes('#if defined(UAPKG_PRIVATE_' + edge + ')'))).toBe(true);
  expect(files[map + 'imports/' + header]).toContain('Inactive shard import');
  await put(file, text);
  expect(read(await render(), 'shop').build).toEqual(parent.build);
});

it('keeps private reflected uses local and checks referenced dependency header ownership', async () => {
  const { parent, child, render, read } = await fixture();
  parent.build = { privateShards: [dependency] };
  const file = join(parent.directory, 'src/reflection/Cart.h');
  const cart = '#include "Cart.generated.h"\nUCLASS() class UCart { UPROPERTY() TObjectPtr<' + type + '> Item; };';
  await put(file, cart);
  await expect(render()).rejects.toThrow(/Cart.h:2: Include "uapkg\/deps/);
  await put(file, '#include "' + header + '"\n' + cart);
  const files = await render();
  expect(read(files, 'shop').build.privateShards).toEqual([dependency]);
  expect(Object.values(files).some((s) => s.includes('TObjectPtr<UUapkg' + token('v1') + '_Item>'))).toBe(true);
  await put(
    join(child.directory, 'src/reflection/Secret.h'),
    '#include "Secret.generated.h"\nUCLASS() class USecret {};',
  );
  await put(file, cart.replace('UItem', 'USecret'));
  await expect(render()).rejects.toThrow('is private');
  await put(file, cart.replace('UItem', 'UNeverDeclared'));
  await expect(render()).rejects.toThrow('Unknown reflected type');
});

it('reports private, embedded, misspelled and undeclared imports at their source', async () => {
  const { parent, child, render, add } = await fixture();
  const file = join(parent.directory, 'include/shard.h');
  await put(file, '#include "uapkg/deps/ghost/shard.h"');
  await expect(render()).rejects.toThrow(/shop@1.0.0 include\/shard.h:1: Unknown shard "ghost"/);
  await put(file, '#include "uapkg/deps/@acme/item-kit/Hidden.h"');
  await expect(render()).rejects.toThrow('Unknown public header');
  await put(
    join(child.directory, 'src/reflection/Hidden.h'),
    '#include "Hidden.generated.h"\nUSTRUCT() struct FHidden {};',
  );
  await expect(render()).rejects.toThrow('Private header');
  await put(file, 'using T = deps::pkg::unknown::Thing;');
  await expect(render()).rejects.toThrow('Unknown dependency namespace');
  await put(file, '#pragma once');
  const plain = join(child.directory, 'include/shard.h');
  await put(plain, '#include "reflection/Data/Item.h"');
  await expect(render()).rejects.toThrow('uapkg/reflection/Data/Item.h');
  await put(plain, '#include "uapkg/reflection/Hidden.h"');
  await expect(render()).rejects.toThrow('Private reflection');
  await put(plain, '#pragma once');
  const math = await add('math', 'math');
  math.shardType = 'embedded';
  parent.shards = { math: 'math' };
  parent.build = { publicShards: ['math'] };
  await put(file, 'using T = deps::pkg::math::Value;');
  await expect(render()).rejects.toThrow('Cannot expose embedded shard');
});

it('places conditional public and private UHT inputs only in selected portable build directories', async () => {
  const { parent, render, read } = await fixture();
  parent.build = {
    conditions: [{ target: 'Editor', publicShards: [dependency], reflectionHeaders: ['Editor/Extra.h', 'Secret.h'] }],
  };
  await put(
    join(parent.directory, 'include/reflection/Editor/Extra.h'),
    [
      '#pragma once',
      '#if WITH_EDITOR',
      '#include "' + header + '"',
      '#endif',
      '#include "Extra.generated.h"',
      'UCLASS() class UAPKG_EXPORT UExtra { UPROPERTY() TObjectPtr<' + type + '> Item; };',
    ].join('\n'),
  );
  await expect(render()).rejects.toThrow('Unknown build.conditions reflection header "Secret.h"');
  await put(
    join(parent.directory, 'src/reflection/Secret.h'),
    '#include "Secret.generated.h"\nUCLASS() class USecret {};',
  );
  const files = await render();
  const key = token('shop');
  const rule = read(files, 'shop');
  expect(rule.build.conditions[0]).toMatchObject({ reflectionGroup: 0, publicReflection: true });
  expect(rule.modules).not.toContain('CoreUObject');
  const base = map + key + '/r0/';
  const pub = Object.keys(files).find((path) => path.startsWith(base + 'Public/UapkgReflection_'))!;
  expect(files[pub]).toContain('#if WITH_EDITOR\n#include "UapkgReflection_' + token('v1'));
  expect(files[pub]).toContain('TObjectPtr<UUapkg' + token('v1') + '_Item>');
  expect(files[base + 'Private/uapkg/reflection/Secret.h']).toContain('UapkgReflection_' + key);
  expect(Object.keys(files).some((path) => path.startsWith('Source/') && path.includes('UapkgReflection_' + key))).toBe(
    false,
  );
  parent.build = { privateShards: [dependency], conditions: [{ target: 'Editor', reflectionHeaders: ['Secret.h'] }] };
  await expect(render()).rejects.toThrow('Private shard');
});

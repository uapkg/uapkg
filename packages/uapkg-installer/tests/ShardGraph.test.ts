import { expect, it } from 'vite-plus/test';
import type { ShardBindingNode } from '../src/shards/ShardBindings.ts';
import { runtimeKey, token } from '../src/shards/ShardCpp.ts';
import { shardGraph } from '../src/shards/ShardGraph.ts';

it('separates organizations from packages, including packages named pkg and org, and checks explicit aliases', () => {
  const bind = (names: string[], cppAliases?: Record<string, string>) =>
    shardGraph(
      [{ directory: 'Inventory', shards: Object.fromEntries(names.map((name) => [name, name])), cppAliases }],
      Object.fromEntries(
        names.map((name) => [
          name,
          { name, shardType: 'embedded' as const, version: '1.0.0', directory: name, shards: {} },
        ]),
      ),
    );
  const names = ['acme', '@acme/common', '@acme/other', 'acme-common', 'pkg', 'org', '@pkg/pkg', '@org/org'];
  expect(bind(names).keys.size).toBe(names.length);
  expect(bind([...names].reverse()).keys.size).toBe(names.length);
  expect(bind(['@acme/tools', 'other'], { other: 'acme' }).keys.size).toBe(2);
  expect(() => bind(['a', 'b'], { a: 'same', b: 'same' })).toThrow(/Inventory.*"a".*"b".*same.*alias/);
  for (const reserved of ['pkg', 'org']) expect(() => bind(['acme'], { acme: reserved })).toThrow(/pkg.*org/);
});

it('separates stable local runtime names from lockfile identities and managed source IDs', () => {
  const checkout = { name: '@acme/common', version: '1.2.3', local: 'Library/Common' };
  const key = runtimeKey(token('first'), checkout);
  expect(key).toMatch(/^[0-9a-f]{16}$/);
  expect(runtimeKey(token('changed-metadata'), checkout)).toBe(key);
  for (const change of [{ version: '2.0.0' }, { local: '../Common' }, { name: 'common' }])
    expect(runtimeKey(token('first'), { ...checkout, ...change })).not.toBe(key);
  expect(runtimeKey(token('managed'), { ...checkout, local: undefined })).toBe(token('managed'));
});

it('refuses to publish two independent nodes with the same runtime name', () => {
  const checkout = {
    name: 'common',
    directory: '/repo/Game/Library/Common',
    local: 'Library/Common',
    version: '1.0.0',
    shards: {},
    shardType: 'runtime' as const,
  };
  const roots = ['one', 'two'].map((id) => ({ directory: id, shards: { common: id } }));
  expect(() => shardGraph(roots, { one: checkout, two: checkout })).toThrow(/conflicting shard runtime identity/i);
});

it('stores each edge once even when every node in a deep chain is also a direct dependency', () => {
  const nodes: Record<string, ShardBindingNode> = {};
  const roots: Record<string, string> = {};
  const count = 5000;
  for (let i = 0; i < count; i++) {
    const name = 'node' + i;
    const shards: Record<string, string> = {};
    if (i) shards['node' + (i - 1)] = String(i - 1);
    if (i > 1) shards.node0 = '0';
    nodes[i] = { name, shardType: 'embedded' as const, version: '1.0.0', shards, directory: name };
    roots[name] = String(i);
  }
  const graph = shardGraph([{ directory: '.', shards: roots }], nodes);
  expect(Object.keys(graph.bindings)).toHaveLength(count);
  expect(Object.keys(graph.roots[0])).toHaveLength(count);
  expect(Object.values(graph.bindings).reduce((total, node) => total + node.dependencies.length, 0)).toBe(
    2 * count - 3,
  );
  expect(graph.bindings[token('0')].dependencies).toEqual([]);
  expect(graph.roots[0].node0).toBe(token('0'));
  nodes['0'].shards.node4999 = '4999';
  expect(() => shardGraph([{ directory: '.', shards: { node4999: '4999' } }], nodes)).toThrow(/Circular/);
});

it('preserves direct edges across runtime and embedded boundaries', () => {
  const runtime = { version: '1.0.0', shardType: 'runtime' as const, sources: ['src/State.cpp'] };
  const nodes: Record<string, ShardBindingNode> = {
    top: { name: 'top', shardType: 'embedded', version: '1.0.0', directory: 'top', shards: { bridge: 'b' } },
    b: {
      name: 'bridge',
      version: '1.0.0',
      directory: 'bridge',
      shardType: 'runtime',
      shards: { private: 'p', api: 'a' },
    },
    p: { name: 'private', shardType: 'embedded', version: '1.0.0', directory: 'private', shards: {} },
    a: { name: 'api', directory: 'api', ...runtime, shards: { common: 'c' } },
    c: { name: 'common', directory: 'common', ...runtime, shards: {} },
    unused: { name: 'unused', directory: 'unused', ...runtime, shards: {} },
  };
  const { keys, bindings } = shardGraph([{ directory: '.', shards: { top: 'top' } }], nodes);
  expect(keys.size).toBe(5);
  expect(keys.has('unused')).toBe(false);
  expect(bindings[token('b')].dependencies).toEqual([token('a'), token('p')]);
  expect(bindings[token('a')].dependencies).toEqual([token('c')]);
  expect(bindings[token('c')].modules).toEqual(['UapkgRt_' + token('c'), 'Core']);
});

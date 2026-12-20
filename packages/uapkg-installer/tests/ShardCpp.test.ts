import { expect, it } from 'vite-plus/test';
import { shardHeaders, shardSource, runtimeInclude, token } from '../src/shards/ShardCpp.ts';

const node = {
  name: '@scope/price-tools',
  directory: 'Price',
  version: '12.34.56-beta.2+win64',
  shards: { common: 'dependency' },
  build: { publicShards: ['common'] },
  shardType: 'embedded' as const,
  sources: ['src/State.cpp'],
};
const id = token('instance');
const ns = (key: string) => 'uapkg_shard_Inventory_' + key;
const headers = shardHeaders(id, node, 'include/shard.h', ns, (key) => key);

it('scopes author macros around each include and restores preexisting definitions in reverse order', () => {
  const header = runtimeInclude(id, 'include/shard.h', node, 'entry');
  expect(runtimeInclude(id, 'src/State.cpp', node)).not.toContain('UAPKG_REFLECTED');
  const sharedSource = runtimeInclude(id, 'src/State.cpp', { ...node, experimental: { runtimeShardReflection: true } });
  const privateSource = shardSource(ns(id), '../binding.h', 'src/Counter.cpp', node, 'src/Counter.cpp', id);
  expect(privateSource).toContain('@scope/price-tools@12.34.56-beta.2+win64 (embedded src/Counter.cpp)');
  for (const source of [privateSource, sharedSource]) {
    expect(source).toContain('#if __has_include(');
    expect(source).toContain('#error "uapkg');
    expect(source).toContain('uapkg sync');
  }
  expect(header).not.toContain('__has_include');
  expect(header).not.toContain('UAPKG_REFLECTED');
  expect(sharedSource).toContain('#define UAPKG_REFLECTED(Type) UAPKG_REFLECTED_' + id + '_##Type');
  for (const source of [headers['binding.h'], privateSource, header, sharedSource]) {
    const pushed = Array.from(source.matchAll(/#pragma push_macro\("(\w+)"\)/g), ([, macro]) => macro);
    const popped = Array.from(source.matchAll(/#pragma pop_macro\("(\w+)"\)/g), ([, macro]) => macro);
    expect(pushed).toEqual([
      ...(source === sharedSource ? ['UAPKG_REFLECTED'] : []),
      'UAPKG_OWNER',
      ...(source === headers['binding.h'] || source === privateSource
        ? ['UAPKG_EMBEDDED']
        : ['UAPKG_RUNTIME', 'UAPKG_EXPORT']),
      'UAPKG_SHARD_NAME',
      'UAPKG_SHARD_VERSION',
      'UAPKG_SHARD_VERSION_MAJOR',
      'UAPKG_SHARD_VERSION_MINOR',
      'UAPKG_SHARD_VERSION_PATCH',
    ]);
    expect(popped).toEqual(pushed.reverse());
    expect(source).toContain('#define UAPKG_SHARD_NAME "@scope/price-tools"');
    expect(source).toContain('#define UAPKG_SHARD_VERSION "12.34.56-beta.2+win64"');
    expect(source).toContain('#define UAPKG_SHARD_VERSION_MAJOR 12\n');
    expect(source).toContain('#define UAPKG_SHARD_VERSION_MINOR 34\n');
    expect(source).toContain('#define UAPKG_SHARD_VERSION_PATCH 56\n');
    expect(source.indexOf('#pragma pop_macro')).toBeGreaterThan(source.lastIndexOf('#include'));
  }
  for (const source of [headers['binding.h'], privateSource]) {
    expect(source).toContain('#define UAPKG_EMBEDDED ' + ns(id));
    expect(source).not.toContain('#define UAPKG_EXPORT');
    expect(source).not.toContain('#define UAPKG_RUNTIME');
  }
  for (const source of [header, sharedSource]) {
    expect(source).toContain('#define UAPKG_RUNTIME uapkg_runtime_' + id);
    expect(source).toContain('#define UAPKG_EXPORT UAPKGRT_' + id.toUpperCase() + '_API');
    expect(source).not.toContain('#define UAPKG_EMBEDDED');
    expect(source.includes('namespace version {')).toBe(source === header);
  }
  expect(headers['binding.h']).toContain('namespace pkg { namespace common = ::' + ns(token('dependency')));
  expect(headers['binding.h']).toContain('namespace package {');
  expect(privateSource).not.toContain('namespace package {');
});

it('exports runtime calls and metadata directly and hides implementation dependencies', () => {
  const api = runtimeInclude(id, 'include/shard.h', node, 'entry');
  expect(api).toContain(`namespace uapkg_runtime_${id} {`);
  expect(api).toContain('namespace package {');
  expect(api).not.toMatch(/using namespace|UAPKG_EMBEDDED|::deps/);
  const only = shardHeaders(id, { ...node, shardType: 'runtime' }, 'include/shard.h', ns, (key) => key);
  expect(only['binding.h']).toContain(`namespace ${ns(id)} = ::uapkg_runtime_${id};`);
  expect(only['binding.h']).not.toMatch(/::deps|namespace (shared|runtime) =/);
  const facade = 'include/uapkg/@scope/price-tools.h';
  expect(only[facade]).toEqual(headers[facade]);
});

it('preserves package scopes and emits explicit aliases only for the declaring parent', () => {
  const parent = {
    ...node,
    shards: { '@acme/common': 'a', 'acme-common': 'b', '@acme/other': 'c', acme: 'd' },
    build: { publicShards: ['@acme/common', 'acme-common', '@acme/other', 'acme'] },
    cppAliases: { '@acme/other': 'short_name' },
  };
  const files = shardHeaders(id, parent, 'shard.h', ns, (key) => key);
  expect(files['binding.h']).toContain('namespace org::acme { namespace common = ::' + ns(token('a')) + '; }');
  expect(files['binding.h']).toContain('namespace pkg { namespace acme_common = ::' + ns(token('b')));
  expect(files['binding.h']).toContain('namespace pkg { namespace acme = ::' + ns(token('d')));
  expect(files['binding.h']).toContain('namespace short_name = ::' + ns(token('c')));
  expect(files['include/uapkg/@scope/price-tools.h']).toContain(
    'namespace org::scope { namespace price_tools = ::' + ns(id),
  );
});

it('prevents invalid package metadata from entering generated preprocessor directives', () => {
  for (const invalid of [{ version: '1.0.0\n#error' }, { name: 'price"\n#error' }])
    expect(() => runtimeInclude(id, 'a.cpp', { ...node, ...invalid })).toThrow();
});

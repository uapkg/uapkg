import { expect, it } from 'vite-plus/test';
import { shardHeaders, shardSource, sharedHeader, sharedInclude, token } from '../src/shards/ShardCpp.ts';

const node = {
  name: '@scope/price-tools',
  directory: 'Price',
  version: '12.34.56-beta.2+win64',
  shards: { common: 'dependency' },
  sharedSources: ['shared/src/State.cpp'],
};
const id = token('instance');
const ns = (key: string) => 'uapkg_shard_Inventory_' + key;
const headers = shardHeaders(id, node, 'include/shard.h', ns, (key) => key);

it('scopes author macros around each include and restores preexisting definitions in reverse order', () => {
  const header = sharedHeader(id, 'shared/include/shard.h', node);
  const sharedSource = sharedInclude(id, 'shared/src/State.cpp', node);
  const privateSource = shardSource(ns(id), '../binding.h', 'src/Counter.cpp', node, 'src/Counter.cpp');
  expect(privateSource).toContain('@scope/price-tools@12.34.56-beta.2+win64 (private src/Counter.cpp)');
  for (const source of [privateSource, sharedSource]) {
    expect(source).toContain('#if __has_include(');
    expect(source).toContain('#error "uapkg');
    expect(source).toContain('uapkg sync');
  }
  expect(header).not.toContain('__has_include');
  for (const source of [headers['binding.h'], privateSource, header, sharedSource]) {
    const pushed = Array.from(source.matchAll(/#pragma push_macro\("(\w+)"\)/g), ([, macro]) => macro);
    const popped = Array.from(source.matchAll(/#pragma pop_macro\("(\w+)"\)/g), ([, macro]) => macro);
    expect(pushed).toEqual([
      ...(source === headers['binding.h'] || source === privateSource
        ? ['UAPKG_PRIVATE']
        : ['UAPKG_SHARED', 'UAPKG_EXPORT']),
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
    expect(source).toContain('#define UAPKG_PRIVATE ' + ns(id));
    expect(source).not.toContain('#define UAPKG_EXPORT');
    expect(source).not.toContain('#define UAPKG_SHARED');
  }
  for (const source of [header, sharedSource]) {
    expect(source).toContain('#define UAPKG_SHARED uapkg_shared_' + id);
    expect(source).toContain('#define UAPKG_EXPORT UAPKGRT_' + id.toUpperCase() + '_API');
    expect(source).not.toContain('#define UAPKG_PRIVATE');
    expect(source).toContain('namespace uapkg_shared_' + id + ' {');
    expect(source).toContain('namespace version {');
  }
  expect(headers['binding.h']).toContain('namespace pkg { namespace common = ::' + ns(token('dependency')));
  expect(headers['binding.h']).toContain('namespace package {');
  expect(privateSource).not.toContain('namespace package {');
});

it('exposes the runtime through shared and keeps metadata at the package level without exporting private code', () => {
  const api = sharedHeader(id, 'shared/include/shard.h', node);
  expect(api).toMatch(/^#pragma once\n/);
  expect(api).toContain(`namespace uapkg_runtime_${id} {`);
  expect(api).toContain(`namespace shared = ::uapkg_shared_${id};`);
  expect(api).toContain(`namespace package = ::uapkg_shared_${id}::package;`);
  expect(api).toContain(`namespace version = ::uapkg_shared_${id}::version;`);
  expect(api).not.toMatch(/using namespace|UAPKG_PRIVATE|::deps/);
  const only = shardHeaders(id, { ...node, sharedOnly: true }, 'shared/include/shard.h', ns, (key) => key);
  expect(only['binding.h']).toContain(`namespace ${ns(id)} = ::uapkg_runtime_${id};`);
  expect(only['binding.h']).not.toContain(`namespace ${ns(id)} = ::uapkg_shared_${id};`);
  expect(headers['binding.h']).toContain(`namespace ${ns(id)} { namespace shared = ::uapkg_shared_${id}; }`);
  const facade = 'include/uapkg/@scope/price-tools.h';
  expect(only[facade]).toEqual(headers[facade]);
});

it('preserves package scopes and emits explicit aliases only for the declaring parent', () => {
  const parent = {
    ...node,
    shards: { '@acme/common': 'a', 'acme-common': 'b', '@acme/other': 'c', acme: 'd' },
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
    expect(() => sharedInclude(id, 'a.cpp', { ...node, ...invalid })).toThrow();
});

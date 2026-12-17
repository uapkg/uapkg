import { expect, it } from 'vite-plus/test';
import { ManifestSchema, PublishedShardManifestSchema, validateShardFiles } from '../src/index.ts';

const entry = 'include/shard.h';
const header = 'shared/include/shard.h';
const unit = 'shared/src/State.cpp';

it.each([
  'shared/src/part\\State.cpp',
  'shared\\include\\nested.h',
  'shared/include/a"b.h',
  'shared/src/part\nState.cpp',
  'src/part\\State.cpp',
  'include/detail/a"b.inl',
  'src/part\rState.cpp',
  'include/detail/a\u0000b.h',
  'shared/include/detail/a\u007fb.ipp',
])('rejects nonportable source or header paths before generating includes for %j', (file) => {
  expect(() => validateShardFiles([entry, header, unit, file])).toThrow('Unsafe shard include path');
});

it('accepts spaces and non-ASCII characters in regular source paths', () => {
  const nested = 'shared/src/Détails/Some State.cpp';
  expect(validateShardFiles([entry, header, nested, 'include/Über/me too.h'])).toEqual([nested]);
});

it('allows a complete runtime to omit the regular header when it has no private sources', () => {
  expect(validateShardFiles([header, unit])).toEqual([unit]);
  expect(validateShardFiles([header, unit], { shared: {} })).toEqual([unit]);
  expect(() => validateShardFiles(['shared/README.md'])).toThrow('provide include/shard.h');
  expect(validateShardFiles([entry, 'shared/README.md', 'shared/src-docs/example.md'])).toBeUndefined();
  expect(validateShardFiles([entry, 'src/Private.cpp', header, unit])).toEqual([unit]);
  expect(() => validateShardFiles([entry], { shared: {} })).toThrow('shared configuration');
});

it.each(['src/Private.cpp', 'src/nested/Other.cpp', 'src/Private.h'])(
  'requires the regular entry header for private source %s alongside a shared runtime',
  (file) => {
    expect(() => validateShardFiles([header, unit, file])).toThrow('provide include/shard.h');
  },
);

it.each([header, unit, 'shared/include/Other.h', 'shared/src/detail/Header.inl'])(
  'requires the complete shared header and source pair when %s is present',
  (file) => {
    expect(() => validateShardFiles([entry, file])).toThrow(/requires shared\/include\/shard.h.*shared\/src/);
  },
);

it.each([
  'Shared/src/Other.cpp',
  'shared/Src/Other.cpp',
  'shared/src/Other.cxx',
  'shared/include/Other.cpp',
  'shared/src/Unexpected.Build.cs',
  'shared/include/Foo.generated.h',
  'shared/src/Thing.uasset',
  'shared/Plugin.uplugin',
])('rejects invalid source layout or Unreal files at %s', (file) => {
  expect(() => validateShardFiles([entry, header, unit, file])).toThrow(file);
});

const shard = { kind: 'shard', name: 'counter', version: '1.0.0' };
const shared = { publicDependencyModuleNames: ['Core', 'Json'], privateDependencyModuleNames: ['Projects'] };

it('accepts engine dependencies on local and published shards while retaining source restrictions', () => {
  expect(ManifestSchema.parse({ ...shard, shared })).toEqual({ ...shard, shared });
  expect(ManifestSchema.parse({ ...shard, shared: { privateDependencyModuleNames: ['HTTP_2'] } }).shared).toEqual({
    privateDependencyModuleNames: ['HTTP_2'],
  });
  for (const kind of ['plugin', 'project'])
    expect(ManifestSchema.safeParse({ ...shard, kind, shared }).success).toBe(false);
  expect(PublishedShardManifestSchema.parse({ ...shard, shared })).toEqual({ ...shard, shared });
  for (const child of ['local:./Other', 'link:./Other', 'workspace:*', 'catalog:'])
    expect(PublishedShardManifestSchema.safeParse({ ...shard, shared, shards: { other: child } }).success).toBe(false);
  expect(PublishedShardManifestSchema.safeParse(shard).success).toBe(true);
});

it.each([
  '',
  '1Module',
  'Json ',
  'Other/Module',
  'Foo.Bar',
  'Json\n',
  'Json"); throw new Exception("',
  'UapkgRt_1234567890abcdef',
  'uapkgindex_0123456789ab',
  'Two Words',
  'uapkgshardruntime',
  'UapkgShardRules',
])('rejects unsafe or reserved runtime module %j', (name) => {
  expect(ManifestSchema.safeParse({ ...shard, shared: { publicDependencyModuleNames: [name] } }).success).toBe(false);
  expect(
    PublishedShardManifestSchema.safeParse({ ...shard, shared: { publicDependencyModuleNames: [name] } }).success,
  ).toBe(false);
});

it.each([
  { publicDependencyModuleNames: ['Core', 'CORE'] },
  { privateDependencyModuleNames: ['Json', 'Json'] },
  { publicDependencyModuleNames: ['Projects'], privateDependencyModuleNames: ['projects'] },
  { privateDependencyModuleNames: 'Engine' },
  { publicDependencyModuleNames: [false] },
  { privateDependencies: ['Json'] },
])('rejects duplicated or malformed shared module lists %j', (config) => {
  expect(ManifestSchema.safeParse({ ...shard, shared: config }).success).toBe(false);
});

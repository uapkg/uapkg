import { expect, it } from 'vite-plus/test';
import { ManifestSchema, PublishedShardManifestSchema, validateShardFiles } from '../src/index.ts';

const entry = 'include/shard.h';
const embedded = { shardType: 'embedded' } as const;
const runtime = { shardType: 'runtime' } as const;
const unit = 'src/State.cpp';
it.each([
  'include\\nested.h',
  'src/part\\State.cpp',
  'src/part\nState.cpp',
  'include/detail/a"b.inl',
  'src/part\rState.cpp',
  'include/detail/a\u0000b.h',
  'include/detail/a\u007fb.ipp',
])('rejects unsafe paths %j', (file) => {
  expect(() => validateShardFiles([entry, unit, file], runtime)).toThrow('Unsafe shard include path');
});

it('requires an explicit compilation owner for local and published manifests', () => {
  const base = { kind: 'shard', name: 'counter', version: '1.0.0' };
  for (const schema of [ManifestSchema, PublishedShardManifestSchema]) {
    for (const shardType of [undefined, 'private', 'shared', 'mixed', ''])
      expect(schema.safeParse({ ...base, shardType }).success).toBe(false);
    for (const type of [embedded, runtime]) {
      expect(schema.safeParse({ ...base, ...type }).success).toBe(true);
      for (const field of ['shared', 'consumer'])
        expect(schema.safeParse({ ...base, ...type, [field]: {} }).success).toBe(false);
    }
  }
  for (const kind of ['plugin', 'project']) {
    expect(ManifestSchema.safeParse({ ...base, kind, ...runtime }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, kind, build: {} }).success).toBe(false);
  }
});

it('requires a common entry point and allows only embedded shards to be header-only', () => {
  const nested = 'src/Détails/Some State.cpp';
  expect(validateShardFiles([entry, 'include/Über/me too.h'], embedded)).toEqual([]);
  expect(() => validateShardFiles([entry], runtime)).toThrow('at least one .cpp');
  for (const type of [embedded, runtime]) {
    expect(validateShardFiles([entry, unit, nested], type)).toEqual([nested, unit]);
    expect(() => validateShardFiles([unit], type)).toThrow('include/shard.h');
    for (const file of ['shared/include/shard.h', 'shared/src/Old.cpp', 'Shared/Src/foo.h'])
      expect(() => validateShardFiles([entry, unit, file], type)).toThrow('Split mixed');
  }
});

it.each([
  'src/Other.cxx',
  'include/Other.cpp',
  'src/Unexpected.Build.cs',
  'include/Foo.generated.h',
  'src/Thing.uasset',
  'Plugin.uplugin',
])('rejects invalid source layout or Unreal files at %s', (file) => {
  expect(() => validateShardFiles([entry, unit, file], runtime)).toThrow(file);
});

const shard = { kind: 'shard', shardType: 'runtime', name: 'counter', version: '1.0.0' };
const build = { publicDependencyModuleNames: ['Core', 'Json'], privateDependencyModuleNames: ['Projects'] };

it('accepts engine dependencies on local and published shards while retaining source restrictions', () => {
  expect(ManifestSchema.parse({ ...shard, build })).toEqual({ ...shard, build });
  expect(ManifestSchema.parse({ ...shard, build: { privateDependencyModuleNames: ['HTTP_2'] } }).build).toEqual({
    privateDependencyModuleNames: ['HTTP_2'],
  });
  for (const kind of ['plugin', 'project'])
    expect(ManifestSchema.safeParse({ ...shard, kind, build }).success).toBe(false);
  expect(PublishedShardManifestSchema.parse({ ...shard, build })).toEqual({ ...shard, build });
  for (const child of ['local:./Other', 'link:./Other', 'workspace:*', 'catalog:'])
    expect(PublishedShardManifestSchema.safeParse({ ...shard, build, dependencies: { other: child } }).success).toBe(
      false,
    );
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
  expect(ManifestSchema.safeParse({ ...shard, build: { publicDependencyModuleNames: [name] } }).success).toBe(false);
  expect(
    PublishedShardManifestSchema.safeParse({ ...shard, build: { publicDependencyModuleNames: [name] } }).success,
  ).toBe(false);
});

it.each([
  { publicDependencyModuleNames: ['Core', 'CORE'] },
  { privateDependencyModuleNames: ['Json', 'Json'] },
  { publicDependencyModuleNames: ['Projects'], privateDependencyModuleNames: ['projects'] },
  { privateDependencyModuleNames: 'Engine' },
  { publicDependencyModuleNames: [false] },
  { privateDependencies: ['Json'] },
])('rejects duplicated or malformed build module lists %j', (config) => {
  expect(ManifestSchema.safeParse({ ...shard, build: config }).success).toBe(false);
});

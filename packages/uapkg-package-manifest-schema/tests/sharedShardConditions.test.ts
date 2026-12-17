import { expect, it } from 'vite-plus/test';
import { ManifestSchema, PublishedShardManifestSchema } from '../src/index.ts';

const shard = { kind: 'shard', shardType: 'embedded', name: 'counter', version: '1.0.0' };
const schemas = [ManifestSchema, PublishedShardManifestSchema];
const feature = { privateDefinitions: ['COMMON_FEATURE=1'] };

it('supports private and dynamic imports for consumers independently of the generated runtime', () => {
  const consumer = {
    privateDependencyModuleNames: ['Json'],
    dynamicallyLoadedModuleNames: ['ImageWrapper'],
    conditions: [
      {
        target: 'Editor',
        platform: 'Win64',
        configuration: 'Development',
        withEditor: true,
        withDevAutomationTests: true,
        privateDependencyModuleNames: ['AssetTools'],
      },
      { target: 'Game', dynamicallyLoadedModuleNames: ['AssetTools'] },
    ],
  };
  const shared = { ...feature, dynamicallyLoadedModuleNames: ['Json'] };
  for (const schema of schemas) {
    expect(schema.parse({ ...shard, build: consumer }).build).toEqual(consumer);
    expect(schema.parse({ ...shard, shardType: 'runtime', build: shared })).toMatchObject({ build: shared });
  }
  for (const kind of ['plugin', 'project'])
    expect(ManifestSchema.safeParse({ ...shard, kind, build: consumer }).success).toBe(false);
});

it.each([
  {},
  { publicDependencyModuleNames: ['Core'] },
  { publicDefinitions: ['WITH_FOO=1'] },
  { privateDefinitions: ['WITH_FOO=1'] },
  { privateDependencyModuleNames: ['UapkgRt_123'] },
  { dynamicallyLoadedModuleNames: ['Core'] },
  { privateDependencyModuleNames: ['Json'], dynamicallyLoadedModuleNames: ['json'] },
  { conditions: [{ privateDependencyModuleNames: ['Json'] }] },
  { conditions: [{ target: 'Editor' }] },
  { conditions: [{ target: 'Game', publicDependencyModuleNames: ['Engine'] }] },
  { conditions: [{ withEditor: true, privateDefinitions: ['WITH_FOO'] }] },
  { conditions: [{ withEditor: false, publicDefinitions: ['WITH_FOO'] }] },
  { conditions: [{ withDevAutomationTests: 1, dynamicallyLoadedModuleNames: ['AssetTools'] }] },
  {
    privateDependencyModuleNames: ['Projects'],
    conditions: [{ target: 'Game', dynamicallyLoadedModuleNames: ['projects'] }],
  },
])('rejects unsupported embedded settings %j', (consumer) => {
  for (const schema of schemas) expect(schema.safeParse({ ...shard, build: consumer }).success).toBe(false);
});

it('allows additive Unreal settings for each matching target on local and distributed shards', () => {
  const shared = {
    publicDependencyModuleNames: ['Core'],
    privateDefinitions: ['COMMON_VALUE=-4', 'WITH_COMMON', 'COMMON_KIND=Fast', 'COMMON_MASK=0xFE'],
    dynamicallyLoadedModuleNames: ['ImageWrapper'],
    conditions: [
      {
        target: 'Editor',
        platform: 'Win64',
        configuration: 'Development',
        withEditor: true,
        withDevAutomationTests: true,
        publicDependencyModuleNames: ['Json'],
        privateDependencyModuleNames: ['Projects'],
        dynamicallyLoadedModuleNames: ['AssetTools'],
        ...feature,
      },
      { target: 'Game', privateDefinitions: ['COMMON_FEATURE=0'] },
      { withEditor: false, privateDependencyModuleNames: ['AssetTools'] },
      { withDevAutomationTests: false, privateDependencyModuleNames: ['Json'] },
    ],
  };
  for (const schema of schemas)
    expect(schema.parse({ ...shard, shardType: 'runtime', build: shared }).build).toEqual(shared);
});

it.each([
  { publicDefinitions: ['WITH_COMMON=1'] },
  { privateDefinitions: ['UAPKG_EXPORT'] },
  { privateDefinitions: ['UE_BUILD_SHIPPING=0'] },
  { privateDefinitions: ['WITH_EDITOR=1'] },
  { privateDefinitions: ['NAME=a b'] },
  { privateDefinitions: ['DEF=1\n#undef ORIG'] },
  { privateDefinitions: ['NAME=1;'] },
  { privateDefinitions: ['NAME="abc"'] },
  { privateDefinitions: ['VALUE', 'VALUE=1'] },
  { dynamicallyLoadedModuleNames: ['Json', 'JSON'] },
  { dynamicallyLoadedModuleNames: ['Core'] },
  { dynamicallyLoadedModuleNames: ['UapkgRt_1234'] },
  { dynamicallyLoadedModuleNames: ['Json'], privateDependencyModuleNames: ['JSON'] },
  { ...feature, conditions: [{ target: 'Client', privateDefinitions: ['COMMON_FEATURE=0'] }] },
  {
    conditions: [
      { platform: 'WIN64', ...feature },
      { platform: 'Win64', ...feature },
    ],
  },
  {
    conditions: [
      { target: 'Game', ...feature },
      { configuration: 'Shipping', ...feature },
    ],
  },
  {
    conditions: [
      { withDevAutomationTests: true, publicDependencyModuleNames: ['Json'] },
      { withEditor: true, dynamicallyLoadedModuleNames: ['JSON'] },
    ],
  },
])('rejects reserved, conflicting or unsafe runtime settings %j', (shared) => {
  for (const schema of schemas)
    expect(schema.safeParse({ ...shard, shardType: 'runtime', build: shared }).success).toBe(false);
});

it.each([
  { target: 'Editor' },
  { ...feature },
  { target: 'Switch', ...feature },
  { target: 'Game', publicDefinitions: ['WITH_GAME'] },
  { configuration: 'Release', ...feature },
  { platform: 'Win64" || true', ...feature },
  { withEditor: 'true', ...feature },
  { withDevAutomationTests: 1, ...feature },
  { target: 'Game', dynamicallyLoadedModuleNames: ['Json");throw new Exception();'] },
  { target: 'Game', privateDependencyModuleNames: ['Core'] },
])('rejects invalid condition %j', (rule) => {
  for (const schema of schemas)
    expect(schema.safeParse({ ...shard, shardType: 'runtime', build: { conditions: [rule] } }).success).toBe(false);
});

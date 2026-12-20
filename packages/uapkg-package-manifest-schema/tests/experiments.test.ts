import { Experiments, manifestContext, sameExperiments, experimentHistory } from '@uapkg/common-schema';
import { expect, it } from 'vite-plus/test';
import {
  ManifestSchema,
  ShardManifestSchema,
  effectiveShardBuild,
  validateShardCpp,
  ignoredSettingsWarnings,
  authorizeDependency,
} from '../src/index.ts';

const base = { name: 'inventory', version: '1.0.0' };
const enabled = { experimental: { runtimeShardReflection: true } };
const runtime = { ...base, kind: 'shard', shardType: 'runtime' } as const;
const feature = Experiments.RuntimeShardReflection;

it('uses explicit flags at any level and leaves the manifest serializable', () => {
  for (const meta of [{ kind: 'project' }, { kind: 'plugin' }, { kind: 'shard', shardType: 'embedded' }, runtime]) {
    const input = { ...base, ...meta };
    const manifest = ManifestSchema.parse({ ...input, ...enabled });
    expect(manifestContext(manifest).experiments.has(feature)).toBe(true);
    expect(JSON.parse(JSON.stringify(manifest)).experimental).toEqual(enabled.experimental);
    expect(manifestContext(ManifestSchema.parse(input)).experiments.has(feature)).toBe(false);
    expect(() => authorizeDependency(ManifestSchema.parse(input), manifest)).toThrow('must explicitly authorize');
  }
  expect(sameExperiments({}, { experimental: { runtimeShardReflection: false } })).toBe(true);
  expect(experimentHistory.has(feature.id)).toBe(false);
});

it('rejects unknown keys, including false flags, and nonboolean values', () => {
  for (const key of ['runtimeShardReflections', 'nonsense', 'constructor', '__proto__']) {
    const parse = () => ManifestSchema.parse({ ...runtime, experimental: { [key]: false } });
    expect(parse).toThrow(key === 'runtimeShardReflections' ? 'Did you mean' : 'Unknown experimental feature');
  }
  for (const value of [1, 'true', null, {}, []]) {
    expect(ManifestSchema.safeParse({ ...runtime, experimental: { runtimeShardReflection: value } }).success).toBe(
      false,
    );
  }
});

it('ignores only reflection settings while retaining ordinary target rules and the wire declaration', () => {
  const modules = { withEditor: true, privateDependencyModuleNames: ['UnrealEd'] };
  const build = {
    conditions: [
      { ...modules, reflectionHeaders: 42 },
      { platform: 'Win64', reflectionHeaders: ['Extra.h'] },
    ],
  };
  const off = ShardManifestSchema.parse({ ...runtime, build });
  expect(off.build).toEqual(build);
  expect(ignoredSettingsWarnings(off).map((item) => item.code)).toEqual([
    'EXPERIMENTAL_SETTING_IGNORED',
    'EXPERIMENTAL_SETTING_IGNORED',
  ]);
  expect(effectiveShardBuild(off)).toEqual({ conditions: [modules] });
  expect(() => ShardManifestSchema.parse({ ...runtime, ...enabled, build })).toThrow('reflectionHeaders');
  expect(() => ShardManifestSchema.parse({ ...runtime, build: { conditions: [{ ...modules, typo: true }] } })).toThrow(
    'typo',
  );
});

it.each([
  'UCLASS',
  'UENUM',
  'USTRUCT',
  'UPROPERTY',
  'UFUNCTION',
  'UDELEGATE',
  'UINTERFACE',
  'GENERATED_BODY',
  'DECLARE_DYNAMIC_DELEGATE',
  'UAPKG_REFLECTED',
])('reports a precise line and remedy for disabled %s', (macro) => {
  const text = '// UCLASS()\nconst char* S="UPROPERTY()";\n';
  expect(validateShardCpp('src/State.cpp', text, runtime)).toBeUndefined();
  expect(() => validateShardCpp('src/State.cpp', text + macro + '()', runtime)).toThrow('src/State.cpp:3: ' + macro);
  expect(() => validateShardCpp('src/State.cpp', text + macro + '()', runtime)).toThrow(
    'experimental.runtimeShardReflection',
  );
  expect(() => validateShardCpp('src/State.cpp', text + macro + '()', { ...enabled, shardType: 'embedded' })).toThrow(
    'Embedded shards cannot',
  );
});

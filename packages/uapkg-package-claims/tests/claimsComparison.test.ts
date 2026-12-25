import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { PackageRegistryManifestSchema, toRegistryDependencyRecordDeclaration } from '@uapkg/registry-schema';
import { describe, expect, it } from 'vite-plus/test';
import { claimsFromRegistryVersion, compareClaims, normalizePackageClaims, type PackageClaims } from '../src/index.ts';

const NAME = PackageNameSchema.parse('my-plugin');
const VERSION = PackageVersionSchema.parse('1.2.3');

function packagedClaims(overrides: Partial<Record<string, unknown>> = {}): PackageClaims {
  const result = normalizePackageClaims({
    name: 'my-plugin',
    version: '1.2.3',
    kind: 'plugin',
    dependencies: { foo: '^1.0.0' },
    ...overrides,
  });
  if (!result.ok) throw new Error('fixture claims invalid');
  return result.value;
}

function registryEntry(overrides: Partial<Record<string, unknown>> = {}) {
  const { kind, ...fields } = overrides;
  const entry = {
    meta: { publishedAt: 1_700_000_000 },
    gitTree: 'a'.repeat(40),
    releaseFiles: {
      package: {
        url: 'https://example.com/releases/package.tgz',
        integrity: { hash: `sha256:${'b'.repeat(64)}`, size: 1234 },
      },
    },
    dependencies: { foo: '^1.0.0' },
    ...fields,
  };
  return PackageRegistryManifestSchema.parse({
    name: NAME,
    kind,
    packageSource: { type: 'git', url: 'https://example.com/source' },
    versions: { [VERSION]: entry },
  }).versions[VERSION];
}

describe('compareClaims', () => {
  it.each(['dependencies', 'peerDependencies'])(
    'normalizes default inheritance without erasing named %s sources',
    (bucket) => {
      const record = (registry: string) => ({ [bucket]: { bar: { version: '^2', registry } } });
      const packaged = packagedClaims(record('default'));
      const claims = (registry: string) => claimsFromRegistryVersion(NAME, VERSION, registryEntry(record(registry)));
      expect(compareClaims(packaged, claims('default')).equal).toBe(true);
      expect(compareClaims(packaged, claims('studio')).differences).toMatchObject([{ key: bucket }]);
    },
  );
  it('verifies registry and Git shard aliases as part of the mandatory graph', () => {
    const shards = {
      common: { version: '^2', alias: 'Common' },
      math: { git: 'https://example.com/math.git', branch: 'main', alias: 'VectorMath' },
    };
    const packaged = packagedClaims({ dependencies: shards });
    const registry = registryEntry({ dependencies: shards });
    expect(toRegistryDependencyRecordDeclaration(registry.dependencies)).toEqual(shards);
    expect(packaged.dependencies?.math?.alias).toBe('VectorMath');
    expect(compareClaims(packaged, claimsFromRegistryVersion(NAME, VERSION, registry)).equal).toBe(true);
    for (const common of ['^2', { version: '^2', alias: 'Other' }]) {
      const changed = registryEntry({ dependencies: { ...shards, common } });
      expect(compareClaims(packaged, claimsFromRegistryVersion(NAME, VERSION, changed)).differences).toMatchObject([
        { key: 'dependencies' },
      ]);
    }
    expect(() => registryEntry({ peerDependencies: shards })).toThrow();
    expect(() => registryEntry({ dependencies: { common: { version: '*', alias: 'using' } } })).toThrow();
  });
  it('validates runtime configuration in the archive and compares its dependency graph with regular shard claims', () => {
    const declaration = { kind: 'shard', shardType: 'runtime', dependencies: { runtime: '^2' } };
    const build = {
      privateShards: ['runtime'],
      publicDependencyModuleNames: ['Json'],
      privateDependencyModuleNames: ['Projects'],
    };
    const packaged = packagedClaims({ ...declaration, build });
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry(declaration), 'shard');
    expect(compareClaims(packaged, registry).equal).toBe(true);
    expect(packaged).not.toHaveProperty('build');
    expect(
      normalizePackageClaims({
        name: NAME,
        version: VERSION,
        ...declaration,
        build: { publicDependencyModuleNames: ['../Invalid'] },
      }).ok,
    ).toBe(false);
    expect(
      normalizePackageClaims({
        name: NAME,
        version: VERSION,
        ...declaration,
        build,
        dependencies: { runtime: 'local:./Other' },
      }).ok,
    ).toBe(false);
  });

  it('compares shard edges in both directions and rejects package-kind substitution', () => {
    const shards = { counter: '^2', shared: { git: 'https://example.test/shared.git', branch: 'stable' } };
    const packaged = packagedClaims({ dependencies: shards });
    const projected = claimsFromRegistryVersion(NAME, VERSION, registryEntry({ dependencies: shards }));
    expect(compareClaims(packaged, projected).equal).toBe(true);
    expect(compareClaims(packagedClaims(), projected).differences.map((d) => d.key)).toEqual(['dependencies']);
    expect(compareClaims(packaged, claimsFromRegistryVersion(NAME, VERSION, registryEntry())).equal).toBe(false);
    const shard = packagedClaims({
      kind: 'shard',
      shardType: 'embedded',
      build: { privateShards: Object.keys(shards) },
      dependencies: shards,
    });
    const entry = registryEntry({ dependencies: shards });
    const plugin = claimsFromRegistryVersion(NAME, VERSION, entry);
    expect(compareClaims(shard, plugin).differences.map((d) => d.key)).toEqual(['kind']);
    expect(compareClaims(shard, claimsFromRegistryVersion(NAME, VERSION, entry, 'shard')).equal).toBe(true);
    expect(compareClaims(plugin, claimsFromRegistryVersion(NAME, VERSION, entry, 'plugin')).equal).toBe(true);
  });

  it('rejects remote checkout paths, invalid package kinds and peer edges on shards', () => {
    for (const overrides of [
      { kind: 'unknown' },
      { kind: 'project' },
      { kind: 'shard', shardType: 'embedded', peerDependencies: { other: '*' } },
      { dependencies: { common: 'local:../Common' } },
      { dependencies: { common: { local: '../Common' } } },
      { dependencies: { mesh: 'link:../Mesh' } },
      { peerDependencies: { mesh: 'local:../Mesh' } },
    ]) {
      expect(normalizePackageClaims({ name: NAME, version: VERSION, ...overrides }).ok).toBe(false);
      expect(() => registryEntry(overrides)).toThrow();
    }
  });

  it('matches identical mandatory cores', () => {
    const packaged = packagedClaims();
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    const result = compareClaims(packaged, registry);
    expect(result.equal).toBe(true);
    expect(result.packagedHash).toBe(result.registryHash);
    expect(result.differences).toEqual([]);
  });

  it('treats empty and omitted dependency buckets identically', () => {
    const packaged = packagedClaims({ peerDependencies: {} });
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    expect(compareClaims(packaged, registry).equal).toBe(true);
  });

  it('fails when the registry omits a packaged dependency', () => {
    const packaged = packagedClaims({ dependencies: { foo: '^1.0.0', hidden: '^9.0.0' } });
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    const result = compareClaims(packaged, registry);
    expect(result.equal).toBe(false);
    expect(result.differences.map((difference) => difference.key)).toContain('dependencies');
  });

  it('fails when the registry declares an extra dependency', () => {
    const packaged = packagedClaims();
    const registry = claimsFromRegistryVersion(
      NAME,
      VERSION,
      registryEntry({ dependencies: { foo: '^1.0.0', injected: '^1.0.0' } }),
    );
    expect(compareClaims(packaged, registry).equal).toBe(false);
  });

  it('fails when private disagrees', () => {
    const packaged = packagedClaims({ private: true });
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    const result = compareClaims(packaged, registry);
    expect(result.equal).toBe(false);
    expect(result.differences.map((difference) => difference.key)).toContain('private');
  });

  it('reads records without a private field as false', () => {
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    expect(registry.private).toBe(false);
    expect(compareClaims(packagedClaims(), registry).equal).toBe(true);
  });

  it('compares explicit external registry aliases', () => {
    const packaged = packagedClaims({
      dependencies: { foo: { version: '^1.0.0', registry: 'internal' } },
    });
    const matching = claimsFromRegistryVersion(
      NAME,
      VERSION,
      registryEntry({ dependencies: { foo: { version: '^1.0.0', registry: 'internal' } } }),
    );
    const inherited = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    expect(compareClaims(packaged, matching).equal).toBe(true);
    expect(compareClaims(packaged, inherited).equal).toBe(false);
  });

  it('ignores unknown members of the registry record', () => {
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry({ futureOptional: 'anything' }));
    expect(compareClaims(packagedClaims(), registry).equal).toBe(true);
  });

  it('fails on identity mismatch', () => {
    const packaged = packagedClaims({ version: '9.9.9' });
    const registry = claimsFromRegistryVersion(NAME, VERSION, registryEntry());
    const result = compareClaims(packaged, registry);
    expect(result.equal).toBe(false);
    expect(result.differences.map((difference) => difference.key)).toContain('version');
  });
});

it('treats enabled experiments as mandatory per-version registry claims', () => {
  const enabled = { experimental: { runtimeShardReflection: true } };
  const remote = (flags = {}) => claimsFromRegistryVersion(NAME, VERSION, registryEntry(flags));
  expect(compareClaims(packagedClaims(enabled), remote()).equal).toBe(false);
  expect(compareClaims(packagedClaims(), remote(enabled)).equal).toBe(false);
  expect(compareClaims(packagedClaims(enabled), remote(enabled)).equal).toBe(true);
  expect(compareClaims(packagedClaims({ experimental: { runtimeShardReflection: false } }), remote()).equal).toBe(true);
});

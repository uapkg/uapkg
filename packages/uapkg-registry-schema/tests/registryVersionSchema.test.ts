import { describe, expect, it } from 'vite-plus/test';
import {
  createPackageRegistryManifestSchema,
  getRegistryPackagePath,
  getRegistryPackagePathSegments,
  PackageRegistryManifestSchema,
  RegistryMetaSchema,
  RegistryVersionSchema,
} from '../src/index.ts';
import { registryMetaFixture } from './fixtures/registryMetaFixture.ts';

const versionRecord = {
  meta: { publishedAt: 1_700_000_000 },
  gitTree: 'a'.repeat(40),
  releaseFiles: {
    package: {
      url: 'https://example.com/releases/package.tgz',
      integrity: { hash: `sha256:${'b'.repeat(64)}`, size: 42 },
    },
  },
};

describe('RegistryVersionSchema', () => {
  it('rejects dependency declarations that need a workspace on the consumer machine', () => {
    for (const field of ['dependencies', 'peerDependencies']) {
      for (const source of ['workspace:*', 'catalog:', 'catalog:legacy', { version: '*', workspace: '*' }]) {
        expect(RegistryVersionSchema.safeParse({ ...versionRecord, [field]: { mesh: source } }).success).toBe(false);
      }
    }
  });

  it.each([undefined, {}, { publishedAt: -1 }, { publishedAt: 1.5 }, { publishedAt: '2026-11-18' }])(
    'requires integer Unix publication seconds on every record (%j)',
    (meta) => {
      expect(RegistryVersionSchema.safeParse({ ...versionRecord, meta }).success).toBe(false);
    },
  );
  it('defaults private to false for records predating the field', () => {
    const parsed = RegistryVersionSchema.parse(versionRecord);
    expect(parsed.private).toBe(false);
  });

  it('preserves an explicit private claim', () => {
    const parsed = RegistryVersionSchema.parse({ ...versionRecord, private: true });
    expect(parsed.private).toBe(true);
  });

  it('tolerates unknown optional members instead of rejecting them', () => {
    const parsed = RegistryVersionSchema.safeParse({
      ...versionRecord,
      futureOptional: { anything: 1 },
    });
    expect(parsed.success).toBe(true);
  });

  it('still rejects a missing release-files core', () => {
    const { releaseFiles: _releaseFiles, ...withoutRelease } = versionRecord;
    expect(RegistryVersionSchema.safeParse(withoutRelease).success).toBe(false);
  });
});

describe('PackageRegistryManifestSchema', () => {
  const record = {
    name: 'common',
    packageSource: { type: 'git', url: 'https://github.com/acme/common' },
    versions: { '1.0.0': versionRecord, '2.0.0': versionRecord },
  };

  it('defaults missing package kind to plugin and ignores version-level kind hints', () => {
    const parsed = PackageRegistryManifestSchema.parse({
      ...record,
      versions: { '1.0.0': { ...versionRecord, kind: 'shard' } },
    });
    expect(parsed.kind).toBe('plugin');
    expect(Object.values(parsed.versions)[0]).not.toHaveProperty('kind');
  });

  it.each(['plugin', 'shard'])('reads a package-wide %s kind in both registry types', (kind) => {
    for (const type of ['public', 'private'] as const) {
      const parsed = createPackageRegistryManifestSchema(type).parse({ ...record, kind });
      expect(parsed.kind).toBe(kind);
      expect(Object.keys(parsed.versions)).toHaveLength(2);
    }
  });

  it.each(['project', '', null, 42])('rejects invalid package kind %j', (kind) => {
    expect(PackageRegistryManifestSchema.safeParse({ ...record, kind }).success).toBe(false);
  });

  it.each(['dependencies', 'peerDependencies'])('checks %s on every shard version', (bucket) => {
    const versions = { ...record.versions, '2.0.0': { ...versionRecord, [bucket]: { mesh: '^1' } } };
    const result = PackageRegistryManifestSchema.safeParse({ ...record, kind: 'shard', versions });
    expect(result.success).toBe(bucket !== 'peerDependencies');
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['versions', '2.0.0', bucket]);
    expect(PackageRegistryManifestSchema.safeParse({ ...record, versions }).success).toBe(true);
  });

  it('accepts scoped package names', () => {
    const parsed = PackageRegistryManifestSchema.safeParse({
      name: '@acme/tool',
      packageSource: { type: 'git', url: 'https://github.com/acme/tool' },
      versions: { '1.0.0': versionRecord },
    });
    expect(parsed.success).toBe(true);
  });

  it('allows private registry records to omit gitTree', () => {
    const withoutGitTree = {
      name: 'tool',
      packageSource: { type: 'git', url: 'https://github.com/acme/tool' },
      versions: {
        '1.0.0': { meta: versionRecord.meta, releaseFiles: versionRecord.releaseFiles },
      },
    };
    expect(createPackageRegistryManifestSchema('private').safeParse(withoutGitTree).success).toBe(true);
  });

  it('requires gitTree for every public registry version', () => {
    const withoutGitTree = {
      name: 'tool',
      packageSource: { type: 'git', url: 'https://github.com/acme/tool' },
      versions: {
        '1.0.0': { meta: versionRecord.meta, releaseFiles: versionRecord.releaseFiles },
      },
    };
    const parsed = createPackageRegistryManifestSchema('public').safeParse(withoutGitTree);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['versions', '1.0.0', 'gitTree']);
  });
});

describe.each(['reduced', 'rich'] as const)('RegistryMetaSchema (%s v1)', (format) => {
  const meta = registryMetaFixture({ format });

  it.each(['public', 'private'] as const)('preserves the %s registry core and exact name spelling', (registryType) => {
    const input = registryMetaFixture({ format, registryType, name: 'Official Registry' });
    const parsed = RegistryMetaSchema.parse(input);

    expect(parsed).toEqual(input);
    expect(parsed.registry).toMatchObject({ id: input.registry.id, name: 'Official Registry', registryType });
  });

  it('accepts and preserves unknown optional members', () => {
    const parsed = RegistryMetaSchema.parse({
      ...meta,
      future: true,
      registry: { ...meta.registry, futureRegistryField: 'value' },
    });
    expect(parsed.future).toBe(true);
    expect(parsed.registry.futureRegistryField).toBe('value');
  });

  it('rejects unknown metadata schema versions', () => {
    expect(RegistryMetaSchema.safeParse({ ...meta, schemaVersion: 2 }).success).toBe(false);
  });

  it.each([
    ['id', undefined],
    ['id', 'not-a-uuid'],
    ['name', undefined],
    ['name', ''],
    ['registryType', undefined],
    ['registryType', 'unlisted'],
  ])('rejects an invalid or missing %s (%s)', (field, value) => {
    expect(RegistryMetaSchema.safeParse({ ...meta, registry: { ...meta.registry, [field]: value } }).success).toBe(
      false,
    );
  });
});

describe('registry package paths', () => {
  it('maps unscoped names to letter buckets', () => {
    expect(getRegistryPackagePath('core-utils')).toBe('packages/c/core-utils.json');
    expect(getRegistryPackagePathSegments('core-utils')).toEqual(['packages', 'c', 'core-utils.json']);
  });

  it('maps scoped names to scope directories', () => {
    expect(getRegistryPackagePath('@acme/tool')).toBe('packages/@acme/tool.json');
    expect(getRegistryPackagePathSegments('@acme/tool')).toEqual(['packages', '@acme', 'tool.json']);
  });
});

import { describe, expect, it } from 'vite-plus/test';
import {
  DependencySchema,
  LockfileSchema,
  ManifestSchema,
  PluginOverridesSchema,
  ProjectOverrideSchema,
  PublishedManifestSchema,
  serializeProjectOverride,
  splitPatchSelector,
  normalizeDependencyDeclaration,
  toDependencyDeclaration,
} from '../src/index.ts';

describe('package names in manifests', () => {
  const metadata = { name: 'my-package', version: '1.0.0' };
  it.each(['plugin', 'shard'])('requires single interior hyphens on %s names and shard keys', (kind) => {
    for (const name of ['-pkg', 'pkg-', 'my--pkg', '@my--org/tool', '@my-org/tool-', '@team/my--tool']) {
      for (const schema of [ManifestSchema, PublishedManifestSchema]) {
        expect(
          schema.safeParse({ ...metadata, kind, ...(kind === 'shard' && { shardType: 'embedded' }), name }).success,
        ).toBe(false);
        expect(
          schema.safeParse({
            ...metadata,
            kind,
            ...(kind === 'shard' && { shardType: 'embedded' }),
            dependencies: { [name]: '*' },
          }).success,
        ).toBe(false);
      }
    }
    expect(
      ManifestSchema.safeParse({
        ...metadata,
        kind,
        ...(kind === 'shard' && { shardType: 'embedded', build: { privateShards: ['@my-org/my-tool'] } }),
        dependencies: { '@my-org/my-tool': '^1' },
      }).success,
    ).toBe(true);
  });
  it.each(['project', 'plugin'])('checks all plugin dependency keys on a %s', (kind) => {
    for (const field of ['dependencies', 'peerDependencies']) {
      expect(ManifestSchema.safeParse({ ...metadata, kind, [field]: { 'my--pkg': '*' } }).success).toBe(false);
    }
  });
});

describe('dependency overrides', () => {
  const metadata = { name: 'mesh', version: '1.0.0' };

  it('accepts overrides in the root project', () => {
    const manifest = { ...metadata, kind: 'project', overrides: { shared: '1.0.0' } };
    expect(ManifestSchema.parse(manifest).overrides).toEqual({ shared: { version: '1.0.0' } });
  });

  it('rejects any defined overrides field in a plugin', () => {
    for (const overrides of [null, false, 0, '', [], {}, { shared: '1.0.0' }]) {
      const manifest = { ...metadata, kind: 'plugin', overrides };
      for (const schema of [PluginOverridesSchema, ManifestSchema]) {
        const result = schema.safeParse(manifest);
        expect(result.success).toBe(false);
        expect(result.error?.issues).toMatchObject([
          { path: ['overrides'], message: 'Overrides are not allowed in plugin manifests' },
        ]);
      }
    }
  });

  it('keeps checkout paths and patches in the game only', () => {
    const link = '../Mesh';
    const selector = '@studio/mesh@' + 'd'.repeat(64);
    expect(splitPatchSelector(selector)).toEqual({ name: '@studio/mesh', revision: 'd'.repeat(64) });
    for (const override of [
      'link:../Mesh',
      { version: '*', link },
      { version: '^2.0.0', registry: 'private', link },
      { git: 'https://example.test/mesh.git', link },
    ]) {
      const project = {
        ...metadata,
        kind: 'project',
        overrides: { mesh: override },
        patchedDependencies: { [selector]: 'patches/mesh.patch' },
      };
      expect(ManifestSchema.safeParse(project).success).toBe(true);
      expect(serializeProjectOverride(ProjectOverrideSchema.parse(override))).toEqual(override);
      for (const kind of ['project', 'plugin'])
        expect(ManifestSchema.safeParse({ ...metadata, kind, dependencies: { mesh: override } }).success).toBe(false);
    }
    for (const value of [{}, null, { 'mesh@1.0.0': 'fix.patch' }]) {
      expect(ManifestSchema.safeParse({ ...metadata, kind: 'plugin', patchedDependencies: value }).success).toBe(false);
    }
    expect(serializeProjectOverride(ProjectOverrideSchema.parse({ link }))).toBe('link:../Mesh');
    expect(ProjectOverrideSchema.safeParse({ link: 'D:/Plugins/Mesh' }).success).toBe(false);
    for (const invalid of ['local:../Mesh', { local: link }, { link, local: link }, 'link:', 'link:C:/Mesh']) {
      expect(ProjectOverrideSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('reports how to correct local dependency fields, patch selectors and game-relative paths', () => {
    for (const dependency of [
      { version: '*', local: '../Mesh' },
      { git: 'https://example.test/mesh.git', local: '../Mesh' },
    ]) {
      const result = ManifestSchema.safeParse({ ...metadata, kind: 'plugin', dependencies: { mesh: dependency } });
      expect(result.error?.issues[0]?.message).toContain('local:../Mesh');
    }
    const project = { ...metadata, kind: 'project' };
    const selector = ManifestSchema.safeParse({ ...project, patchedDependencies: { 'mesh@^1': 'patches/mesh.patch' } });
    expect(selector.error?.issues).toMatchObject([
      { path: ['patchedDependencies', 'mesh@^1'], message: expect.stringContaining('mesh@1.4.2') },
    ]);
    expect(selector.error?.issues[0]?.message).toContain('full Git commit from uapkg.lock');
    const path = ManifestSchema.safeParse({ ...project, patchedDependencies: { 'mesh@1.4.2': '../mesh.patch' } });
    expect(path.error?.issues).toMatchObject([
      {
        path: ['patchedDependencies', 'mesh@1.4.2'],
        message: 'Put the patch inside the project and use its path from uapkg.json, such as "patches/mesh.patch".',
      },
    ]);
    const checkout = ManifestSchema.safeParse({ ...project, overrides: { mesh: { link: 'D:/Work/Mesh' } } });
    expect(checkout.error?.issues[0]?.message).toContain(
      'path from uapkg.json to the package folder, such as "../Mesh"',
    );
  });
});

describe('local sources and shards', () => {
  const base = { name: 'inventory', version: '1.0.0' };
  it('round-trips aliases on shard edges without broadening other dependency fields', () => {
    const project = { ...base, kind: 'project' };
    for (const source of [
      { version: '^2' },
      { version: '^1.4.0', registry: 'team' },
      { git: 'https://example.com/common.git', branch: 'next', subdirectory: 'Utils' },
      { local: '../Shared' },
      { version: 'workspace:^' },
      { version: 'catalog:' },
    ]) {
      const entry = { ...source, alias: 'My_common2' };
      const edges = { common: entry };
      const parsed = ManifestSchema.parse({ ...project, dependencies: edges });
      expect(toDependencyDeclaration(parsed.dependencies!.common!)).toEqual(entry);
      for (const field of ['peerDependencies', 'overrides', 'catalog']) {
        expect(ManifestSchema.safeParse({ ...project, [field]: edges }).success).toBe(false);
      }
    }
  });
  it('requires a single safe C++ namespace and enforces the original source boundaries', () => {
    const manifest = (entry: unknown) => ({
      ...base,
      kind: 'shard',
      shardType: 'embedded',
      build: { privateShards: ['common'] },
      dependencies: { common: entry },
    });
    for (const alias of [
      '',
      '1st',
      '_ab',
      'a__b',
      'A::B',
      'a/b',
      'class',
      'pkg',
      'org',
      'and',
      'co_return',
      'a-b',
      'foo\n',
      'UAPKG_RUNTIME',
      'UAPKG_future',
      true,
    ]) {
      const value = manifest({ version: '^1', alias });
      expect(ManifestSchema.safeParse(value).success).toBe(false);
      expect(PublishedManifestSchema.safeParse(value).success).toBe(false);
    }
    for (const bad of [
      { version: 'catalog:', registry: 'team' },
      { version: '^2', local: '../Other' },
      { version: '^1', path: 'Shards' },
      { git: 'file:///tmp/repo' },
      { git: 'https://example.com/repo', branch: 'main', commit: 'a'.repeat(40) },
      { local: '../Other', link: '../Else' },
    ])
      expect(ManifestSchema.safeParse(manifest({ ...bad, alias: 'ok' })).success).toBe(false);
    for (const source of [{ version: 'catalog:' }, { version: 'workspace:*' }, { local: '../Common' }]) {
      expect(PublishedManifestSchema.safeParse(manifest({ ...source, alias: 'ok' })).success).toBe(false);
    }
  });
  it('round-trips developer-owned sources inside and outside the project', () => {
    for (const path of ['./Plugins/Inventory', '../My Plugins/Inventory']) {
      for (const input of [`local:${path}`, { local: path }]) {
        const dep = DependencySchema.parse(input);
        expect(dep).toEqual({ version: '*', local: path });
        expect(toDependencyDeclaration(dep)).toBe(`local:${path}`);
      }
    }
    for (const input of [
      'local:',
      'local: ',
      'local:/temp',
      'local:C:/a',
      'local:..\\a',
      'local:a\n',
      'link:../Mesh',
      { local: '../Mesh', git: 'https://example.com' },
      { local: '../Mesh', registry: 'other' },
    ]) {
      expect(DependencySchema.safeParse(input).success).toBe(false);
    }
  });
  it('allows project destinations only for plugin dependencies', () => {
    const mesh = { local: '../Mesh', path: 'Plugins/Custom/Mesh' };
    expect(toDependencyDeclaration(DependencySchema.parse(mesh))).toEqual(mesh);
    expect(ManifestSchema.safeParse({ ...base, kind: 'project', dependencies: { mesh } }).success).toBe(true);
    expect(ManifestSchema.safeParse({ ...base, kind: 'plugin', dependencies: { mesh } }).success).toBe(false);
    const shard = { ...base, kind: 'shard', shardType: 'embedded', build: { privateShards: ['mesh'] } };
    expect(ManifestSchema.safeParse({ ...shard, dependencies: { mesh } }).success).toBe(false);
  });
  it.each(['project', 'plugin', 'shard'])('rejects separate shard and development declarations on a %s', (kind) => {
    const manifest = { ...base, kind, ...(kind === 'shard' && { shardType: 'runtime' }) };
    expect(ManifestSchema.safeParse(manifest).success).toBe(true);
    for (const key of ['shards', 'devDependencies', 'devModules']) {
      expect(
        ManifestSchema.safeParse({ ...manifest, [key]: key === 'devModules' ? [] : { common: '^1' } }).success,
      ).toBe(false);
    }
  });
  it.each(['plugin', 'shard', 'project'])(
    'supports independent registry, Git and authored local shard sources in a %s',
    (kind) => {
      const manifest = {
        ...base,
        kind,
        ...(kind === 'shard' && { shardType: 'embedded', build: { privateShards: ['mesh', 'common', 'other'] } }),
        dependencies: { mesh: '^2', common: { git: 'https://example.com/common.git' }, other: 'local:../Other' },
      };
      expect(ManifestSchema.parse(manifest).dependencies).toEqual({
        mesh: { version: '^2' },
        common: { git: 'https://example.com/common.git', version: '*' },
        other: { local: '../Other', version: '*' },
      });
      expect(PublishedManifestSchema.safeParse(manifest).success).toBe(false);
      expect(ManifestSchema.safeParse({ ...manifest, dependencies: { '../unsafe': '1' } }).success).toBe(false);
    },
  );
  it('rejects peer requirements, overrides, lifecycle and integration in shards', () => {
    for (const field of ['peerDependencies', 'overrides', 'integration', 'lifecycle', 'permissions']) {
      expect(ManifestSchema.safeParse({ ...base, kind: 'shard', shardType: 'embedded', [field]: {} }).success).toBe(
        false,
      );
    }
    expect(
      PublishedManifestSchema.parse({
        ...base,
        kind: 'shard',
        shardType: 'embedded',
        build: { privateShards: ['helper'] },
        dependencies: { helper: '^1' },
      }).dependencies,
    ).toEqual({
      helper: { version: '^1' },
    });
  });
});

describe('dependency registry normalization', () => {
  it('normalizes string shorthand to an inherited (absent) registry', () => {
    const parsed = DependencySchema.parse('^1.2.0');
    expect(parsed).toEqual({ version: '^1.2.0' });
    expect('registry' in parsed).toBe(false);
  });

  it('normalizes explicit "default" to absence', () => {
    const parsed = DependencySchema.parse({ version: '^1.2.0', registry: 'default' });
    expect(parsed).toEqual({ version: '^1.2.0' });
  });

  it('preserves an explicit non-default registry alias', () => {
    const parsed = DependencySchema.parse({ version: '^1.2.0', registry: 'internal' });
    expect(parsed).toEqual({ version: '^1.2.0', registry: 'internal' });
  });

  it('round-trips to the short form for inherited registries', () => {
    expect(toDependencyDeclaration(normalizeDependencyDeclaration('^1.2.0' as never))).toBe('^1.2.0');
    expect(toDependencyDeclaration({ version: '^1.2.0', registry: 'default' } as never)).toBe('^1.2.0');
  });

  it('keeps long form when a named registry or path is present', () => {
    expect(toDependencyDeclaration({ version: '^1.2.0', registry: 'internal' } as never)).toEqual({
      version: '^1.2.0',
      registry: 'internal',
      path: undefined,
    });
  });
});

describe('LockfileSchema version dispatch', () => {
  const entry = {
    version: '1.0.0',
    registry: 'default',
    integrity: `sha256:${'a'.repeat(64)}`,
    gitTree: 'b'.repeat(40),
  };

  it('preserves registry and Git entries and lifecycle pins in the one supported format', () => {
    const lock = {
      lockfileVersion: 1,
      packages: {
        foo: entry,
        widget: {
          ...entry,
          git: {
            url: 'https://example.test/widget.git',
            branch: 'main',
            subdirectory: 'Plugins/Widget',
            commit: 'c'.repeat(40),
            plain: true,
            descriptor: 'Widget',
            path: 'Plugins/Widget',
          },
          dependencies: { foo: '1.0.0' },
        },
        pinned: {
          ...entry,
          git: { url: 'https://example.test/pinned.git', requestedCommit: 'd'.repeat(40), commit: 'd'.repeat(40) },
        },
      },
      lifecycleRuntimes: { node: { '22': '22.9.0' } },
    };
    expect(LockfileSchema.parse(JSON.parse(JSON.stringify(lock)))).toEqual(lock);
    expect(LockfileSchema.safeParse({ ...lock, lockfileVersion: 2 }).success).toBe(false);
  });

  it.each([0, 2, 3, 99])('fails closed for unsupported version %s', (version) => {
    expect(LockfileSchema.safeParse({ lockfileVersion: version, packages: {} }).success).toBe(false);
  });

  it('identifies the lockfile format and registry ID required for the actual patch', () => {
    const patch = { path: 'patches/mesh.patch', digest: entry.integrity, binaryDigests: {} };
    const issues = (lockfileVersion: number, item: unknown) =>
      LockfileSchema.safeParse({ lockfileVersion, packages: { mesh: item } }).error?.issues.map(
        (issue) => issue.message,
      );
    expect(issues(1, { ...entry, patch })).toEqual([
      'This file contains dependency patches. Set lockfileVersion to 3.',
      'This registry patch is missing registryId. Use the registry ID recorded in the .patch file.',
    ]);
    expect(issues(3, entry)).toEqual(['This file has no dependency patches. Set lockfileVersion to 1.']);
    expect(
      issues(3, {
        ...entry,
        git: { url: 'https://example.test/mesh.git', commit: 'c'.repeat(40) },
        patch: { ...patch, registryId: 'd'.repeat(64) },
      }),
    ).toEqual(['Remove registryId from this Git patch. uapkg uses the Git source recorded for this package.']);
  });

  it('keeps strict Git field and reference validation in version 1', () => {
    const git = { url: 'https://example.test/widget.git', commit: 'c'.repeat(40) };
    const accepts = (source: unknown) =>
      LockfileSchema.safeParse({ lockfileVersion: 1, packages: { widget: { ...entry, git: source } } }).success;
    expect(accepts({ ...git, unsupported: true })).toBe(false);
    expect(accepts({ ...git, commit: 'not-a-commit' })).toBe(false);
    expect(accepts({ ...git, branch: 'main', requestedCommit: 'd'.repeat(40) })).toBe(false);
    expect(accepts({ ...git, subdirectory: '../outside' })).toBe(false);
  });
});

describe('manifest unknown-member preservation', () => {
  it('preserves unknown top-level members through parsing', () => {
    const parsed = ManifestSchema.parse({
      name: 'my-plugin',
      version: '1.0.0',
      kind: 'plugin',
      futureField: { nested: true },
    });
    expect((parsed as Record<string, unknown>).futureField).toEqual({ nested: true });
  });
});

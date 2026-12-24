import { describe, expect, it } from 'vite-plus/test';
import {
  DependencySchema,
  ManifestSchema,
  PublishedManifestSchema,
  PublishedPluginManifestSchema,
  PublishedShardManifestSchema,
  expandWorkspaceManifest,
  normalizeDependencyDeclaration,
  toDependencyDeclaration,
} from '../src/index.ts';

const base = { name: 'game', version: '1.0.0', kind: 'project' };
const git = { git: 'https://example.com/repo.git', branch: 'main', subdirectory: 'Tools' };
const registry = { version: '^2.1.0', registry: 'team' };
const project = ManifestSchema.parse({
  ...base,
  workspaces: ['Plugins/Game/*', 'Shards/**', '!Shards/Excluded/**'],
  catalog: { '@my/tools': 'workspace:^', mesh: registry, utility: git, unused: 'workspace:*' },
  catalogs: { legacy: { counter: '^1' } },
});
const inventory = ManifestSchema.parse({
  ...base,
  kind: 'plugin',
  name: 'inventory',
  dependencies: { '@my/tools': 'catalog:', mesh: 'catalog:default', common: 'workspace:*', counter: 'catalog:legacy' },
  peerDependencies: { utility: 'catalog:' },
});
const context = {
  original: project,
  members: [
    { path: 'Plugins/Game/Inventory', original: inventory },
    {
      path: 'Plugins/Game/Tools',
      original: ManifestSchema.parse({ ...base, name: '@my/tools', kind: 'plugin', version: '2.4.8' }),
    },
    {
      path: 'Shards/Common',
      original: ManifestSchema.parse({ ...base, name: 'common', kind: 'shard', shardType: 'embedded' }),
    },
  ],
};

describe('Workspace declarations', () => {
  it('keeps the consumer alias through selectors and conversion to portable sources', () => {
    const shards = {
      common: { version: 'workspace:^', alias: 'Common' },
      counter: { version: 'catalog:legacy', alias: 'OldCounter' },
      utility: { version: 'catalog:', alias: 'Tools' },
    };
    const author = ManifestSchema.parse({ ...base, name: 'inventory', kind: 'plugin', dependencies: shards });
    const resolved = expandWorkspaceManifest(author, context, 'resolve').dependencies!;
    for (const [name, edge] of Object.entries(shards)) expect(toDependencyDeclaration(resolved[name]!)).toEqual(edge);
    const packed = expandWorkspaceManifest(author, context, 'pack').dependencies!;
    expect(toDependencyDeclaration(packed.common!)).toEqual({ version: '^1.0.0', alias: 'Common' });
    expect(toDependencyDeclaration(packed.counter!)).toEqual({ version: '^1', alias: 'OldCounter' });
    expect(toDependencyDeclaration(packed.utility!)).toEqual({ ...git, alias: 'Tools' });
  });
  it('round-trips authored selectors and limits them to source manifests', () => {
    for (const reference of [
      'workspace:*',
      'workspace:^',
      'workspace:~',
      'workspace:2.4.8',
      'workspace:>=1 <3',
      'catalog:',
      'catalog:legacy',
    ]) {
      const dep = DependencySchema.parse(reference);
      expect(toDependencyDeclaration(normalizeDependencyDeclaration(dep))).toBe(reference);
      for (const [schema, kind] of [
        [PublishedManifestSchema, 'plugin'],
        [PublishedPluginManifestSchema, 'plugin'],
        [PublishedShardManifestSchema, 'shard'],
      ] as const) {
        expect(schema.safeParse({ ...base, kind, dependencies: { common: reference } }).success).toBe(false);
      }
    }
  });

  it('limits workspace settings to root projects and rejects unsafe declarations', () => {
    for (const kind of ['plugin', 'shard']) {
      for (const settings of [{ workspaces: [] }, { catalog: {} }, { catalogs: {} }]) {
        expect(ManifestSchema.safeParse({ ...base, kind, ...settings }).success).toBe(false);
      }
    }
    for (const pattern of ['', '../Shared/*', '!../Other', 'C:/Plugins/*', '/outside', 'Plugins/../Shared']) {
      expect(ManifestSchema.safeParse({ ...base, workspaces: [pattern] }).success).toBe(false);
    }
    for (const entry of [
      'catalog:',
      'catalog:legacy',
      'local:./Library',
      { local: './Mesh' },
      'link:./Foo',
      { ...registry, path: 'Plugins/Lib' },
    ]) {
      expect(ManifestSchema.safeParse({ ...base, catalog: { mesh: entry } }).success).toBe(false);
    }
    for (const spec of [
      'workspace:wrong',
      'workspace:^not-semver',
      'workspace:../pkg',
      'catalog:bad:name',
      { workspace: '*', version: '*' },
      { catalog: 'a', version: '*' },
    ]) {
      expect(DependencySchema.safeParse(spec).success).toBe(false);
    }
  });

  it('resolves explicit declarations relative to each member and preserves their source selectors', () => {
    const before = structuredClone(inventory);
    const result = expandWorkspaceManifest(inventory, context, 'resolve');
    expect(result.dependencies).toMatchObject({
      '@my/tools': { catalog: '', workspace: '^', local: '../Tools', version: '2.4.8' },
      mesh: { ...registry, catalog: 'default' },
    });
    expect(result.peerDependencies).toEqual({ utility: { ...git, version: '*', catalog: '' } });
    expect(result.dependencies).toMatchObject({
      common: { workspace: '*', local: '../../../Shards/Common', version: '1.0.0' },
      counter: { version: '^1', catalog: 'legacy' },
    });
    expect(toDependencyDeclaration(result.dependencies!['@my/tools']!)).toBe('catalog:');
    expect(inventory).toEqual(before);
  });

  it('expands workspace syntax to portable versions without changing declared ranges', () => {
    for (const [selector, expected] of [
      ['*', '2.4.8'],
      ['^', '^2.4.8'],
      ['~', '~2.4.8'],
      ['>=2 <4', '>=2 <4'],
      ['2.4.8', '2.4.8'],
    ]) {
      const owner = ManifestSchema.parse({ ...base, dependencies: { '@my/tools': 'workspace:' + selector } });
      expect(expandWorkspaceManifest(owner, context, 'pack').dependencies).toEqual({
        '@my/tools': { version: expected },
      });
    }
  });

  it('fails closed on unavailable, incompatible, incorrect-kind, and recursive references', () => {
    for (const [name, reference] of [
      ['missing', 'workspace:*'],
      ['@my/tools', 'workspace:^1'],
      ['@my/tools', 'workspace:2.4.7'],
      ['other', 'catalog:'],
      ['mesh', 'catalog:missing'],
      ['inventory', 'workspace:*'],
    ] as const) {
      const owner = ManifestSchema.parse({
        ...base,
        kind: 'plugin',
        name: 'inventory',
        dependencies: { [name]: reference },
      });
      for (const mode of ['resolve', 'pack'] as const) {
        expect(() => expandWorkspaceManifest(owner, context, mode)).toThrow(name);
      }
    }
  });
});

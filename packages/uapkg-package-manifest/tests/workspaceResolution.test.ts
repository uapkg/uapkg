import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect } from 'vite-plus/test';
import { ok } from '@uapkg/diagnostics';
import { PackageNameSchema } from '@uapkg/common-schema';
import { ManifestSchema, LockfileSchema, type Lockfile } from '@uapkg/package-manifest-schema';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import {
  LockfileSync,
  LockfileSyncValidator,
  LockfileWriter,
  OutdatedChecker,
  Resolver,
  WhyGraph,
  type ResolverOptions,
} from '../src/index.ts';
import { prepareWorkspace } from '../src/workspaces/Workspace.ts';

let root: string;
let releases: Record<string, string[]>;
const declaration = {
  kind: 'project',
  name: 'game',
  version: '1.0.0',
  workspaces: ['Plugins/Game/*', 'Shards/*'],
  catalog: { counter: '^2', tool: '^1', unused: '^4', inventory: 'workspace:^' },
  catalogs: { legacy: { counter: '^1' } },
  dependencies: { inventory: 'catalog:', external: 'local:./External', counter: 'catalog:' },
};
const inventory = {
  dependencies: { counter: 'catalog:', strategy: 'workspace:*' },
  peerDependencies: { tool: 'catalog:' },
};
function pkg(name: string, fields: object) {
  return { name, version: '1.0.0', kind: 'plugin', ...fields };
}
async function member(name: string, directory: string, fields: object, kind = 'plugin') {
  const path = join(root, directory);
  await mkdir(path, { recursive: true });
  if (kind === 'plugin') await writeFile(join(path, name + '.uplugin'), '{}');
  else {
    await mkdir(join(path, 'include'), { recursive: true });
    await writeFile(join(path, 'include', 'shard.h'), '#pragma once\n');
  }
  await writeFile(
    join(path, 'uapkg.json'),
    JSON.stringify(pkg(name, { ...fields, kind, ...(kind === 'shard' && { shardType: 'embedded' }) })),
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-workspace-graph-'));
  releases = { counter: ['1.0.0', '2.0.0'], tool: ['1.0.0'], debugger: ['1.0.0'], engine: ['1.0.0'] };
  await member('inventory', 'Plugins/Game/Inventory', inventory);
  await member('optional', 'Plugins/Game/Optional', {
    dependencies: { inventory: 'workspace:*', debugger: '^1', counter: 'catalog:' },
  });
  await member('external', 'External', {});
  await member(
    'strategy',
    'Shards/Strategy',
    { build: { privateShards: ['counter'] }, dependencies: { counter: 'catalog:legacy' } },
    'shard',
  );
  await member(
    'dormant',
    'Shards/Dormant',
    { build: { privateShards: ['counter'] }, dependencies: { counter: 'catalog:' } },
    'shard',
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const core = {
  getOrCreateRegistry: () =>
    ok({
      getPackageManifest: async (name: string) => {
        if (!releases[name]) throw new Error('Unexpected registry lookup: ' + name);
        return ok(
          PackageRegistryManifestSchema.parse({
            kind: name === 'counter' || name === 'engine' ? 'shard' : 'plugin',
            name,
            packageSource: { type: 'git', url: 'https://example.test/repo' },
            versions: Object.fromEntries(
              releases[name].map((version) => [
                version,
                {
                  meta: { publishedAt: 1700000000 },
                  ...(name === 'debugger' ? { dependencies: { engine: '^1' } } : {}),
                  releaseFiles: {
                    package: {
                      url: 'https://example.test/package.tgz',
                      integrity: { hash: 'sha256:' + 'e'.repeat(64), size: 1 },
                    },
                  },
                },
              ]),
            ),
          }),
        );
      },
    }),
} as unknown as RegistryCore;

async function graph(options: ResolverOptions = {}, input: unknown = declaration) {
  const manifest = ManifestSchema.parse(input);
  const result = await new Resolver(core).resolve(manifest, { workspace: root, ...options });
  if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join('\n'));
  const lock = LockfileSchema.parse(JSON.parse(JSON.stringify(new LockfileSync().buildLockfile(result.value))));
  return { manifest, lock, graph: result.value };
}
async function frozenIssues(lock: Lockfile, input: unknown = declaration) {
  return new LockfileSyncValidator(core, undefined, undefined, undefined, undefined, root).collectIssues(
    ManifestSchema.parse(input),
    lock,
  );
}

it('resolves member roots and their dependencies without adding optional plugins or private shard roots to the project', async () => {
  const { lock, graph: resolved } = await graph();
  expect(lock.lockfileVersion).toBe(5);
  expect(resolved.roots.map((node) => node.name).sort()).toEqual(['external', 'inventory']);
  expect(Object.keys(lock.packages).sort()).toEqual(['debugger', 'external', 'inventory', 'optional', 'tool']);
  expect(Object.keys(lock.rootShards!)).toEqual(['counter']);
  const { members, catalogs } = lock.workspaces!;
  const id = lock.rootShards![PackageNameSchema.parse('counter')];
  expect(members.optional).toMatchObject({
    kind: 'plugin',
    path: 'Plugins/Game/Optional',
    dependencies: { inventory: '1.0.0', debugger: '1.0.0' },
  });
  expect(members.inventory?.shards?.strategy).toBe(members.strategy?.shardId);
  expect(members.inventory?.shards?.counter).toBe(id);
  expect(members.optional?.shards?.counter).toBe(id);
  expect(members.dormant?.shards?.counter).toBe(id);
  expect(catalogs.default?.counter).toEqual({ declaration: '^2', version: '2.0.0', shardId: id });
  expect(catalogs.default?.unused).toBeUndefined();
  expect(catalogs.legacy?.counter?.version).toBe('1.0.0');
  const incomplete = structuredClone(lock);
  delete incomplete.workspaces!.members.optional!.dependencies;
  expect(LockfileSchema.safeParse(incomplete).success).toBe(false);
  expect(LockfileSchema.safeParse({ ...lock, lockfileVersion: 4 }).success).toBe(false);
  expect(LockfileSchema.safeParse({ ...lock, workspaces: undefined }).success).toBe(false);
  const why = new WhyGraph();
  expect(why.explain(resolved, PackageNameSchema.parse('debugger'), 'inventory')).toMatchObject({
    totalPaths: '0',
    truncated: false,
    paths: [],
  });
  expect(why.explain(resolved, PackageNameSchema.parse('debugger'), 'optional').paths[0]?.path[0]).toMatchObject({
    source: 'workspace',
    kind: 'plugin',
    id: 'optional',
  });
  expect(
    why.explain(resolved, PackageNameSchema.parse('debugger'), 'optional').paths[0]?.path.map((e) => e.name),
  ).toEqual(['optional', 'debugger']);
  expect(
    why.explain(resolved, PackageNameSchema.parse('counter'), 'dormant').paths[0]?.path.map((e) => e.name),
  ).toEqual(['dormant', 'counter']);
  expect(await frozenIssues(lock)).toEqual([]);
});

it('writes identical bytes for a parsed workspace lock and a fresh graph after a catalog round trip', async () => {
  const { lock } = await graph();
  const { lock: changed } = await graph(
    { previousLockfile: lock },
    { ...declaration, catalog: { ...declaration.catalog, counter: '^1' } },
  );
  expect(changed.workspaces?.catalogs.default?.counter?.version).toBe('1.0.0');
  const restored = await graph({ previousLockfile: changed });
  const rebuilt = new LockfileSync().buildLockfile(restored.graph);
  const writer = new LockfileWriter();
  expect(JSON.parse(writer.serialize(rebuilt))).toEqual(lock);
  expect(writer.serialize(rebuilt)).toBe(writer.serialize(lock));
});

it('keeps a single catalog pin across targeted updates, including dormant members and nested shards', async () => {
  const { lock, manifest } = await graph();
  releases.counter!.push('1.1.0', '2.1.0');
  const context = await prepareWorkspace(root, manifest, lock);
  const status = await new OutdatedChecker(core).check(context.manifest, lock, context, 'dormant');
  expect(status).toMatchObject({ ok: true, value: [{ member: 'dormant', current: '2.0.0', latest: '2.1.0' }] });
  const { lock: next } = await graph({ previousLockfile: lock, member: 'optional', updateTargets: ['counter'] });
  expect(next.workspaces?.catalogs.default?.counter?.version).toBe('2.1.0');
  expect(next.workspaces?.catalogs.legacy?.counter?.version).toBe('1.0.0');
  const id = next.rootShards![PackageNameSchema.parse('counter')];
  for (const name of ['dormant', 'inventory', 'optional'])
    expect(next.workspaces!.members[name]?.shards?.counter).toBe(id);
  const { lock: updated } = await graph({ previousLockfile: next, member: 'strategy', updateTargets: ['counter'] });
  expect(updated.workspaces?.catalogs.legacy?.counter?.version).toBe('1.1.0');
  expect(await frozenIssues(updated)).toEqual([]);
});

it('updates workspace plugin dependencies without updating unrelated members', async () => {
  const { lock } = await graph();
  releases.tool!.push('1.1.0');
  releases.debugger!.push('1.1.0');
  releases.engine!.push('1.1.0');
  const engineVersion = (lock: Lockfile) => Object.values(lock.shards!).find((item) => item.name === 'engine')?.version;
  const { lock: projectOnly } = await graph({ previousLockfile: lock, updateTargets: [] });
  expect(engineVersion(projectOnly)).toBe('1.0.0');
  const { lock: memberOnly } = await graph({ previousLockfile: lock, member: 'optional', updateTargets: [] });
  expect(memberOnly.packages).toMatchObject({ tool: { version: '1.0.0' }, debugger: { version: '1.1.0' } });
  expect(engineVersion(memberOnly)).toBe('1.1.0');
  const { lock: allMembers } = await graph({ previousLockfile: memberOnly, allMembers: true, updateTargets: [] });
  expect(allMembers.packages).toMatchObject({ tool: { version: '1.1.0' }, debugger: { version: '1.1.0' } });
  expect(await frozenIssues(allMembers)).toEqual([]);
});

it('reports a directly consumed workspace shard only once and checks member peer requirements', async () => {
  await member('inventory', 'Plugins/Game/Inventory', { ...inventory, peerDependencies: { debugger: '^1' } });
  const {
    manifest,
    graph: resolved,
    lock,
  } = await graph(
    {},
    {
      ...declaration,
      dependencies: { ...declaration.dependencies, strategy: 'workspace:*' },
    },
  );
  const why = new WhyGraph().explain(resolved, PackageNameSchema.parse('strategy'));
  expect(why.foundAsRoot).toBe(true);
  expect(why.paths.map(({ path }) => path.map((e) => e.name)).filter((path) => path.length === 1)).toEqual([
    ['strategy'],
  ]);
  const context = await prepareWorkspace(root, manifest, lock);
  const result = await new OutdatedChecker(core).check(context.manifest, lock, context, 'inventory');
  expect(result).toMatchObject({
    ok: true,
    value: expect.arrayContaining([
      expect.objectContaining({ member: 'inventory', name: 'debugger', status: 'up-to-date' }),
    ]),
  });
});

it('refreshes a shared plugin catalog selector as one choice for the project and members', async () => {
  releases.tool!.push('2.0.0', '3.0.0');
  const input = {
    ...declaration,
    dependencies: { ...declaration.dependencies, tool: 'catalog:' },
    overrides: { 'tool@1.0.0': '3.0.0', 'tool@^1': '2.0.0' },
  };
  const { lock } = await graph({}, input);
  const tool = PackageNameSchema.parse('tool');
  expect(lock.packages[tool].version).toBe('3.0.0');
  releases.tool!.push('1.1.0');
  const { lock: next } = await graph({ previousLockfile: lock, member: 'inventory', updateTargets: ['tool'] }, input);
  expect(next.packages[tool].version).toBe('2.0.0');
  expect(Object.values(next.packages[tool].overrideInputs!)).toEqual(['1.1.0']);
  expect(await frozenIssues(next, input)).toEqual([]);
});

it('keeps qualified override inputs separate for different member requirements', async () => {
  releases.tool!.push('2.0.0', '3.0.0');
  await member('inventory', 'Plugins/Game/Inventory', {
    dependencies: { tool: '^1' },
    peerDependencies: { tool: '^2' },
  });
  const input = { ...declaration, overrides: { 'tool@^1': '3.0.0', 'tool@^2': '3.0.0' } };
  const { lock } = await graph({}, input);
  expect(Object.values(lock.packages[PackageNameSchema.parse('tool')].overrideInputs!).sort()).toEqual([
    '1.0.0',
    '2.0.0',
  ]);
  expect(await frozenIssues(lock, input)).toEqual([]);
});

it('validates consumed catalog ranges, membership and peer metadata while permitting source edits', async () => {
  const { lock } = await graph();
  await writeFile(join(root, 'Shards/Strategy/include/shard.h'), '#pragma once\n// edited\n');
  expect(await frozenIssues(lock, { ...declaration, catalog: { ...declaration.catalog, unused: '^5' } })).toEqual([]);
  const changed = { ...declaration, catalog: { ...declaration.catalog, counter: '^2.0.0' } };
  expect(await frozenIssues(lock, changed)).toContainEqual(
    expect.objectContaining({ code: 'LOCKFILE_WORKSPACE_MISMATCH' }),
  );
  await member('inventory', 'Plugins/Game/Inventory', { ...inventory, peerDependencies: { tool: '~1' } });
  expect(await frozenIssues(lock)).toContainEqual(expect.objectContaining({ code: 'LOCKFILE_WORKSPACE_MISMATCH' }));
  await member('inventory', 'Plugins/Game/Inventory', inventory);
  await member('extra', 'Plugins/Game/Extra', {});
  expect((await frozenIssues(lock)).length).toBeGreaterThan(0);
});

it('rejects undeclared registry substitution, invalid workspace ranges and local member cycles', async () => {
  await expect(graph({}, { ...declaration, dependencies: { inventory: '^1' } })).rejects.toThrow(/different source/);
  await expect(graph({}, { ...declaration, dependencies: { inventory: 'workspace:^4' } })).rejects.toThrow(/inventory/);
  await member('inventory', 'Plugins/Game/Inventory', { dependencies: { optional: 'workspace:*' } });
  await expect(graph()).rejects.toThrow(/cycle|circular/i);
});

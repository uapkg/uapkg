import { ok } from '@uapkg/diagnostics';
import { PackageNameSchema } from '@uapkg/common-schema';
import { ManifestSchema } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { LockfileSync } from '../src/resolver/LockfileSync.ts';
import { Resolver } from '../src/resolver/Resolver.ts';

const acquire = vi.hoisted(() => vi.fn());
vi.mock('../src/git/GitSource.ts', () => ({ acquireGitSource: acquire }));
const git = 'https://example.test/runtime.git';
const commit = 'a'.repeat(40);
const integrity = 'sha256:' + 'b'.repeat(64);
const project = (shards: Record<string, unknown>, overrides = {}) =>
  ManifestSchema.parse({ kind: 'project', name: 'game', version: '1.0.0', dependencies: shards, overrides });

function registry(edges: Record<string, Record<string, unknown>>, enabled: string[] = []) {
  const release = {
    meta: { publishedAt: 1 },
    releaseFiles: {
      package: { url: 'https://example.test/source.tgz', integrity: { hash: integrity, size: 1 } },
    },
  };
  const read = vi.fn(async (name: string) =>
    ok(
      PackageRegistryManifestSchema.parse({
        kind: name === 'plugin' ? 'plugin' : 'shard',
        name,
        packageSource: { type: 'git', url: git },
        versions: {
          '1.0.0': {
            ...release,
            dependencies: edges[name],
            ...(enabled.includes(name) && { experimental: { runtimeShardReflection: true } }),
          },
          ...(name === 'common' && { '2.0.0': release }),
        },
      }),
    ),
  );
  const core = { getOrCreateRegistry: () => ok({ getPackageManifest: read }) } as unknown as RegistryCore;
  return { resolver: new Resolver(core), read };
}

beforeEach(() => {
  acquire.mockReset().mockResolvedValue({
    commit,
    integrity,
    manifest: ManifestSchema.parse({ name: 'runtime', kind: 'shard', shardType: 'embedded', version: '1.0.0' }),
  });
});

it('verifies the same Git leaf once per solve across a deep graph and retains all locked edges', async () => {
  const depth = 100;
  const edges: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < depth; i++) {
    edges['level' + i] = {
      ...(i + 1 < depth && { ['level' + (i + 1)]: '*' }),
      runtime: { git, branch: 'main' },
    };
  }
  const { resolver, read } = registry(edges);
  const root = project({ level0: '*' });
  const result = await resolver.resolve(root);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(read).toHaveBeenCalledTimes(depth);
  expect(acquire).toHaveBeenCalledTimes(1);
  const previousLockfile = new LockfileSync().buildLockfile(result.value);
  const entries = Object.values(previousLockfile.shards!);
  expect(entries).toHaveLength(depth + 1);
  const parents = entries.filter((entry) => entry.name.startsWith('level'));
  const runtime = PackageNameSchema.parse('runtime');
  const targets = parents.map((entry) => entry.shards![runtime]);
  expect(new Set(targets).size).toBe(1);
  expect(targets[0]).toBeDefined();

  acquire.mockClear();
  const frozen = await resolver.resolve(root, { previousLockfile, frozen: true });
  if (!frozen.ok) throw new Error(JSON.stringify(frozen.diagnostics));
  expect(new LockfileSync().buildLockfile(frozen.value)).toEqual(previousLockfile);
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ branch: 'main', commit }), {
    kind: 'auto',
    expectedIntegrity: integrity,
  });
});

it('keeps distinct Git selectors that converge on the same source identity', async () => {
  const { resolver } = registry({
    first: { runtime: { git, commit } },
    second: { runtime: { git, branch: 'stable' } },
    third: { runtime: { git, branch: 'main' } },
  });
  const root = project({ first: '*', second: '*', third: '*' });
  const result = await resolver.resolve(root);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const entries = Object.values(result.value.shardGraph?.shards ?? {}).filter((entry) => entry.name === 'runtime');
  expect(acquire).toHaveBeenCalledTimes(3);
  expect(entries).toHaveLength(1);
  expect(entries[0]?.gitSelectors).toEqual(['branch:main', 'branch:stable', 'commit:' + commit]);
});

it('distinguishes an updated Git edge from an edge requiring the locked integrity for the same commit', async () => {
  const { resolver } = registry({ left: { runtime: { git, commit } }, right: { runtime: { git, commit } } });
  const root = project({ left: '*', right: '*' });
  const initial = await resolver.resolve(root);
  if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics));
  const previousLockfile = new LockfileSync().buildLockfile(initial.value);
  acquire.mockClear();
  const updated = await resolver.resolve(root, { previousLockfile, updateTargets: ['left'], recursive: true });
  expect(updated.ok).toBe(true);
  expect(acquire.mock.calls.map(([, options]) => options.expectedIntegrity)).toEqual([undefined, integrity]);
});

it('retains the exact active path after visiting a sibling and when reporting a cycle or mismatched kind', async () => {
  const root = project({ first: '*' });
  const first = { earlier: '*', second: '*' };
  const cycle = await registry({ first, second: { first: '*' } }).resolver.resolve(root);
  expect(cycle.diagnostics[0]?.message).toBe('Circular shard dependency: game -> first -> second -> first');
  const wrong = await registry({ first, second: { plugin: '*' } }).resolver.resolve(root);
  expect(wrong.diagnostics[0]).toMatchObject({
    code: 'PACKAGE_KIND_MISMATCH',
    data: { chain: ['game', 'first', 'second', 'plugin'] },
  });
});

it('retains each override input and its consumer when paths converge', async () => {
  const { resolver } = registry({ first: { common: '^1' }, second: { common: '^1' } });
  const root = project({ first: '*', second: '*' }, { 'common@^1': '2.0.0' });
  const result = await resolver.resolve(root);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const previousLockfile = new LockfileSync().buildLockfile(result.value);
  const common = Object.values(previousLockfile.shards!).find((entry) => entry.name === 'common');
  expect(Object.values(common!.overrideInputs!)).toEqual(['1.0.0', '1.0.0']);
  expect(result.diagnostics).toMatchObject([
    { code: 'OVERRIDE_RANGE_MISMATCH', data: { consumer: 'game -> first' } },
    { code: 'OVERRIDE_RANGE_MISMATCH', data: { consumer: 'game -> second' } },
  ]);
  const frozen = await resolver.resolve(root, { previousLockfile, frozen: true });
  if (!frozen.ok) throw new Error(JSON.stringify(frozen.diagnostics));
  expect(new LockfileSync().buildLockfile(frozen.value)).toEqual(previousLockfile);
});

it('checks every incoming edge before reusing a resolved runtime and scopes consent to one version', async () => {
  const edges = { first: { common: '1.0.0' }, second: { common: '1.0.0' } };
  const root = { ...project({ first: '*', second: '*' }), experimental: { runtimeShardReflection: true } };
  const denied = await registry(edges, ['first', 'common']).resolver.resolve(root);
  expect(denied.ok).toBe(false);
  expect(denied.diagnostics[0]).toMatchObject({
    code: 'EXPERIMENTAL_FEATURE_REQUIRED',
    data: { path: ['game', 'second', 'common'] },
  });
  const { resolver } = registry(edges, ['first', 'second', 'common']);
  const allowed = await resolver.resolve(root);
  if (!allowed.ok) throw new Error(JSON.stringify(allowed.diagnostics));
  expect(allowed.diagnostics.filter((d) => d.code === 'EXPERIMENTAL_FEATURE_ENABLED')).toHaveLength(1);
  const lock = new LockfileSync().buildLockfile(allowed.value);
  expect(Object.values(lock.shards!)).toHaveLength(3);
  expect(lock.experimental).toEqual(root.experimental);
  for (const entry of Object.values(lock.shards!)) expect(entry.experimental).toEqual(root.experimental);
  expect((await resolver.resolve(project({ common: '2.0.0' }))).ok).toBe(true);
  expect((await resolver.resolve(project({ common: '1.0.0' }))).ok).toBe(false);
});

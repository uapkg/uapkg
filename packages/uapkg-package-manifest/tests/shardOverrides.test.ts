import { describe, expect, it } from 'vite-plus/test';
import { ok } from '@uapkg/diagnostics';
import type { RegistryCore } from '@uapkg/registry-core';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { PackageNameSchema } from '@uapkg/common-schema';
import { ManifestSchema, LockfileSchema, type Lockfile } from '@uapkg/package-manifest-schema';
import { Resolver } from '../src/resolver/Resolver.ts';
import { LockfileSync } from '../src/resolver/LockfileSync.ts';
import { OutdatedChecker } from '../src/core/OutdatedChecker.ts';

const name = PackageNameSchema.parse('@team/common');
function release(shards = {}) {
  return {
    dependencies: shards,
    meta: { publishedAt: 1700000000 },
    releaseFiles: {
      package: { url: 'https://example.test/common.tgz', integrity: { hash: 'sha256:' + 'c'.repeat(64), size: 1 } },
    },
  };
}
function fixture() {
  const versions: Record<string, Record<string, ReturnType<typeof release>>> = {
    [name]: { '1.0.0': release(), '2.0.0': release(), '2.1.0': release(), '3.0.0': release() },
    legacy: { '1.0.0': release({ [name]: '^1' }) },
    pricing: { '1.0.0': release({ [name]: '2.0.0' }) },
    mesh: { '1.0.0': release({ [name]: '^2' }) },
  };
  const core = {
    getOrCreateRegistry: (registry: string) =>
      ok({
        getPackageManifest: async (key: string) =>
          ok(
            PackageRegistryManifestSchema.parse({
              kind: key === 'mesh' ? 'plugin' : 'shard',
              name: key,
              packageSource: { type: 'git', url: 'https://example.test/repo' },
              versions: registry === 'studio' ? { '4.0.0': release() } : versions[key],
            }),
          ),
      }),
  } as unknown as RegistryCore;
  async function resolve(overrides: Record<string, unknown>, previousLockfile?: Lockfile, frozen = false) {
    const project = ManifestSchema.parse({
      kind: 'project',
      name: 'game',
      version: '1.0.0',
      dependencies: { mesh: '^1', legacy: '^1', pricing: '^1' },
      overrides,
    });
    const result = await new Resolver(core).resolve(project, { previousLockfile, frozen });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return {
      lock: LockfileSchema.parse(new LockfileSync().buildLockfile(result.value)),
      diagnostics: result.diagnostics,
    };
  }
  return { resolve, versions, core };
}

function children(lock: Lockfile) {
  const records = lock.shards!;
  const child = (parent: string) =>
    records[records[lock.rootShards![PackageNameSchema.parse(parent)]!]!.shards![name]!]!;
  return {
    legacy: child('legacy'),
    pricing: child('pricing'),
    mesh: records[Object.values(Object.values(lock.packages)[0]!.shards!)[0]!]!,
  };
}

describe('shard project overrides', () => {
  it('matches against each original version exactly once, across registry and nested consumers', async () => {
    const { resolve, versions } = fixture();
    const rules = {
      [name]: { version: '4.0.0', registry: 'studio' },
      [name + '@^2']: '2.0.0',
      [name + '@2.0.0']: '3.0.0',
    };
    const { lock, diagnostics } = await resolve(rules);
    expect(Object.keys(lock.packages)).toEqual(['mesh']);
    expect(children(lock)).toMatchObject({
      legacy: { version: '4.0.0', registry: 'studio', override: name },
      pricing: { version: '3.0.0', override: name + '@2.0.0' },
      mesh: { version: '2.0.0', override: name + '@^2' },
    });
    expect(diagnostics.filter((d) => d.code === 'OVERRIDE_RANGE_MISMATCH')).toHaveLength(2);
    versions[name]!['2.2.0'] = release();
    const reversed = Object.fromEntries(Object.entries(rules).reverse());
    expect((await resolve(reversed, lock, true)).lock).toEqual(lock);
    expect((await resolve(rules, lock)).lock).toEqual(lock);
  });

  it.each([false, true])(
    'reports the root rule when a nested shard converges on it (root override: %s)',
    async (pinned) => {
      const { core, versions } = fixture();
      const project = ManifestSchema.parse({
        name: 'game',
        kind: 'project',
        version: '1.0.0',
        dependencies: { [name]: '^2', legacy: '^1' },
        overrides: { [name + '@1.0.0']: '2.1.0', ...(pinned && { [name + '@^2']: '^2' }) },
      });
      const resolved = await new Resolver(core).resolve(project);
      if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));
      const lock = new LockfileSync().buildLockfile(resolved.value);
      const legacy = lock.shards![lock.rootShards![PackageNameSchema.parse('legacy')]!]!;
      expect(legacy.shards![name]).toBe(lock.rootShards![name]);
      versions[name]!['2.2.0'] = release();
      expect(await new OutdatedChecker(core).check(project, lock)).toMatchObject({
        ok: true,
        value: expect.arrayContaining([
          expect.objectContaining({
            name,
            current: '2.1.0',
            wanted: '2.2.0',
            status: pinned ? 'pinned' : 'outdated-range',
          }),
        ]),
      });
    },
  );

  it('keeps a compatible exact CLI version and warns when the replacement excludes it', async () => {
    const { core } = fixture();
    for (const [range, expected] of [
      ['^2', '2.0.0'],
      ['^3', '3.0.0'],
    ] as const) {
      const project = ManifestSchema.parse({
        name: 'game',
        kind: 'project',
        version: '1.0.0',
        dependencies: { [name]: '2.0.0' },
        overrides: { [name]: range },
      });
      const resolved = await new Resolver(core).resolve(project, {
        updateTargets: [name],
        requiredVersions: { [name]: '2.0.0' },
      });
      if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));
      const lock = new LockfileSync().buildLockfile(resolved.value);
      expect(lock.shards![lock.rootShards![name]!].version).toBe(expected);
      expect(resolved.diagnostics.map((d) => d.code)).toEqual(range === '^2' ? [] : ['OVERRIDE_RANGE_MISMATCH']);
    }
  });

  it('rejects ambiguous ranges, allows equivalent rules and rejects consumer-specific keys', async () => {
    const { resolve } = fixture();
    await expect(resolve({ [name + '@^2']: '2.0.0', [name + '@>=2.0.0']: '3.0.0' })).rejects.toThrow(/overlapping/);
    const { lock } = await resolve({ [name + '@^2']: '3.0.0', [name + '@>=2.0.0']: { version: '3.0.0' } });
    expect(children(lock).mesh.version).toBe('3.0.0');
    for (const selector of ['mesh > common', 'common@', 'common@!!', 'common@  ']) {
      expect(
        ManifestSchema.safeParse({
          name: 'game',
          kind: 'project',
          version: '1.0.0',
          overrides: { [selector]: '1.0.0' },
        }).success,
      ).toBe(false);
    }
  });
});

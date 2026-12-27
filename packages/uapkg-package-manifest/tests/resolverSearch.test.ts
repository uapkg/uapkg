import { DiagnosticBag, createPackageNotFoundDiagnostic, fail, ok } from '@uapkg/diagnostics';
import { VersionRangeSchema } from '@uapkg/common-schema';
import { LockfileSchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import { SemverSelectionPolicy, type PackageRegistryManifest, type RegistryCore } from '@uapkg/registry-core';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { ResolverOptions } from '../src/contracts/ManifestTypes.ts';
import { OutdatedChecker } from '../src/core/OutdatedChecker.ts';
import { LockfileSyncValidator } from '../src/core/LockfileSyncValidator.ts';
import { LockfileSync } from '../src/resolver/LockfileSync.ts';
import { Resolver } from '../src/resolver/Resolver.ts';
import { ResolutionSearch, type Requirement } from '../src/resolver/ResolutionSearch.ts';

const now = 1_800_000_000;
const hash = `sha256:${'c'.repeat(64)}`;

function entry(dependencies: Record<string, string> = {}, age = 864_000) {
  return {
    private: false,
    meta: { publishedAt: now - age },
    dependencies,
    releaseFiles: { package: { url: 'https://example.test/package.tgz', integrity: { hash, size: 1 } } },
  };
}

function fixture(
  packages: Record<string, Record<string, ReturnType<typeof entry>>>,
  kinds: Record<string, 'plugin' | 'shard'> = {},
) {
  const manifests = new Map<string, PackageRegistryManifest>(
    Object.entries(packages).map(([name, versions]) => [
      name,
      PackageRegistryManifestSchema.parse({
        name,
        ...(Object.hasOwn(kinds, name) ? { kind: kinds[name] } : {}),
        versions,
        packageSource: { type: 'git', url: 'https://example.test/source' },
      }),
    ]),
  );
  const read = vi.fn(async (name: string) => {
    const manifest = manifests.get(name);
    return manifest ? ok(manifest) : fail([createPackageNotFoundDiagnostic(name, 'default')]);
  });
  return { read, core: { getOrCreateRegistry: () => ok({ getPackageManifest: read }) } as unknown as RegistryCore };
}

function lock(versions: Record<string, string>) {
  return LockfileSchema.parse({
    lockfileVersion: 1,
    packages: Object.fromEntries(
      Object.entries(versions).map(([name, version]) => [
        name,
        {
          version,
          registry: 'default',
          integrity: hash,
        },
      ]),
    ),
  });
}

function resolve(
  f: ReturnType<typeof fixture>,
  dependencies: Record<string, string>,
  options: ResolverOptions = {},
  kind = 'project',
) {
  return new Resolver(f.core).resolve(ManifestSchema.parse({ kind, name: 'game', version: '0.1.0', dependencies }), {
    nowMs: now * 1000,
    ...options,
  });
}

function selected(result: Awaited<ReturnType<typeof resolve>>) {
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  if (!result.ok) throw new Error('No solution');
  return Object.fromEntries([...result.value.nodes.values()].map((node) => [node.name, node.version]));
}

describe('plugin peers in registry releases', () => {
  const tools = { '1.0.0': entry(), '4.0.0': entry() };
  const plugin = (range: string) => ({ ...entry(), peerDependencies: { tools: range } });

  it('installs a missing transitive peer once and preserves both paths on a frozen install', async () => {
    const f = fixture({
      front: { '1.0.0': entry({ middle: '^1' }) },
      middle: { '1.0.0': plugin('^1') },
      other: { '1.0.0': plugin('*') },
      tools,
    });
    const deps = { front: '*', other: '*' };
    const result = await resolve(f, deps);
    expect(selected(result)).toEqual({ front: '1.0.0', middle: '1.0.0', other: '1.0.0', tools: '1.0.0' });
    if (!result.ok) throw new Error('Expected a solution');
    const previousLockfile = LockfileSchema.parse(new LockfileSync().buildLockfile(result.value));
    expect(previousLockfile.packages).toMatchObject({
      middle: { dependencies: { tools: '1.0.0' } },
      other: { dependencies: { tools: '1.0.0' } },
    });
    expect(selected(await resolve(f, deps, { previousLockfile, frozen: true }))).toEqual(selected(result));
  });

  it('backtracks on peer conflicts and fails when no candidate can use the host version', async () => {
    const f = fixture({ client: { '1.0.0': plugin('^4'), '2.0.0': plugin('^1') }, tools });
    expect(selected(await resolve(f, { client: '*', tools: '^4' }))).toEqual({ client: '1.0.0', tools: '4.0.0' });
    expect(await resolve(f, { client: '^2', tools: '^4' })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'VERSION_CONFLICT' }],
    });
  });

  it.each([undefined, '1.0.0', '1.1.0'])(
    'reports the incompatible provider after a late edge narrows a satisfiable range (lock %s)',
    async (locked) => {
      const f = fixture({
        apivot: { '1.0.0': plugin('1.0.0'), '1.1.0': plugin('4.0.0') },
        tools,
        zvia: { '1.0.0': entry({ apivot: '1.1.0' }) },
      });
      const previousLockfile = locked
        ? lock({ apivot: locked, tools: locked === '1.0.0' ? '1.0.0' : '4.0.0' })
        : undefined;
      const deps = { apivot: '^1', tools: '1.0.0', zvia: '1.0.0' };
      const result = await resolve(f, deps, { previousLockfile });
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: 'VERSION_CONFLICT',
            data: {
              packageName: 'tools',
              versions: ['1.0.0', '4.0.0'],
              requirements: [
                { consumer: 'game', range: '1.0.0' },
                { consumer: 'apivot@1.1.0', range: '4.0.0', peer: true },
              ],
            },
          },
        ],
      });
      expect(result.diagnostics[0]?.message).toContain('game requires tools 1.0.0');
      expect(result.diagnostics[0]?.message).toContain('apivot@1.1.0 requires tools 4.0.0 as a peer dependency');
      expect(selected(await resolve(f, { ...deps, tools: '4.0.0' }, { previousLockfile }))).toEqual({
        apivot: '1.1.0',
        tools: '4.0.0',
        zvia: '1.0.0',
      });
    },
  );

  it('retains a nested failure across several levels of rejected trial assignments', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry(), '1.1.0': entry() },
      beta: { '1.0.0': entry(), '1.1.0': entry({ leaf: '*' }) },
      leaf: { '1.0.0': plugin('4.0.0') },
      tools,
      zvia: { '1.0.0': entry({ alpha: '1.1.0', beta: '1.1.0' }) },
    });
    const previousLockfile = lock({ alpha: '1.0.0', beta: '1.0.0', tools: '1.0.0' });
    const result = await resolve(f, { alpha: '^1', beta: '^1', tools: '1.0.0', zvia: '*' }, { previousLockfile });
    expect(result.diagnostics).toMatchObject([
      { code: 'VERSION_CONFLICT', data: { packageName: 'tools', versions: ['1.0.0', '4.0.0'] } },
    ]);
    expect(result.diagnostics[0]?.message).toContain('leaf@1.0.0');
  });

  it('includes an exact command pin when the declared ranges would intersect without it', async () => {
    const f = fixture({ client: { '1.0.0': plugin('4.0.0') }, tools });
    const result = await resolve(f, { client: '*', tools: '*' }, { requiredVersions: { tools: '1.0.0' } });
    expect(result.diagnostics).toMatchObject([
      { code: 'VERSION_CONFLICT', data: { packageName: 'tools', versions: ['4.0.0', '1.0.0'] } },
    ]);
    expect(result.diagnostics[0]?.message).toContain('The command requires tools 1.0.0');
  });

  it('identifies exact build variants and reports a shared peer edge only once', async () => {
    const f = fixture({
      left: { '1.0.0': entry({ shared: '*' }) },
      right: { '1.0.0': entry({ shared: '*' }) },
      shared: { '1.0.0': plugin('1.0.0+other') },
      tools: { '1.0.0+game': entry(), '1.0.0+other': entry() },
    });
    const result = await resolve(f, { left: '*', right: '*', tools: '1.0.0+game' });
    expect(result.diagnostics).toMatchObject([
      {
        code: 'VERSION_CONFLICT',
        data: {
          versions: ['1.0.0+game', '1.0.0+other'],
          requirements: [
            { consumer: 'game', range: '1.0.0+game' },
            { consumer: 'shared@1.0.0', range: '1.0.0+other', peer: true },
          ],
        },
      },
    ]);
  });

  it('rejects a transitive peer that resolves to a shard', async () => {
    const f = fixture({ client: { '1.0.0': plugin('^1') }, tools }, { tools: 'shard' });
    expect(await resolve(f, { client: '*' })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'PACKAGE_KIND_MISMATCH', data: { packageName: 'tools' } }],
    });
  });
});

describe('registry package kind', () => {
  const project = { kind: 'project', name: 'game', version: '0.1.0' };
  const versions = { '1.0.0': entry(), '2.0.0': entry() };

  it.each([undefined, 'plugin'] as const)('resolves kind %s only as a plugin', async (kind) => {
    const f = fixture({ mesh: versions }, kind ? { mesh: kind } : {});
    expect(selected(await resolve(f, { mesh: '^1' }))).toEqual({ mesh: '1.0.0' });
    const manifest = ManifestSchema.parse({
      ...project,
      kind: 'shard',
      shardType: 'embedded',
      build: { privateShards: ['mesh'] },
      dependencies: { mesh: '^1' },
    });
    expect(await new Resolver(f.core).resolve(manifest)).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'PACKAGE_KIND_MISMATCH',
          data: { packageName: 'mesh', actualKind: 'plugin' },
          hint: expect.stringContaining('only on other shards'),
        },
      ],
    });
  });

  it('explains stale transitive shard overrides once, preserving the locked and requested sources', async () => {
    const f = fixture(
      { relay: { '1.0.0': entry({ common: '1.0.0' }) }, common: versions },
      { relay: 'shard', common: 'shard' },
    );
    const dependencies = { relay: '1.0.0' };
    const initial = await resolve(f, dependencies);
    if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics));
    const locked = new LockfileSync().buildLockfile(initial.value);
    const validator = new LockfileSyncValidator(f.core);
    for (const registry of ['default', 'other']) {
      const bag = new DiagnosticBag();
      const manifest = ManifestSchema.parse({
        ...project,
        dependencies,
        overrides: { common: { version: '2.0.0', registry } },
      });
      const issues = await validator.collectIssues(manifest, locked, bag);
      expect(bag.all()).toEqual([]);
      expect(issues).toMatchObject([
        {
          code: registry === 'default' ? 'LOCKFILE_VERSION_MISMATCH' : 'LOCKFILE_SOURCE_MISMATCH',
          packageName: 'common',
          message: expect.stringContaining('game -> relay -> common'),
          locked: { kind: 'registry', registry: 'default', version: '1.0.0' },
          requested: { kind: 'registry', registry, ranges: ['2.0.0'] },
        },
      ]);
    }
  });

  it('distinguishes an unpinned shard from absent releases and a changed archive', async () => {
    const f = fixture({ common: versions }, { common: 'shard' });
    const initial = await resolve(f, { common: '1.0.0' });
    if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics));
    const previousLockfile = new LockfileSync().buildLockfile(initial.value);
    expect(await resolve(f, { common: '1.0.0' }, { previousLockfile: lock({}), frozen: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'LOCKFILE_PACKAGE_MISSING' }],
    });
    expect(await resolve(f, { common: '^3' }, { previousLockfile, frozen: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'SOURCE_RESOLUTION_FAILED' }],
    });
    const damaged = LockfileSchema.parse({
      ...previousLockfile,
      shards: Object.fromEntries(
        Object.entries(previousLockfile.shards!).map(([id, shard]) => [
          id,
          { ...shard, integrity: 'sha256:' + 'b'.repeat(64) },
        ]),
      ),
    });
    expect(await resolve(f, { common: '1.0.0' }, { previousLockfile: damaged, frozen: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'SOURCE_RESOLUTION_FAILED', message: expect.stringContaining('integrity changed') }],
    });
  });

  it('rejects shard peers and rejects a plugin pin for a shard in frozen mode', async () => {
    const f = fixture({ common: versions }, { common: 'shard' });
    expect(
      await new Resolver(f.core).resolve(ManifestSchema.parse({ ...project, peerDependencies: { common: '^1' } })),
    ).toMatchObject({ ok: false, diagnostics: [{ code: 'PACKAGE_KIND_MISMATCH' }] });
    expect(
      await resolve(f, { common: '^1' }, { previousLockfile: lock({ common: '1.0.0' }), frozen: true }),
    ).toMatchObject({ ok: false });
  });

  it.each(['plugin', 'shard'] as const)(
    'uses the same %s kind for every version and scopes add metadata by registry',
    async (kind) => {
      const f = fixture({ common: versions }, { common: kind });
      const record = await f.read('common');
      if (!record.ok) throw new Error('Expected registry fixture');
      f.read.mockClear();
      const bucket = 'dependencies';
      const manifest = ManifestSchema.parse({ ...project, [bucket]: { common: '^1' } });
      const resolver = new Resolver(f.core);
      const prefetchedPackage = { name: 'common', registry: 'default', manifest: record.value };
      const result = await resolver.resolve(manifest, { prefetchedPackage, nowMs: now * 1000 });
      expect(f.read).not.toHaveBeenCalled();
      if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
      const locked = new LockfileSync().buildLockfile(result.value);
      expect(await new OutdatedChecker(f.core).check(manifest, locked)).toMatchObject({
        ok: true,
        value: [{ name: 'common', current: '1.0.0', latest: '2.0.0', status: 'outdated-latest' }],
      });
      f.read.mockClear();
      await resolver.resolve(manifest, { prefetchedPackage: { ...prefetchedPackage, registry: 'other' } });
      expect(f.read).toHaveBeenCalledWith('common', 'default');

      const changed = fixture({ common: versions }, { common: kind === 'shard' ? 'plugin' : 'shard' });
      expect(await new OutdatedChecker(changed.core).check(manifest, locked)).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'PACKAGE_KIND_MISMATCH' }],
      });
    },
  );
});

describe('authoritative plugin overrides', () => {
  const project = { kind: 'project', name: 'game', version: '1.0.0' };
  const release = (dependencies: Record<string, string> = {}) => entry(dependencies, now - 1_700_000_000);
  const mesh = { '1.0.0': release(), '1.4.0': release(), '2.0.0': release(), '3.0.0': release() };
  const graph = {
    terrain: { '1.0.0': release({ mesh: '^1' }) },
    inventory: { '1.0.0': release({ mesh: '^2' }) },
    mesh,
  };

  it('replaces incompatible transitive demands and only warns about consumers of the final graph', async () => {
    const f = fixture(graph);
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { terrain: '*', inventory: '*' },
      overrides: { mesh: { version: '2.0.0', registry: 'internal' }, unused: '^1' },
    });
    const result = await new Resolver(f.core).resolve(manifest);
    expect(selected(result)).toEqual({ terrain: '1.0.0', inventory: '1.0.0', mesh: '2.0.0' });
    expect(result.diagnostics).toMatchObject([
      {
        code: 'OVERRIDE_RANGE_MISMATCH',
        level: 'warning',
        data: { packageName: 'mesh', selector: 'mesh', range: '^1', version: '2.0.0', consumer: 'terrain@1.0.0' },
      },
    ]);
    if (!result.ok) throw new Error('Unable to resolve');
    expect(result.value.roots.map((item) => item.name)).toEqual(['inventory', 'terrain']);
    const lock = new LockfileSync().buildLockfile(result.value);
    expect(lock.packages).toMatchObject({
      mesh: { version: '2.0.0', registry: 'internal', override: 'mesh' },
      terrain: { dependencies: { mesh: '2.0.0' } },
      inventory: { dependencies: { mesh: '2.0.0' } },
    });
    expect(f.read).not.toHaveBeenCalledWith('unused', expect.anything());
  });

  it('makes an explicit pin authoritative even over an exact CLI version', async () => {
    const result = await resolve(
      fixture({ mesh }),
      { mesh: '1.0.0' },
      {
        overrides: { mesh: { version: VersionRangeSchema.parse('2.0.0') } },
        requiredVersions: { mesh: '1.0.0' },
      },
    );
    expect(selected(result)).toEqual({ mesh: '2.0.0' });
    expect(result.diagnostics).toMatchObject([
      { code: 'OVERRIDE_RANGE_MISMATCH', data: { consumer: 'game', range: '1.0.0' } },
    ]);
  });

  it('matches qualified rules once, preserves their input across installs and reselects on update', async () => {
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { mesh: '^1' },
      overrides: { mesh: '1.0.0', 'mesh@^1': '2.0.0', 'mesh@1.4.0': '3.0.0', 'mesh@3.0.0': '1.0.0' },
    });
    const initial = await new Resolver(fixture({ mesh }).core).resolve(manifest);
    expect(selected(initial)).toEqual({ mesh: '3.0.0' });
    if (!initial.ok) throw new Error('Unable to resolve');
    const previousLockfile = LockfileSchema.parse(new LockfileSync().buildLockfile(initial.value));
    expect(previousLockfile.packages).toMatchObject({
      mesh: { override: 'mesh@1.4.0', overrideInputs: { root: '1.4.0' } },
    });
    const f = fixture({ mesh: { ...mesh, '1.5.0': release() } });
    const resolver = new Resolver(f.core);
    for (const frozen of [true, false]) {
      const next = await resolver.resolve(manifest, { previousLockfile, frozen });
      expect(selected(next)).toEqual({ mesh: '3.0.0' });
      expect(next.ok && LockfileSchema.parse(new LockfileSync().buildLockfile(next.value))).toEqual(previousLockfile);
    }
    expect(selected(await resolver.resolve(manifest, { previousLockfile, updateTargets: ['mesh'] }))).toEqual({
      mesh: '2.0.0',
    });
    expect(await new OutdatedChecker(f.core).check(manifest, previousLockfile)).toMatchObject({
      ok: true,
      value: [{ name: 'mesh', status: 'pinned', current: '3.0.0', wanted: '3.0.0' }],
    });
  });

  it('reports the direct plugin range when a transitive selector converges on its version', async () => {
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { mesh: '^2', terrain: '*' },
      overrides: { 'mesh@^1': '2.0.0' },
    });
    const initial = await new Resolver(fixture(graph).core).resolve(manifest);
    if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics));
    const lock = new LockfileSync().buildLockfile(initial.value);
    const f = fixture({ ...graph, mesh: { ...mesh, '2.1.0': release() } });
    expect(await new OutdatedChecker(f.core).check(manifest, lock)).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({ name: 'mesh', current: '2.0.0', wanted: '2.1.0', status: 'outdated-range' }),
      ]),
    });
  });

  it('keeps the lock unchanged when a selector matches no incoming version', async () => {
    const resolver = new Resolver(fixture({ mesh }).core);
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { mesh: '^1' },
      overrides: { 'mesh@^2': '3.0.0' },
    });
    const previousLockfile = lock({ mesh: '1.0.0' });
    const result = await resolver.resolve(manifest, { previousLockfile, frozen: true });
    expect(result.ok && LockfileSchema.parse(new LockfileSync().buildLockfile(result.value))).toEqual(previousLockfile);
  });

  it('keeps a bare add selection after its provisional wildcard becomes a caret', async () => {
    const resolver = new Resolver(fixture({ mesh }).core);
    const overrides = { 'mesh@3.0.0': '1.0.0' };
    const initial = await resolver.resolve(
      ManifestSchema.parse({ ...project, overrides, dependencies: { mesh: '*' } }),
    );
    if (!initial.ok) throw new Error('Unable to resolve');
    const previousLockfile = LockfileSchema.parse(new LockfileSync().buildLockfile(initial.value));
    const saved = ManifestSchema.parse({ ...project, overrides, dependencies: { mesh: '^3.0.0' } });
    const frozen = await resolver.resolve(saved, { previousLockfile, frozen: true });
    expect(frozen.ok && LockfileSchema.parse(new LockfileSync().buildLockfile(frozen.value))).toEqual(previousLockfile);
    expect(selected(frozen)).toEqual({ mesh: '1.0.0' });
  });

  it('merges convergent selectors but rejects separate versions or paths for one plugin', async () => {
    const resolver = new Resolver(fixture(graph).core);
    const manifest = (second: unknown) =>
      ManifestSchema.parse({
        ...project,
        dependencies: { terrain: '*', inventory: '*' },
        overrides: { 'mesh@^1': '3.0.0', 'mesh@^2': second },
      });
    const merged = await resolver.resolve(manifest('3.0.0'));
    expect(selected(merged)).toEqual({ terrain: '1.0.0', inventory: '1.0.0', mesh: '3.0.0' });
    expect(merged.diagnostics).toHaveLength(2);
    if (!merged.ok) throw new Error('Unable to resolve');
    const prior = LockfileSchema.parse(new LockfileSync().buildLockfile(merged.value));
    const frozen = await resolver.resolve(manifest('3.0.0'), { previousLockfile: prior, frozen: true });
    expect(frozen.ok && LockfileSchema.parse(new LockfileSync().buildLockfile(frozen.value))).toEqual(prior);
    expect(await resolver.resolve(manifest('2.0.0'))).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'VERSION_CONFLICT' }],
    });
    expect(await resolver.resolve(manifest({ version: '3.0.0', path: 'Plugins/Private/Mesh' }))).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'SOURCE_COLLISION' }],
    });
  });

  it('does not promote a transitive shard override to a plugin root', async () => {
    const terrain = { ...release(), dependencies: { common: '^1' } };
    const f = fixture(
      {
        terrain: { '1.0.0': terrain },
        common: mesh,
      },
      { common: 'shard' },
    );
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { terrain: '*' },
      overrides: { common: '2.0.0' },
    });
    const result = await new Resolver(f.core).resolve(manifest);
    expect(selected(result)).toEqual({ terrain: '1.0.0' });
    if (!result.ok) throw new Error('Unable to resolve');
    const lock = new LockfileSync().buildLockfile(result.value);
    expect(Object.values(lock.shards ?? {})).toMatchObject([{ name: 'common', version: '2.0.0', override: 'common' }]);
  });

  it('rejects overlapping conflicting ranges even when no version has been picked', async () => {
    const manifest = ManifestSchema.parse({ ...project, overrides: { 'mesh@^1': '1.4.0', 'mesh@>=1': '2.0.0' } });
    expect(await new Resolver(fixture({ mesh }).core).resolve(manifest)).toMatchObject({
      ok: false,
      diagnostics: [{ message: expect.stringContaining('Conflicting overlapping override selectors') }],
    });
  });
});

describe('flat graph cooldown search', () => {
  it('identifies an invalid package release age and suggests a supported duration', async () => {
    const result = await resolve(fixture({}), {}, { minimumReleaseAge: 'yesterday' });
    expect(result.diagnostics).toMatchObject([
      {
        code: 'PARSE_ERROR',
        message: expect.stringContaining('"yesterday" is invalid for "packages.resolution.minimumReleaseAge"'),
        hint: expect.stringContaining('"3d"'),
      },
    ]);
  });

  it('explains why package resolution needs the current time', async () => {
    const result = await resolve(fixture({}), {}, { nowMs: Number.NaN });
    expect(result.diagnostics).toMatchObject([
      {
        code: 'PARSE_ERROR',
        message: expect.stringContaining('current time to check release ages'),
        hint: expect.stringContaining('system date and time'),
      },
    ]);
  });

  it('intersects root buckets, keeps roots unique, and applies effective overrides first', async () => {
    const f = fixture({ alpha: { '1.2.0': entry(), '1.8.0': entry(), '2.0.0': entry() } });
    const manifest = ManifestSchema.parse({
      kind: 'project',
      name: 'game',
      version: '0.1.0',
      dependencies: { alpha: '^1.0.0' },
      peerDependencies: { alpha: '>=1.5.0 <2.0.0' },
    });
    const result = await new Resolver(f.core).resolve(manifest, { nowMs: now * 1000 });
    expect(selected(result)).toEqual({ alpha: '1.8.0' });
    if (result.ok) expect(result.value.roots).toHaveLength(1);
    const overridden = await new Resolver(f.core).resolve(manifest, {
      nowMs: now * 1000,
      overrides: { alpha: { version: VersionRangeSchema.parse('*') } },
    });
    expect(selected(overridden)).toEqual({ alpha: '2.0.0' });
  });

  it('honors an explicit exact CLI binding through a compatible broader override', async () => {
    const f = fixture({ alpha: { '0.5.0': entry(), '1.0.0': entry({}, 30), '2.0.0': entry() } });
    const result = await resolve(
      f,
      { alpha: '1.0.0' },
      {
        overrides: { alpha: { version: VersionRangeSchema.parse('*') } },
        requiredVersions: { alpha: '1.0.0' },
        previousLockfile: lock({ alpha: '0.5.0' }),
      },
    );
    expect(selected(result)).toEqual({ alpha: '1.0.0' });
  });
  it.each(['project', 'plugin'])('uses a literal direct floor in a local %s manifest', async (kind) => {
    const f = fixture({ alpha: { '1.7.2': entry({}, 60), '1.7.3': entry({}, 30) } });
    const result = await resolve(f, { alpha: '^1.7.2' }, {}, kind);
    expect(selected(result)).toEqual({ alpha: '1.7.2' });
    if (result.ok)
      expect(result.value.heldBack).toMatchObject([
        { name: 'alpha', selectedVersion: '1.7.2', blockedVersion: '1.7.3' },
      ]);
  });

  it.each(['1.0.0+foo', 'v1.0.0+foo', '=v1.0.0+foo'])(
    'honors exact artifact %s without choosing another build',
    async (range) => {
      const f = fixture({ alpha: { '1.0.0+foo': entry({}, 30), '1.0.0+bar': entry() } });
      expect(selected(await resolve(f, { alpha: range }))).toEqual({ alpha: '1.0.0+foo' });
    },
  );

  it('lists the matching releases that are too recent when the range has no explicit minimum version', async () => {
    const result = await resolve(fixture({ alpha: { '1.7.2': entry({}, 60), '1.7.3': entry({}, 30) } }), {
      alpha: '^1.7',
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([
      {
        code: 'RELEASE_AGE_BLOCKED',
        data: {
          packageName: 'alpha',
          candidates: [{ version: '1.7.3' }, { version: '1.7.2' }],
        },
      },
    ]);
  });

  it('does not let a transitive exact version or a conflicting direct floor bypass age', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry({ shared: '>=1.3.0' }) },
      shared: { '1.2.3': entry({}, 60), '1.3.0': entry({}, 30) },
    });
    const result = await resolve(f, { alpha: '*', shared: '^1.2.3' });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([
      { code: 'RELEASE_AGE_BLOCKED', data: { packageName: 'shared', candidates: [{ version: '1.3.0' }] } },
    ]);
  });

  it('keeps a compatible young lock instead of downgrading to the aged release', async () => {
    const f = fixture({ alpha: { '1.0.0': entry(), '2.0.0': entry({}, 60) } });
    const result = await resolve(f, { alpha: '*' }, { previousLockfile: lock({ alpha: '2.0.0' }), updateTargets: [] });
    expect(selected(result)).toEqual({ alpha: '2.0.0' });
    if (result.ok) expect(result.value.heldBack).toEqual([]);
  });

  it('reuses a valid lock without evaluating age for any available releases', async () => {
    const f = fixture({ alpha: { '1.0.0': entry({}, 60), '2.0.0': entry({}, 30) } });
    const age = vi.spyOn(ResolutionSearch.prototype, 'ageAllowed').mockImplementation(() => {
      throw new Error('A valid lock does not consult release age');
    });
    try {
      const result = await resolve(f, { alpha: '*' }, { previousLockfile: lock({ alpha: '1.0.0' }) });
      expect(selected(result)).toEqual({ alpha: '1.0.0' });
      expect(age).not.toHaveBeenCalled();
      if (result.ok) expect(result.value.heldBack).toEqual([]);
    } finally {
      age.mockRestore();
    }
  });

  it('does not downgrade a compatible parent lock to erase a protected shared path', async () => {
    const f = fixture({
      fresh: { '1.0.0': entry({ shared: '*' }, 30) },
      protected: { '1.0.0': entry(), '2.0.0': entry({ nested: '*' }) },
      nested: { '1.0.0': entry({ shared: '2.0.0' }) },
      shared: { '1.0.0': entry(), '2.0.0': entry({}, 30) },
    });
    const result = await resolve(
      f,
      { fresh: '*', protected: '*' },
      {
        newRoots: ['fresh'],
        applyReleaseAgeToNewPackages: false,
        requiredVersions: { fresh: '1.0.0' },
        previousLockfile: lock({ protected: '2.0.0', nested: '1.0.0', shared: '1.0.0' }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([{ code: 'RELEASE_AGE_BLOCKED', data: { packageName: 'shared' } }]);
  });

  it.each([false, true])(
    'reconsiders provisional lower candidates after a late edge invalidates the old lock, override=%s',
    async (ignoreReleaseAge) => {
      const f = fixture({
        alpha: { '1.0.0': entry(), '2.0.0': entry() },
        zeta: { '1.0.0': entry({ nested: '*' }) },
        nested: { '1.0.0': entry({ alpha: '^1.0.0' }) },
      });
      expect(
        selected(
          await resolve(f, { alpha: '*', zeta: '*' }, { previousLockfile: lock({ alpha: '2.0.0' }), ignoreReleaseAge }),
        ),
      ).toEqual({ alpha: '1.0.0', zeta: '1.0.0', nested: '1.0.0' });
    },
  );

  it('repairs a compatible parent lock only when an explicit declaration makes its old graph impossible', async () => {
    const f = fixture({
      terrain: { '1.1.0': entry({ mesh: '1.0.0' }), '1.2.0': entry({ mesh: '2.0.0' }) },
      mesh: { '1.0.0': entry(), '2.0.0': entry() },
    });
    const options = { previousLockfile: lock({ terrain: '1.2.0', mesh: '2.0.0' }) };
    expect(selected(await resolve(f, { terrain: '^1.0.0', mesh: '1.0.0' }, options))).toEqual({
      terrain: '1.1.0',
      mesh: '1.0.0',
    });
    const frozen = await resolve(f, { terrain: '^1.0.0', mesh: '1.0.0' }, { ...options, frozen: true });
    expect(frozen.ok).toBe(false);
    expect(frozen.diagnostics.some((diagnostic) => diagnostic.code === 'RELEASE_AGE_BLOCKED')).toBe(false);
  });

  it('does not downgrade a compatible parent merely because its child is too young', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry(), '2.0.0': entry({ child: '2.0.0' }) },
      child: { '2.0.0': entry({}, 30) },
    });
    const result = await resolve(f, { alpha: '*' }, { previousLockfile: lock({ alpha: '2.0.0' }) });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([{ code: 'RELEASE_AGE_BLOCKED', data: { packageName: 'child' } }]);
  });

  it('does not spend an extra parent downgrade on cooldown while repairing an unrelated manifest change', async () => {
    const f = fixture({
      terrain: { '1.1.0': entry({ mesh: '1.0.0' }), '1.2.0': entry({ mesh: '2.0.0' }) },
      mesh: { '1.0.0': entry(), '2.0.0': entry() },
      alpha: { '1.0.0': entry(), '2.0.0': entry({ child: '2.0.0' }) },
      child: { '2.0.0': entry({}, 30) },
    });
    const result = await resolve(
      f,
      { terrain: '^1.0.0', mesh: '1.0.0', alpha: '*' },
      {
        previousLockfile: lock({ terrain: '1.2.0', mesh: '2.0.0', alpha: '2.0.0' }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([{ code: 'RELEASE_AGE_BLOCKED', data: { packageName: 'child' } }]);
  });

  it('omits unrelated stale-lock resolutions from a named update held-back summary', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry(), '1.1.0': entry() },
      unrelated: { '1.0.0': entry(), '2.0.0': entry({}, 30) },
    });
    const result = await resolve(
      f,
      { alpha: '*', unrelated: '*' },
      {
        previousLockfile: lock({ alpha: '1.0.0' }),
        updateTargets: ['alpha'],
      },
    );
    expect(selected(result)).toEqual({ alpha: '1.1.0', unrelated: '1.0.0' });
    if (result.ok) expect(result.value.heldBack).toEqual([]);
  });

  it.each([
    [{ updateTargets: ['alpha'] }, '1.0.0'],
    [{ updateTargets: ['alpha'], recursive: true }, '1.1.0'],
    [{ updateTargets: [] }, '1.1.0'],
  ] as const)('respects targeted versus complete update scope %j', async (scope, expected) => {
    const f = fixture({
      alpha: { '1.0.0': entry({ child: '^1.0.0' }) },
      child: { '1.0.0': entry(), '1.1.0': entry() },
    });
    const result = await resolve(
      f,
      { alpha: '*' },
      { ...scope, previousLockfile: lock({ alpha: '1.0.0', child: '1.0.0' }) },
    );
    expect(selected(result).child).toBe(expected);
  });

  it('keeps frozen selections exact and refuses to acquire an unlocked child', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry({ child: '*' }, 60), '2.0.0': entry() },
      child: { '1.0.0': entry({}, 60) },
    });
    const missing = await resolve(f, { alpha: '*' }, { frozen: true, previousLockfile: lock({ alpha: '1.0.0' }) });
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics.some((diagnostic) => diagnostic.code === 'RELEASE_AGE_BLOCKED')).toBe(false);
    expect(
      selected(
        await resolve(f, { alpha: '*' }, { frozen: true, previousLockfile: lock({ alpha: '1.0.0', child: '1.0.0' }) }),
      ),
    ).toEqual({ alpha: '1.0.0', child: '1.0.0' });
  });

  it.each([
    ['*', {}, '1.0.0', '1.0.0'],
    ['2.0.0', {}, '2.0.0', '1.0.0'],
    ['^2.0.0', {}, '2.0.0', '1.0.0'],
    ['*', { applyReleaseAgeToNewPackages: false }, '2.0.1', '1.1.0'],
    ['*', { ignoreReleaseAge: true }, '2.0.1', '1.1.0'],
  ] as const)(
    'selects a new root with %s and policy %j independently from its dependencies',
    async (range, options, alpha, leaf) => {
      const dependency = { child: '*' };
      const f = fixture({
        alpha: { '1.0.0': entry(dependency), '2.0.0': entry(dependency, 60), '2.0.1': entry(dependency, 30) },
        child: { '1.0.0': entry({ leaf: '*' }) },
        leaf: { '1.0.0': entry(), '1.1.0': entry({}, 30) },
      });
      const result = await resolve(f, { alpha: range }, { newRoots: ['alpha'], ...options });
      expect(selected(result)).toEqual({ alpha, child: '1.0.0', leaf });
    },
  );

  it('does not treat an inherited requiredVersions property as an exact selection', async () => {
    expect(
      selected(
        await resolve(fixture({ constructor: { '1.0.0': entry() } }), { constructor: '*' }, { requiredVersions: {} }),
      ),
    ).toEqual({ constructor: '1.0.0' });
  });

  it('keeps prefix-related package identities separate', async () => {
    expect(
      selected(
        await resolve(fixture({ foo: { '2.0.0': entry() }, 'foo-bar': { '1.0.0': entry() } }), {
          foo: '*',
          'foo-bar': '*',
        }),
      ),
    ).toEqual({ foo: '2.0.0', 'foo-bar': '1.0.0' });
  });

  it('does not label an intrinsically missing package as a cooldown failure', async () => {
    const result = await resolve(
      fixture({ alpha: { '1.0.0': entry({ missing: '*' }), '2.0.0': entry({ missing: '*' }, 30) } }),
      { alpha: '*' },
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([{ code: 'PACKAGE_NOT_FOUND' }]);
  });

  it('prunes unrelated roots rather than exploring their Cartesian product', async () => {
    const packages: Record<string, Record<string, ReturnType<typeof entry>>> = {};
    for (let index = 0; index < 10; index++)
      packages[`library-${index}`] = Object.fromEntries(
        Array.from({ length: 15 }, (_, version) => [`1.${version}.0`, entry()]),
      );
    packages.zeta = { '1.0.0': entry({ missing: '*' }) };
    const f = fixture(packages);
    const roots: Requirement[] = Object.keys(packages).map((name) => ({
      name,
      registry: 'default',
      range: '*',
      root: name,
      direct: true,
      newTree: false,
    }));
    const search = new ResolutionSearch(f.core, roots, {}, 259_200_000, now * 1000);
    expect('diagnostics' in (await search.solve(false))).toBe(true);
    expect(search.exploredStates).toBeLessThan(30);
    expect(search.repairBudget).toBe(Number.POSITIVE_INFINITY);
    expect(f.read).toHaveBeenCalledTimes(12);
  });

  it('ranks equivalent demands once per operation instead of at every search depth', async () => {
    const packages = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `library-${index}`,
        Object.fromEntries(Array.from({ length: 20 }, (_, version) => [`1.${version}.0`, entry()])),
      ]),
    );
    const f = fixture(packages);
    const ranking = vi.spyOn(SemverSelectionPolicy.prototype, 'rankCandidates');
    try {
      const result = await resolve(f, Object.fromEntries(Object.keys(packages).map((name) => [name, '*'])), {
        updateTargets: [],
      });
      expect(result.ok).toBe(true);
      expect(ranking).toHaveBeenCalledTimes(12);
    } finally {
      ranking.mockRestore();
    }
  });

  it('reports the longest blocking child wait against its deferred parent upgrade', async () => {
    const f = fixture({
      alpha: { '1.0.0': entry(), '2.0.0': entry({ first: '*', second: '*' }) },
      first: { '1.0.0': entry({}, 60) },
      second: { '1.0.0': entry({}, 30) },
    });
    const result = await resolve(f, { alpha: '*' }, { previousLockfile: lock({ alpha: '1.0.0' }), updateTargets: [] });
    expect(selected(result)).toEqual({ alpha: '1.0.0' });
    if (result.ok)
      expect(result.value.heldBack).toEqual([
        {
          name: 'alpha',
          registry: 'default',
          selectedVersion: '1.0.0',
          blockedVersion: '2.0.0',
          blockedDependency: { name: 'second', version: '1.0.0' },
          publishedAt: now - 30,
          eligibleInSeconds: 259_170,
        },
      ]);
  });

  it.each([false, true])(
    'attributes a shared blocking child to every deferred parent, child already selected=%s',
    async (alreadySelected) => {
      const before: Record<string, string> = alreadySelected ? { child: '^1.0.0' } : {};
      const f = fixture({
        alpha: { '1.0.0': entry(before), '2.0.0': entry({ child: '^2.0.0' }) },
        beta: { '1.0.0': entry(before), '2.0.0': entry({ child: '^2.0.0' }) },
        child: { '1.0.0': entry(), '2.0.0': entry({}, 30) },
      });
      const result = await resolve(
        f,
        { alpha: '*', beta: '*' },
        {
          previousLockfile: lock({ alpha: '1.0.0', beta: '1.0.0', ...(alreadySelected ? { child: '1.0.0' } : {}) }),
          updateTargets: [],
        },
      );
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (result.ok)
        expect(result.value.heldBack).toMatchObject([
          {
            name: 'alpha',
            selectedVersion: '1.0.0',
            blockedVersion: '2.0.0',
            blockedDependency: { name: 'child', version: '2.0.0' },
          },
          {
            name: 'beta',
            selectedVersion: '1.0.0',
            blockedVersion: '2.0.0',
            blockedDependency: { name: 'child', version: '2.0.0' },
          },
        ]);
    },
  );
});

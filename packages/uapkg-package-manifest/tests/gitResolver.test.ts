import { createPackageNotFoundDiagnostic, fail, ok } from '@uapkg/diagnostics';
import { PackageNameSchema, VersionRangeSchema } from '@uapkg/common-schema';
import { LockfileSchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigInstance } from '@uapkg/config';
import { Resolver } from '../src/resolver/Resolver.ts';
import { LockfileSync } from '../src/resolver/LockfileSync.ts';
import { LockfileSyncValidator } from '../src/core/LockfileSyncValidator.ts';
import { ManifestWriter } from '../src/io/ManifestWriter.ts';
import { PackageManifest } from '../src/core/PackageManifest.ts';

const acquire = vi.hoisted(() => vi.fn());
vi.mock('../src/git/GitSource.ts', () => ({ acquireGitSource: acquire }));
const hash = `sha256:${'a'.repeat(64)}`;
const first = '1'.repeat(40);
const second = '2'.repeat(40);
const url = 'https://example.test/widget.git';
const widget = PackageNameSchema.parse('widget');
function snapshot(version?: string, commit = first) {
  return {
    commit,
    snapshotDir: 'cache',
    integrity: hash,
    descriptorName: 'Widget',
    ...(version ? { manifest: ManifestSchema.parse({ kind: 'plugin', name: 'widget', version }) } : {}),
  };
}
function fixture(deps: Record<string, unknown> = {}, versions = ['1.0.0'], peerDependencies?: Record<string, string>) {
  const registry = PackageRegistryManifestSchema.parse({
    name: 'other',
    packageSource: { type: 'git', url },
    versions: Object.fromEntries(
      versions.map((version) => [
        version,
        {
          private: false,
          meta: { publishedAt: 1 },
          releaseFiles: { package: { url: 'https://example.test/a.tgz', integrity: { hash, size: 1 } } },
          dependencies: deps,
          peerDependencies,
        },
      ]),
    ),
  });
  const getPackageManifest = async (name: string) =>
    name === 'other' ? ok(registry) : fail([createPackageNotFoundDiagnostic(name, 'default')]);
  return { getOrCreateRegistry: () => ok({ getPackageManifest }) } as unknown as RegistryCore;
}
function project(dependencies: Record<string, unknown>, overrides?: Record<string, unknown>) {
  return ManifestSchema.parse({
    kind: 'project',
    name: 'game',
    version: '1.0.0',
    dependencies,
    ...(overrides ? { overrides } : {}),
  });
}
function graphLock(graph: Awaited<ReturnType<Resolver['resolve']>>) {
  expect(graph.ok, JSON.stringify(graph.diagnostics)).toBe(true);
  if (!graph.ok) throw new Error('resolution failed');
  return LockfileSchema.parse(new LockfileSync().buildLockfile(graph.value));
}

describe('Git dependency resolution', () => {
  beforeEach(() => {
    acquire.mockReset();
    acquire.mockResolvedValue(snapshot('1.2.3'));
  });

  it('resolves peers declared by Git plugins and fails if the host range is incompatible', async () => {
    acquire.mockResolvedValue({
      ...snapshot('1.2.3'),
      manifest: ManifestSchema.parse({
        kind: 'plugin',
        name: 'widget',
        version: '1.2.3',
        peerDependencies: { other: '^1' },
      }),
    });
    const resolver = new Resolver(fixture({}, ['1.0.0', '2.0.0']));
    const lock = graphLock(await resolver.resolve(project({ widget: { git: url } })));
    expect(lock.packages[widget].dependencies).toEqual({ other: '1.0.0' });
    expect(await resolver.resolve(project({ widget: { git: url }, other: '^2' }))).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'VERSION_CONFLICT' }],
    });
  });

  it.each([{ branch: 'main' }, { commit: first }])(
    'identifies a host Git provider that violates another plugin’s peer range (%o)',
    async (selector) => {
      const resolver = new Resolver(fixture({}, ['1.0.0'], { widget: '^1.4.0' }));
      const subdirectory = 'Plugins/Widget';
      const manifest = project({ widget: { git: url, subdirectory, ...selector }, other: '*' });
      acquire.mockResolvedValue(snapshot('2.0.0'));
      const result = await resolver.resolve(manifest);
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: 'GIT_VERSION_CONFLICT',
            data: {
              packageName: 'widget',
              url,
              subdirectory,
              ...selector,
              commit: first,
              version: '2.0.0',
              ranges: ['^1.4.0'],
              peers: [{ consumer: 'other', range: '^1.4.0' }],
            },
          },
        ],
      });
      const [diagnostic] = result.diagnostics;
      expect(diagnostic.data).not.toHaveProperty('registry');
      expect(diagnostic.message).toMatch(/Git/i);
      expect(diagnostic.message).toContain('2.0.0');
      expect(diagnostic.message).toContain('^1.4.0');
      expect(diagnostic.message).not.toMatch(/registry/i);

      acquire.mockResolvedValue(snapshot('1.5.0'));
      const lock = graphLock(await resolver.resolve(manifest));
      expect(lock.packages[widget]).toMatchObject({ version: '1.5.0', git: { url, subdirectory, commit: first } });
    },
  );

  it('reports a changed Git declaration before fetching and preserves real acquisition failures', async () => {
    const resolver = new Resolver(fixture());
    const original = project({ widget: { git: url, branch: 'main' } });
    const previousLockfile = graphLock(await resolver.resolve(original));
    const options = { frozen: true, previousLockfile };
    acquire.mockClear();
    const changed = project({ widget: { git: url, branch: 'next' } });
    expect(await resolver.resolve(changed, options)).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LOCKFILE_SOURCE_MISMATCH',
          data: {
            packageName: 'widget',
            locked: { kind: 'git', url, branch: 'main', commit: first },
            requested: { kind: 'git', url, branch: 'next' },
          },
        },
      ],
    });
    expect(acquire).not.toHaveBeenCalled();
    acquire.mockRejectedValue(new Error('checkout unavailable'));
    expect(await resolver.resolve(original, options)).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'GIT_SOURCE_FAILED', message: expect.stringContaining('checkout unavailable') }],
    });
    expect(acquire).toHaveBeenCalledOnce();
  });

  it('identifies HEAD, explicit pins and Git dependency registry changes even at the same commit', async () => {
    const resolver = new Resolver(fixture());
    const head = project({ widget: { git: url } });
    const previousLockfile = graphLock(await resolver.resolve(head));
    const options = { previousLockfile, frozen: true };
    acquire.mockClear();
    const pin = project({ widget: { git: url, commit: first } });
    expect(await resolver.resolve(pin, options)).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LOCKFILE_SOURCE_MISMATCH',
          message: expect.stringContaining('HEAD'),
          data: {
            locked: { kind: 'git', selectors: ['HEAD'], commit: first },
            requested: { kind: 'git', commit: first },
          },
        },
      ],
    });
    expect(await resolver.resolve(head, { ...options, gitDefaultRegistry: 'studio' })).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LOCKFILE_SOURCE_MISMATCH',
          data: {
            locked: { registryContext: 'default' },
            requested: { registryContext: 'studio' },
          },
        },
      ],
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('ignores inherited properties when explaining a missing Git lock entry', async () => {
    const previousLockfile = LockfileSchema.parse({ lockfileVersion: 1, packages: {} });
    const manifest = project({ constructor: { git: url } });
    expect(await new Resolver(fixture()).resolve(manifest, { previousLockfile, frozen: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'LOCKFILE_PACKAGE_MISSING', data: { packageName: 'constructor' } }],
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('locks equivalent selectors and detects branch divergence on update', async () => {
    const resolver = new Resolver(fixture({ widget: { git: url, commit: first } }));
    const manifest = project({ widget: { git: url, branch: 'main' }, other: '*' });
    const previousLockfile = graphLock(await resolver.resolve(manifest));
    expect(previousLockfile.packages[widget].gitSelectors).toEqual(['branch:main', 'commit:' + first]);
    acquire.mockClear();
    expect(graphLock(await resolver.resolve(manifest, { previousLockfile, frozen: true }))).toEqual(previousLockfile);
    expect(acquire.mock.calls.every(([request]) => request.commit === first)).toBe(true);
    acquire.mockImplementation(async (request) => snapshot('1.2.3', request.commit ?? second));
    expect(await resolver.resolve(manifest, { previousLockfile, updateTargets: [] })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'SOURCE_COLLISION' }],
    });
  });

  it('keeps source and semver constraints distinct when binding plugin peers', async () => {
    const resolver = new Resolver(fixture());
    const root = (peer: unknown) =>
      ManifestSchema.parse({
        kind: 'project',
        name: 'game',
        version: '1.0.0',
        dependencies: { widget: { git: url, branch: 'main' } },
        peerDependencies: { widget: peer },
      });
    const compatible = graphLock(await resolver.resolve(root('^1')));
    expect(compatible.packages[widget].git?.commit).toBe(first);
    expect((await resolver.resolve(root('^2'))).ok).toBe(false);
    expect(await resolver.resolve(root({ version: '^1', registry: 'team' }))).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'SOURCE_COLLISION' }],
    });
    acquire.mockResolvedValue(snapshot());
    const plain = await resolver.resolve(root('*'));
    expect(plain).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'GIT_VERSION_CONFLICT',
          data: { packageName: 'widget', url, branch: 'main', commit: first, ranges: ['*'] },
        },
      ],
    });
    expect(plain.diagnostics[0].data).not.toHaveProperty('version');
    expect(plain.diagnostics[0].message).not.toMatch(/0\.0\.0|registry/i);
  });

  it('locks the resolved revision and reuses it, while an explicit update follows the branch', async () => {
    const resolver = new Resolver(fixture());
    const manifest = project({ widget: { git: url, branch: 'main', subdirectory: 'Plugins/Widget' } });
    const initial = graphLock(await resolver.resolve(manifest));
    expect(initial.lockfileVersion).toBe(1);
    expect(initial.packages[widget].git).toMatchObject({
      url,
      branch: 'main',
      subdirectory: 'Plugins/Widget',
      commit: first,
    });
    acquire.mockClear();
    graphLock(await resolver.resolve(manifest, { previousLockfile: initial }));
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ commit: first }),
      expect.objectContaining({ expectedIntegrity: hash }),
    );
    acquire.mockReset();
    acquire.mockResolvedValue(snapshot('1.2.3', second));
    const updated = graphLock(
      await resolver.resolve(manifest, { previousLockfile: initial, updateTargets: ['widget'] }),
    );
    expect(updated.packages[widget].git?.commit).toBe(second);
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ branch: 'main', commit: undefined }), {
      kind: 'auto',
      expectedIntegrity: undefined,
    });
  });

  it('pins a Git entry from a named catalog even without member patterns', async () => {
    const declaration = { git: url, branch: 'next', subdirectory: 'Plugins/Widget' };
    const manifest = ManifestSchema.parse({
      ...project({}),
      dependencies: { widget: 'catalog:preview' },
      catalogs: { preview: { widget: declaration } },
    });
    const resolver = new Resolver(fixture());
    const lock = graphLock(await resolver.resolve(manifest));
    expect(lock.lockfileVersion).toBe(5);
    expect(lock.workspaces?.catalogs.preview?.widget).toEqual({ declaration, version: '1.2.3' });
    expect(lock.packages[widget].git).toMatchObject({ commit: first, branch: 'next' });
    acquire.mockClear();
    graphLock(await resolver.resolve(manifest, { previousLockfile: lock, frozen: true }));
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ commit: first }),
      expect.objectContaining({ expectedIntegrity: hash }),
    );
  });

  it('writes Git declarations without a registry version and locks the source in version 1', async () => {
    const manifest = project({ widget: { git: url } });
    const serialized = JSON.parse(new ManifestWriter().serialize(manifest));
    // The old declaration accepted a range string or an object with `version`.
    const oldDependencyAccepted =
      VersionRangeSchema.safeParse(serialized.dependencies.widget).success ||
      VersionRangeSchema.safeParse(serialized.dependencies.widget?.version).success;
    expect(oldDependencyAccepted).toBe(false);
    const lock = graphLock(await new Resolver(fixture()).resolve(manifest));
    expect(lock.lockfileVersion).toBe(1);
    expect(lock.packages[widget].git).toMatchObject({ url, commit: first });
    expect(LockfileSchema.safeParse({ ...lock, lockfileVersion: 2 }).success).toBe(false);
  });

  it('rejects conflicting sources without a project override and warns about incompatible Git overrides', async () => {
    const resolver = new Resolver(fixture({ widget: '^1.0.0' }));
    const declaration = { git: url };
    const collision = await resolver.resolve(project({ widget: declaration, other: '*' }));
    expect(collision.ok).toBe(false);
    expect(collision.diagnostics.map((d) => d.code)).toContain('SOURCE_COLLISION');
    const manifest = project({ other: '*' }, { widget: declaration });
    graphLock(
      await resolver.resolve(manifest, { overrides: manifest.kind === 'project' ? manifest.overrides : undefined }),
    );
    acquire.mockResolvedValue(snapshot('2.0.0'));
    const incompatible = await resolver.resolve(manifest, {
      overrides: manifest.kind === 'project' ? manifest.overrides : undefined,
    });
    expect(incompatible.ok).toBe(true);
    expect(incompatible.diagnostics).toMatchObject([
      {
        code: 'OVERRIDE_RANGE_MISMATCH',
        level: 'warning',
        data: { consumer: 'other@1.0.0', range: '^1.0.0', version: '2.0.0' },
      },
    ]);
  });

  it('warns for each incompatible root range when a versioned Git override selects the source', async () => {
    const manifest = ManifestSchema.parse({
      kind: 'project',
      name: 'game',
      version: '1.0.0',
      dependencies: { widget: '^1.0.0' },
      peerDependencies: { widget: '>=1.1.0 <1.3.0' },
      overrides: { widget: { git: url } },
    });
    const options = { overrides: manifest.kind === 'project' ? manifest.overrides : undefined };
    const resolver = new Resolver(fixture());
    graphLock(await resolver.resolve(manifest, options));
    acquire.mockResolvedValue(snapshot('1.3.0'));
    const one = await resolver.resolve(manifest, options);
    expect(one.ok).toBe(true);
    expect(one.diagnostics).toMatchObject([{ code: 'OVERRIDE_RANGE_MISMATCH', data: { range: '>=1.1.0 <1.3.0' } }]);
    acquire.mockResolvedValue(snapshot('2.0.0'));
    const both = await resolver.resolve(manifest, options);
    expect(both.ok).toBe(true);
    expect(both.diagnostics.map((item) => item.code)).toEqual(['OVERRIDE_RANGE_MISMATCH', 'OVERRIDE_RANGE_MISMATCH']);
    acquire.mockResolvedValue(snapshot());
    expect((await resolver.resolve(manifest, options)).ok).toBe(false);
  });

  it('matches a Git source by its declared version and reuses the replacement commit when frozen', async () => {
    const resolver = new Resolver(fixture());
    const replacement = 'https://example.test/fork.git';
    const manifest = project(
      { widget: { git: url, branch: 'main' } },
      {
        'widget@^1': { git: replacement, branch: 'stable' },
        'widget@^2': '4.0.0',
      },
    );
    acquire.mockResolvedValueOnce(snapshot('1.2.3')).mockResolvedValue(snapshot('2.1.0', second));
    const previousLockfile = graphLock(await resolver.resolve(manifest));
    expect(previousLockfile.packages[widget]).toMatchObject({
      override: 'widget@^1',
      version: '2.1.0',
      git: { url: replacement, branch: 'stable', commit: second },
    });
    acquire.mockClear();
    expect(graphLock(await resolver.resolve(manifest, { previousLockfile, frozen: true }))).toEqual(previousLockfile);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: replacement, commit: second }),
      expect.objectContaining({ expectedIntegrity: hash }),
    );
  });

  it('uses a single project registry context for Git overrides across multiple originating registries', async () => {
    const makeParent = (name: string, range: string) =>
      PackageRegistryManifestSchema.parse({
        name,
        packageSource: { type: 'git', url },
        versions: {
          '1.0.0': {
            private: false,
            meta: { publishedAt: 1 },
            releaseFiles: { package: { url: 'https://example.test/a.tgz', integrity: { hash, size: 1 } } },
            dependencies: { widget: range },
          },
        },
      });
    const packages = { alpha: makeParent('alpha', '^1.0.0'), beta: makeParent('beta', '>=1.1.0 <1.3.0') };
    const core = {
      getOrCreateRegistry: () =>
        ok({
          getPackageManifest: async (name: keyof typeof packages) =>
            Object.hasOwn(packages, name)
              ? ok(packages[name])
              : fail([createPackageNotFoundDiagnostic(name, 'default')]),
        }),
    } as unknown as RegistryCore;
    const manifest = project(
      { alpha: { version: '*', registry: 'one' }, beta: { version: '*', registry: 'two' } },
      { widget: { git: url } },
    );
    const options = {
      gitDefaultRegistry: 'studio',
      overrides: manifest.kind === 'project' ? manifest.overrides : undefined,
    };
    const lock = graphLock(await new Resolver(core).resolve(manifest, options));
    expect(lock.packages[widget].registry).toBe('studio');
    acquire.mockResolvedValue(snapshot('1.3.0'));
    const result = await new Resolver(core).resolve(manifest, options);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toMatchObject([{ code: 'OVERRIDE_RANGE_MISMATCH', data: { consumer: 'beta@1.0.0' } }]);
  });

  it('allows a plain Git plugin as a leaf but never treats it as satisfying semver', async () => {
    acquire.mockResolvedValue(snapshot());
    const resolver = new Resolver(fixture({ widget: '*' }));
    const direct = graphLock(await resolver.resolve(project({ widget: { git: url } })));
    expect(direct.packages[widget].git?.plain).toBe(true);
    const manifest = project({ other: '*' }, { widget: { git: url } });
    const incompatible = await resolver.resolve(manifest, {
      overrides: manifest.kind === 'project' ? manifest.overrides : undefined,
    });
    expect(incompatible.ok).toBe(false);
  });

  it('resolves a Git plugin’s unqualified registry dependency using its originating registry', async () => {
    acquire.mockResolvedValue({
      ...snapshot('1.2.3'),
      manifest: ManifestSchema.parse({
        kind: 'plugin',
        name: 'widget',
        version: '1.2.3',
        dependencies: { other: '^1.0.0' },
      }),
    });
    const result = await new Resolver(fixture()).resolve(project({ widget: { git: url } }));
    const lock = graphLock(result);
    expect(lock.packages[PackageNameSchema.parse('other')].registry).toBe('default');
  });

  it('uses the configured registry for root Git children during normal and frozen resolution', async () => {
    acquire.mockResolvedValue({
      ...snapshot('1.2.3'),
      manifest: ManifestSchema.parse({
        kind: 'plugin',
        name: 'widget',
        version: '1.2.3',
        dependencies: { other: '^1.0.0' },
      }),
    });
    const directory = await mkdtemp(join(tmpdir(), 'uapkg-git-default-'));
    const config = {
      get: (key: string) => (key === 'registry' ? 'studio' : undefined),
      getDiagnostics: () => [],
    } as unknown as InstanceType<typeof ConfigInstance>;
    try {
      const pm = new PackageManifest({ manifestRoot: directory, registryCore: fixture(), configInstance: config });
      const result = await pm.installWithReport({ stagedManifest: project({ widget: { git: url } }) });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (!result.ok) throw new Error('resolution failed');
      expect(result.value.lockfile.packages[widget].registry).toBe('studio');
      expect(result.value.lockfile.packages[PackageNameSchema.parse('other')].registry).toBe('studio');
      const savedLock = JSON.parse(await readFile(join(directory, 'uapkg.lock'), 'utf8'));
      expect(savedLock.lockfileVersion).toBe(1);
      expect(savedLock.packages.widget.git).toMatchObject({ url, commit: first });
      const frozen = await pm.installWithReport({ frozen: true });
      expect(frozen.ok, JSON.stringify(frozen.diagnostics)).toBe(true);
      expect((await pm.validateLockfileSync(result.value.lockfile)).ok).toBe(true);
      const ordinary = graphLock(
        await new Resolver(fixture()).resolve(project({ other: '*' }), { gitDefaultRegistry: 'studio' }),
      );
      expect(result.value.lockfile.lockfileVersion).toBe(1);
      expect(ordinary.lockfileVersion).toBe(1);
      expect(ordinary.packages[PackageNameSchema.parse('other')].registry).toBe('default');
      await writeFile(join(directory, 'uapkg.lock'), JSON.stringify({ ...savedLock, lockfileVersion: 2 }));
      expect((await pm.readLockfile()).ok).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('inherits an originating private registry through Git to unqualified children', async () => {
    acquire.mockResolvedValue({
      ...snapshot('1.2.3'),
      manifest: ManifestSchema.parse({
        kind: 'plugin',
        name: 'widget',
        version: '1.2.3',
        dependencies: { other: '^1.0.0' },
      }),
    });
    const parent = PackageRegistryManifestSchema.parse({
      name: 'parent',
      packageSource: { type: 'git', url },
      versions: {
        '1.0.0': {
          private: false,
          meta: { publishedAt: 1 },
          releaseFiles: { package: { url: 'https://example.test/a.tgz', integrity: { hash, size: 1 } } },
          dependencies: { widget: { git: url } },
        },
      },
    });
    const base = fixture();
    const core = {
      getOrCreateRegistry: (alias: string) => {
        const previous = base.getOrCreateRegistry(alias);
        if (!previous.ok) return previous;
        return ok({
          getPackageManifest: (name: string) =>
            name === 'parent' ? Promise.resolve(ok(parent)) : previous.value.getPackageManifest(name, alias),
        });
      },
    } as unknown as RegistryCore;
    const lock = graphLock(
      await new Resolver(core).resolve(project({ parent: { version: '*', registry: 'private' } }), {
        gitDefaultRegistry: 'studio',
      }),
    );
    expect(lock.packages[widget].registry).toBe('private');
    expect(lock.packages[PackageNameSchema.parse('other')].registry).toBe('private');
  });

  it('checks frozen Git graphs and descriptor claims against the pinned snapshot', async () => {
    const core = fixture();
    const resolver = new Resolver(core);
    const manifest = project({ widget: { git: url } });
    const lock = graphLock(await resolver.resolve(manifest));
    const altered = LockfileSchema.parse({
      ...lock,
      packages: {
        ...lock.packages,
        widget: {
          ...lock.packages[widget],
          dependencies: { injected: '1.0.0' },
          git: { ...lock.packages[widget].git, descriptor: 'Wrong' },
        },
      },
    });
    const issues = await new LockfileSyncValidator(core, resolver).collectIssues(manifest, altered);
    expect(issues.some((issue) => issue.code === 'LOCKFILE_PACKAGE_MISMATCH')).toBe(true);
    expect(acquire).toHaveBeenLastCalledWith(
      expect.objectContaining({ commit: first }),
      expect.objectContaining({ expectedIntegrity: hash }),
    );
  });
});

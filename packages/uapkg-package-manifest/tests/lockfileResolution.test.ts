import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { createPackageNotFoundDiagnostic, createRegistryUnreachableDiagnostic, fail, ok } from '@uapkg/diagnostics';
import { LockfileSchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { PackageManifest } from '../src/core/PackageManifest.ts';
import { LockfileDiffer } from '../src/core/LockfileDiffer.ts';
import { LockfileSyncValidator } from '../src/core/LockfileSyncValidator.ts';
import { frozenMismatch } from '../src/resolver/DependencyDiagnostics.ts';
import { Resolver } from '../src/resolver/Resolver.ts';
import { LockfileSyncIssueWriter } from '../src/io/LockfileSyncIssueWriter.ts';
import { patchBase, patchHash, serializePluginPatch } from '../src/patch/PluginPatch.ts';
import { omitFailedPatchPins, resolveProjectPatchLock } from '../src/patch/ProjectPatchLock.ts';

const now = 1_800_000_000;
const hash = `sha256:${'b'.repeat(64)}`;
const gitTree = 'a'.repeat(40);
const project = { kind: 'project', name: 'game', version: '0.0.1', dependencies: { mesh: '^1.0.0' } };
const lock = {
  lockfileVersion: 1,
  packages: { mesh: { registry: 'default', version: '1.0.1', integrity: hash, gitTree } },
};

function unreachable(initialized: boolean) {
  return createRegistryUnreachableDiagnostic({
    registryName: 'default',
    url: 'git://example.test/plugins',
    cause: 'Git command failed (exit 128).',
    initialized,
  });
}

function published(seconds: number) {
  return {
    gitTree,
    private: false,
    meta: { publishedAt: seconds },
    releaseFiles: { package: { url: 'https://example.test/mesh.tgz', integrity: { hash, size: 10 } } },
  };
}

describe('lockfile resolution through PackageManifest', () => {
  let sandbox: string;
  let directory: string;
  let profile: string;
  let pm: PackageManifest;
  let available: Set<string>;
  let offline: 'cold' | 'cached' | undefined;
  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'uapkg-lock-resolution-'));
    directory = join(sandbox, 'game');
    profile = join(sandbox, 'profile');
    await fs.mkdir(directory);
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, profile);
    available = new Set(['mesh']);
    offline = undefined;
    const registry = {
      id: 'c'.repeat(64),
      getPackageManifest: async (name: string) => {
        if (offline === 'cold') return fail([unreachable(false)]);
        if (!available.has(name)) return fail([createPackageNotFoundDiagnostic(name, 'default')]);
        return ok(
          {
            name,
            versions: { '1.0.0': published(123), '1.0.1': published(now - 1800), '1.0.2': published(now - 900) },
          },
          offline === 'cached' ? [unreachable(true)] : [],
        );
      },
    };
    pm = new PackageManifest({
      manifestRoot: directory,
      registryCore: { getOrCreateRegistry: () => ok(registry) } as unknown as RegistryCore,
    });
    await writeFile(join(directory, 'uapkg.json'), JSON.stringify(project));
    await writeFile(join(directory, 'uapkg.lock'), JSON.stringify(lock));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  });

  it.each([false, true])(
    'writes a complete lock only after the missing package becomes available (existing lock: %s)',
    async (hasLock) => {
      const lockPath = join(directory, 'uapkg.lock');
      if (!hasLock) await rm(lockPath);
      await writeFile(
        join(directory, 'uapkg.json'),
        JSON.stringify({ ...project, dependencies: { ...project.dependencies, terrain: '^1.0.0' } }),
      );

      const options = { nowMs: now * 1000 };
      expect(await pm.install(options)).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'PACKAGE_NOT_FOUND', data: { packageName: 'terrain' } }],
      });
      if (hasLock) expect(await readFile(lockPath, 'utf8')).toBe(JSON.stringify(lock));
      else await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });

      available.add('terrain');
      expect(await pm.install(options)).toMatchObject({ ok: true, diagnostics: [] });
      expect(Object.keys(JSON.parse(await readFile(lockPath, 'utf8')).packages).sort()).toEqual(['mesh', 'terrain']);
    },
  );

  it.each([
    ['missing', undefined, 'LOCKFILE_PACKAGE_MISSING'],
    ['registry', {}, 'LOCKFILE_SOURCE_MISMATCH'],
    ['Git', { git: { url: 'https://example.test/mesh.git', commit: gitTree } }, 'LOCKFILE_SOURCE_MISMATCH'],
    ['moved', { local: '../old' }, 'LOCKFILE_SOURCE_MISMATCH'],
    ['new version', { local: '../mesh', version: '1.0.0' }, 'LOCKFILE_VERSION_MISMATCH'],
    ['descriptor', { local: '../mesh' }, 'LOCKFILE_INTEGRITY_MISMATCH'],
  ] as const)('reports one frozen local pin issue for %s and preserves the lock', async (_, prior, code) => {
    const folder = join(sandbox, 'mesh');
    await fs.mkdir(folder);
    await writeFile(join(folder, 'Mesh.uplugin'), '{}');
    await writeFile(join(folder, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name: 'mesh', version: '1.0.1' }));
    await writeFile(
      join(directory, 'uapkg.json'),
      JSON.stringify({ ...project, dependencies: { mesh: 'local:../mesh' } }),
    );
    const packages = prior ? { mesh: { registry: 'default', version: '1.0.1', integrity: hash, ...prior } } : {};
    const text = JSON.stringify({ lockfileVersion: prior && 'local' in prior ? 4 : 1, packages });
    const path = join(directory, 'uapkg.lock');
    await writeFile(path, text);
    const result = await pm.install({ frozen: true });
    const [error] = result.diagnostics;
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(error.code).toBe('LOCKFILE_OUT_OF_SYNC');
    if (error.code !== 'LOCKFILE_OUT_OF_SYNC') return;
    expect(error.data.issues).toMatchObject([{ code, packageName: 'mesh' }]);
    const [issue] = error.data.issues;
    if (code !== 'LOCKFILE_INTEGRITY_MISMATCH') {
      expect(issue.requested).toEqual({ kind: 'local', path: '../mesh', version: '1.0.1' });
      if (prior) expect(issue.locked?.version).toBe('version' in prior ? prior.version : '1.0.1');
      else expect(issue).not.toHaveProperty('locked');
    }
    const report = await readFile(error.data.logFilePath!, 'utf8');
    expect(report).toContain(issue.message);
    expect(report).not.toMatch(/VERSION_NOT_FOUND|LOCKFILE_EXPECTED_/);
    expect(await readFile(path, 'utf8')).toBe(text);
  });

  it('refuses a cold frozen install without a lock report and accepts the same lock after recovery', async () => {
    const writer = vi.spyOn(LockfileSyncIssueWriter.prototype, 'write');
    const original = unreachable(false);
    offline = 'cold';
    const result = await pm.install({ frozen: true });
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ ...original, hint: expect.stringContaining('uapkg install --frozen') }],
    });
    expect(result.diagnostics[0].hint).toContain(original.hint);
    expect(writer).not.toHaveBeenCalled();
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    offline = undefined;
    expect(await pm.install({ frozen: true })).toMatchObject({ ok: true, diagnostics: [] });
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
  });

  it('keeps frozen registry warnings unchanged when cached metadata verifies the lock', async () => {
    offline = 'cached';
    expect(await pm.install({ frozen: true })).toMatchObject({ ok: true, diagnostics: [unreachable(true)] });
  });

  it('exposes blocked validation even without a diagnostic bag', async () => {
    const registry = { id: 'c'.repeat(64), getPackageManifest: async () => fail([unreachable(false)]) };
    const core = { getOrCreateRegistry: () => ok(registry) } as unknown as RegistryCore;
    const validator = new LockfileSyncValidator(core);
    expect(await validator.collectIssues(ManifestSchema.parse(project), LockfileSchema.parse(lock))).toMatchObject([
      { severity: 'error', code: 'REGISTRY_UNREACHABLE' },
    ]);
  });

  it('keeps independently proven mismatches in the report when registry access also failed', async () => {
    const pin = frozenMismatch(
      'terrain',
      undefined,
      { kind: 'registry', registry: 'default', ranges: ['1'] },
      'version',
    );
    vi.spyOn(Resolver.prototype, 'resolve').mockResolvedValueOnce(fail([unreachable(false), pin]));
    const result = await pm.validateLockfileSync(LockfileSchema.parse(lock));
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        { code: 'REGISTRY_UNREACHABLE' },
        {
          code: 'LOCKFILE_OUT_OF_SYNC',
          data: { totalIssues: 1, issues: [{ packageName: 'terrain', code: 'LOCKFILE_PACKAGE_MISSING' }] },
        },
      ],
    });
    const report = result.diagnostics[1];
    if (report.code !== 'LOCKFILE_OUT_OF_SYNC') throw new Error(report.message);
    expect(await readFile(report.data.logFilePath!, 'utf8')).not.toContain('REGISTRY_UNREACHABLE');
  });

  it('distinguishes a stale registry pin from an unsatisfiable registry range', async () => {
    const request = async (mesh: string) => {
      await writeFile(join(directory, 'uapkg.json'), JSON.stringify({ ...project, dependencies: { mesh } }));
      return pm.install({ frozen: true });
    };
    expect(await request('1.0.0')).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LOCKFILE_OUT_OF_SYNC',
          data: {
            issues: [
              {
                code: 'LOCKFILE_VERSION_MISMATCH',
                locked: { kind: 'registry', version: '1.0.1' },
                requested: { kind: 'registry', ranges: ['1.0.0'] },
              },
            ],
          },
        },
      ],
    });
    expect((await request('^2')).diagnostics[0].code).toBe('VERSION_NOT_FOUND');
  });

  it('reports switching from Git to the registry even when the locked version is available', async () => {
    const mesh = {
      registry: 'default',
      version: '1.0.1',
      integrity: hash,
      git: { url: 'https://example.test/mesh.git', commit: gitTree },
    };
    await writeFile(join(directory, 'uapkg.lock'), JSON.stringify({ ...lock, packages: { mesh } }));
    expect(await pm.install({ frozen: true })).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LOCKFILE_OUT_OF_SYNC',
          data: {
            issues: [
              {
                code: 'LOCKFILE_SOURCE_MISMATCH',
                locked: { kind: 'git', commit: gitTree },
                requested: { kind: 'registry', registry: 'default' },
              },
            ],
          },
        },
      ],
    });
  });

  it('reports the saved profile log, or every sync issue when logging fails', async () => {
    const extras = ['extra-a', 'extra-b', 'extra-c', 'extra-d'];
    const packages = { ...lock.packages, ...Object.fromEntries(extras.map((name) => [name, lock.packages.mesh])) };
    await writeFile(join(directory, 'uapkg.lock'), JSON.stringify({ ...lock, packages }));
    const result = await pm.install({ frozen: true });
    const sync = result.diagnostics.find((item) => item.code === 'LOCKFILE_OUT_OF_SYNC');
    expect(result.ok).toBe(false);
    expect(sync?.data).toMatchObject({ totalIssues: 4, additionalIssues: 1 });
    const logPath = sync!.data.logFilePath!;
    expect(dirname(logPath)).toBe(join(profile, 'logs'));
    expect(sync!.message).toContain(logPath);
    const log = await readFile(logPath, 'utf8');
    expect(log).toContain(join(directory, 'uapkg.lock'));
    for (const name of extras) expect(log).toContain(name);
    expect(await readdir(directory)).toEqual(['uapkg.json', 'uapkg.lock']);

    const blocked = join(sandbox, 'file-instead-of-profile');
    await writeFile(blocked, 'occupied');
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, blocked);
    const failed = await pm.install({ frozen: true });
    const inline = failed.diagnostics.find((item) => item.code === 'LOCKFILE_OUT_OF_SYNC');
    expect(failed.diagnostics.some((item) => item.code === 'MANIFEST_WRITE_ERROR')).toBe(true);
    expect(inline?.data).toMatchObject({ totalIssues: 4, additionalIssues: 0 });
    expect(inline!.data.logFilePath).toBeUndefined();
    expect(inline!.message).toContain('could not be saved');
    for (const name of extras) expect(inline!.message).toContain(name);
  });

  it('keeps 100 reports across concurrent project writes and a clock rollback', async () => {
    const writer = new LockfileSyncIssueWriter();
    const issues = [{ severity: 'error' as const, code: 'EXTRA', message: 'Extra package' }];
    const logs = join(profile, 'logs');
    await fs.mkdir(logs, { recursive: true });
    const prior = Array.from({ length: 102 }, (_, i) => {
      const timestamp = new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString().replaceAll(':', '-');
      return `lockfile-sync-${timestamp}-00000000-0000-4000-8000-000000000000.log`;
    });
    await Promise.all(prior.map((name) => writeFile(join(logs, name), '')));
    const unrelated = 'lockfile-sync-notes.log';
    await writeFile(join(logs, unrelated), 'keep');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      const recent = await Promise.all(
        ['game-a', 'game-b', 'game-c'].map(async (name) => {
          const report = await writer.write(join(sandbox, name), issues);
          if (!report.ok) throw new Error(JSON.stringify(report.diagnostics));
          return basename(report.value);
        }),
      );
      expect(new Set(recent).size).toBe(3);
      expect((await readdir(logs)).sort()).toEqual([...prior.slice(-97), ...recent, unrelated].sort());

      vi.setSystemTime(Date.UTC(2024, 0, 1));
      const rollback = await writer.write(directory, issues);
      if (!rollback.ok) throw new Error(JSON.stringify(rollback.diagnostics));
      expect(await readFile(rollback.value, 'utf8')).toContain('Extra package');
      expect((await readdir(logs)).sort()).toEqual(
        [...prior.slice(-96), ...recent, basename(rollback.value), unrelated].sort(),
      );
      expect(await readFile(join(logs, unrelated), 'utf8')).toBe('keep');
    } finally {
      vi.useRealTimers();
    }
  });

  it('locks a patch against its verified base and refuses frozen patch drift before writing metadata', async () => {
    const path = 'mesh.patch';
    const key = 'mesh@1.0.1';
    const canonicalEntry = Object.values(LockfileSchema.parse(lock).packages)[0];
    const base = patchBase('mesh', canonicalEntry, 'c'.repeat(64));
    const patch = serializePluginPatch(base, [
      { path: 'Content/blob.bin', before: null, after: patchHash('abc'), binary: true, body: 'YWJj\n' },
    ]);
    await writeFile(join(directory, path), patch);
    await writeFile(
      join(directory, 'uapkg.json'),
      JSON.stringify({ ...project, patchedDependencies: { [key]: path } }),
    );

    expect((await pm.install({ frozen: true })).ok).toBe(false);
    const installation = await pm.installWithReport({ deferGitWrites: true, nowMs: now * 1000 });
    expect(installation.ok, JSON.stringify(installation.diagnostics)).toBe(true);
    if (!installation.ok) return;
    expect(installation.value.lockfile).toMatchObject({
      lockfileVersion: 3,
      packages: {
        mesh: {
          ...canonicalEntry,
          patch: {
            path,
            digest: patchHash(patch),
            binaryDigests: { 'Content/blob.bin': patchHash('abc') },
            registryId: base.registryId,
          },
        },
      },
    });
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    expect((await installation.value.commitFiles?.())?.ok).toBe(true);
    expect((await pm.install({ frozen: true })).ok).toBe(true);
    const locked = await readFile(join(directory, 'uapkg.lock'), 'utf8');
    await writeFile(join(directory, path), serializePluginPatch(base, []));
    expect((await pm.install({ frozen: true })).ok).toBe(false);
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(locked);
    expect(await pm.install()).toMatchObject({
      ok: true,
      value: {
        packages: { mesh: { patch: { digest: patchHash(serializePluginPatch(base, [])), binaryDigests: {} } } },
      },
    });
    expect((await pm.install({ frozen: true })).ok).toBe(true);
    await writeFile(join(directory, path), patch);
    const upgrade = () => pm.install({ updateTargets: [], ignoreReleaseAge: true });
    const unlinked = await upgrade();
    expect(unlinked).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'PROJECT_PATCH_INVALID',
          message: expect.stringContaining(
            'To keep using this patch, select mesh@1.0.1 in uapkg.json. To use mesh@1.0.2, run "uapkg patch remove mesh" and retry.',
          ),
          hint: expect.stringContaining('--allow-unused-patches'),
        },
      ],
    });
    expect(unlinked.diagnostics[0].message).not.toContain('uapkg unlink');
    await writeFile(
      join(directory, 'uapkg.json'),
      JSON.stringify({ ...project, patchedDependencies: { [key]: path }, overrides: { mesh: { link: '../Mesh' } } }),
    );
    expect((await upgrade()).diagnostics[0].message).toBe(unlinked.diagnostics[0].message);
    await writeFile(
      join(directory, 'uapkg.json'),
      JSON.stringify({ ...project, dependencies: {}, patchedDependencies: { [key]: path } }),
    );
    expect(await pm.install()).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'PROJECT_PATCH_INVALID',
          message: expect.stringContaining('Add it to uapkg.json or run "uapkg patch remove mesh"'),
          hint: expect.stringContaining('--allow-unused-patches'),
        },
      ],
    });
    await writeFile(join(directory, 'uapkg.json'), JSON.stringify(project));
    expect((await pm.install({ frozen: true })).ok).toBe(false);
    const removed = await pm.install();
    expect(removed.ok && removed.value).toEqual(lock);
  });

  it.each([true, false])(
    'keeps only matching patches regardless of declaration order (stale first: %s)',
    async (staleFirst) => {
      const base = patchBase('mesh', Object.values(LockfileSchema.parse(lock).packages)[0], 'c'.repeat(64));
      const current = ['mesh@1.0.1', 'current.patch'];
      const stale = ['mesh@1.0.0', 'old.patch'];
      const patches = Object.fromEntries(staleFirst ? [stale, current] : [current, stale]);
      await writeFile(join(directory, 'current.patch'), serializePluginPatch(base, []));
      await writeFile(join(directory, 'old.patch'), serializePluginPatch({ ...base, version: '1.0.0' }, []));
      await writeFile(join(directory, 'uapkg.json'), JSON.stringify({ ...project, patchedDependencies: patches }));
      expect((await pm.install()).ok).toBe(false);
      const relaxed = await pm.install({ allowUnusedPatches: true });
      expect(relaxed).toMatchObject({
        ok: true,
        value: { lockfileVersion: 3, packages: { mesh: { patch: { path: 'current.patch' } } } },
        diagnostics: [
          {
            code: 'PROJECT_PATCH_UNUSED',
            level: 'warning',
            data: { selector: 'mesh@1.0.0', path: 'old.patch', resolvedTarget: 'mesh@1.0.1' },
          },
        ],
      });
      const frozen = await pm.install({ frozen: true });
      expect(frozen.ok).toBe(false);
      expect(frozen.diagnostics[0].hint).toBeUndefined();
    },
  );

  it('warns on a removed patch target and verifies the unused patch file before allowing it', async () => {
    const base = patchBase('removed', Object.values(LockfileSchema.parse(lock).packages)[0], 'c'.repeat(64));
    const projectText = JSON.stringify({ ...project, patchedDependencies: { 'removed@1.0.1': 'removed.patch' } });
    await writeFile(join(directory, 'uapkg.json'), projectText);
    expect(await pm.install({ allowUnusedPatches: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'PROJECT_PATCH_INVALID', message: expect.stringContaining('is missing') }],
    });
    await writeFile(join(directory, 'removed.patch'), serializePluginPatch({ ...base, version: '1.1.0' }, []));
    expect(await pm.install({ allowUnusedPatches: true })).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'PROJECT_PATCH_INVALID', message: expect.stringContaining('removed@1.1.0') }],
    });
    await writeFile(join(directory, 'removed.patch'), serializePluginPatch(base, []));
    expect(await pm.install({ allowUnusedPatches: true })).toMatchObject({
      ok: true,
      value: lock,
      diagnostics: [
        { code: 'PROJECT_PATCH_UNUSED', level: 'warning', data: { selector: 'removed@1.0.1', path: 'removed.patch' } },
      ],
    });
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(projectText);
  });

  it.each([{ allowUnusedPatches: true }, { ignorePatchFailures: true }])(
    'rejects patch relaxations with frozen installs',
    async (relaxed) => {
      expect(await pm.installWithReport({ ...relaxed, frozen: true })).toMatchObject({
        ok: false,
        diagnostics: [{ code: 'PROJECT_PATCH_FLAGS_FROZEN' }],
      });
      expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    },
  );

  it('drops a failed shard patch by source identity without dropping another version', () => {
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    const shard = { ...lock.packages.mesh, name: 'common' };
    const patch = { path: 'common.patch', digest: hash, registryId: 'c'.repeat(64), binaryDigests: {} };
    const planned = LockfileSchema.parse({
      lockfileVersion: 4,
      packages: { mesh: { ...lock.packages.mesh, shards: { common: first } } },
      rootShards: { common: second },
      shards: {
        [first]: { ...shard, patch },
        [second]: { ...shard, version: '2.0.0', patch: { ...patch, path: 'common2.patch' } },
      },
    });
    const saved = omitFailedPatchPins(planned, ['shard:' + first]);
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    expect(saved.value.shards?.[first]?.patch).toBeUndefined();
    expect(saved.value.shards?.[second]?.patch?.path).toBe('common2.patch');
    expect(planned.shards?.[first]?.patch).toEqual(patch);
    expect(LockfileSchema.safeParse(saved.value).success).toBe(true);
  });

  it('rejects local and ambiguous shard patch targets before reading a patch', async () => {
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    const shard = { ...lock.packages.mesh, name: 'common' };
    const manifest = ManifestSchema.parse({ ...project, patchedDependencies: { 'common@1.0.1': 'common.patch' } });
    const graph = {
      lockfileVersion: 4,
      packages: { mesh: { ...lock.packages.mesh, shards: { common: first } } },
    };
    const local = { ...shard, gitTree: undefined, local: '../common' };
    const ambiguous = {
      ...graph,
      rootShards: { common: second },
      shards: { [first]: shard, [second]: { ...shard, registry: 'other' } },
    };
    const resolve = (upstream: unknown) =>
      resolveProjectPatchLock(directory, manifest, LockfileSchema.parse(upstream), null, {} as RegistryCore);
    expect(await resolve({ ...graph, shards: { [first]: local } })).toMatchObject({
      ok: false,
      diagnostics: [{ message: expect.stringContaining('Local dependencies cannot be patched') }],
    });
    expect(await resolve(ambiguous)).toMatchObject({
      ok: false,
      diagnostics: [{ message: expect.stringContaining('selector matches multiple sources') }],
    });
  });

  it('keeps the patched lock format and other pins when only one patch fails', () => {
    const patchedEntry = {
      ...lock.packages.mesh,
      patch: { path: 'mesh.patch', digest: hash, registryId: 'c'.repeat(64), binaryDigests: {} },
    };
    const planned = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        mesh: patchedEntry,
        terrain: { ...patchedEntry, patch: { ...patchedEntry.patch, path: 'terrain.patch' } },
      },
    });
    const saved = omitFailedPatchPins(planned, ['mesh']);
    if (!saved.ok) throw new Error(JSON.stringify(saved.diagnostics));
    expect(saved.value.lockfileVersion).toBe(3);
    expect(Object.entries(saved.value.packages).map(([name, entry]) => [name, entry.patch?.path])).toEqual([
      ['mesh', undefined],
      ['terrain', 'terrain.patch'],
    ]);
    expect(LockfileSchema.safeParse(saved.value).success).toBe(true);
  });

  it('records a failed patch against an unchanged plan, preserves concurrent lockfile edits, and retries the declaration', async () => {
    const base = patchBase('mesh', Object.values(LockfileSchema.parse(lock).packages)[0], 'c'.repeat(64));
    const manifestText = JSON.stringify({ ...project, patchedDependencies: { 'mesh@1.0.1': 'mesh.patch' } });
    await writeFile(join(directory, 'uapkg.json'), manifestText);
    await writeFile(join(directory, 'mesh.patch'), serializePluginPatch(base, []));
    const registered = await pm.install();
    if (!registered.ok) throw new Error(JSON.stringify(registered.diagnostics));
    const registeredText = await readFile(join(directory, 'uapkg.lock'), 'utf8');
    const attempt = await pm.installWithReport({ ignorePatchFailures: true });
    if (!attempt.ok || !attempt.value.commitFiles) throw new Error('Expected a deferred lock update.');
    const concurrent = registeredText + '\n';
    await writeFile(join(directory, 'uapkg.lock'), concurrent);
    expect(await attempt.value.commitFiles(['mesh'])).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'MANIFEST_WRITE_ERROR' }],
    });
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(concurrent);
    const retry = await pm.installWithReport({ ignorePatchFailures: true });
    if (!retry.ok || !retry.value.commitFiles) throw new Error('Expected a deferred lock update.');
    expect((await retry.value.commitFiles(['mesh'])).ok).toBe(true);
    expect(JSON.parse(await readFile(join(directory, 'uapkg.lock'), 'utf8'))).toEqual(lock);
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(manifestText);
    expect((await pm.install({ frozen: true })).ok).toBe(false);
    const next = await pm.installWithReport({ deferGitWrites: true });
    if (!next.ok || !next.value.commitFiles) throw new Error('Expected a fresh patch plan.');
    expect(next.value.lockfile).toEqual(registered.value);
    expect((await next.value.commitFiles()).ok).toBe(true);
    expect((await pm.install({ frozen: true })).ok).toBe(true);
  });

  it('ignores a link-only override during canonical resolution and rejects frozen links', async () => {
    const linked = { ...project, overrides: { mesh: { link: '../Mesh' } } };
    await writeFile(join(directory, 'uapkg.json'), JSON.stringify(linked));
    expect((await pm.install({ nowMs: now * 1000 })).ok).toBe(true);
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    const frozen = await pm.install({ frozen: true });
    expect(frozen).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LINK_OVERRIDE_FROZEN',
          message: expect.stringContaining('Frozen installs use the sources in uapkg.lock.'),
        },
      ],
    });
    await writeFile(
      join(directory, 'uapkg.json'),
      JSON.stringify({ ...project, overrides: { absent: { link: '../Absent' } } }),
    );
    expect(await pm.install()).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: 'LINK_OVERRIDE_NOT_LOCKED',
          message: expect.stringContaining('Add the dependency to uapkg.json or remove overrides.absent.'),
        },
      ],
    });
  });

  it('reports every project link override and its unlink command on the first frozen install', async () => {
    const overrides = { mesh: { link: '../Mesh' }, '@studio/tools': { link: '../Studio Tools' }, other: '2.0.0' };
    await writeFile(join(directory, 'uapkg.json'), JSON.stringify({ ...project, overrides }));
    const frozen = await pm.install({ frozen: true });
    expect(frozen.ok).toBe(false);
    expect(frozen.diagnostics).toHaveLength(1);
    expect(frozen.diagnostics[0]).toMatchObject({
      code: 'LINK_OVERRIDE_FROZEN',
      data: {
        links: [
          { name: 'mesh', folder: '../Mesh' },
          { name: '@studio/tools', folder: '../Studio Tools' },
        ],
      },
    });
    expect(frozen.diagnostics[0].message).toContain('mesh → ../Mesh    uapkg unlink mesh');
    expect(frozen.diagnostics[0].message).toContain('@studio/tools → ../Studio Tools    uapkg unlink @studio/tools');
    expect(frozen.diagnostics[0].message).not.toContain('other');
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
  });

  it('requires game-owned patch locations outside default and custom plugin installs', async () => {
    const selector = 'mesh@1.0.1';
    for (const path of ['Plugins/uapkg/mesh/release.patch', 'Custom/ThirdParty/release.patch']) {
      await writeFile(
        join(directory, 'uapkg.json'),
        JSON.stringify({
          ...project,
          dependencies: { mesh: { version: '^1.0.0', path: 'Custom/ThirdParty' } },
          patchedDependencies: { [selector]: path },
        }),
      );
      const result = await pm.install();
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          { code: 'PROJECT_PATCH_INVALID', message: expect.stringContaining('outside the plugin directory') },
        ],
      });
    }
  });

  it('keeps an unrelated patch pin during a one-plugin operation and rechecks that patch on ordinary install', async () => {
    const upstream = LockfileSchema.parse({ ...lock, packages: { ...lock.packages, tool: lock.packages.mesh } });
    const registryId = 'c'.repeat(64);
    const previous = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        ...upstream.packages,
        mesh: {
          ...lock.packages.mesh,
          patch: { path: 'mesh.patch', digest: patchHash('earlier patch'), registryId, binaryDigests: {} },
        },
      },
    });
    const manifest = ManifestSchema.parse({
      ...project,
      dependencies: { ...project.dependencies, tool: '1.0.1' },
      patchedDependencies: { 'mesh@1.0.1': 'mesh.patch' },
    });
    const registry = { getOrCreateRegistry: () => ok({ id: registryId }) } as unknown as RegistryCore;
    await writeFile(join(directory, 'mesh.patch'), 'unfinished patch edit');
    const targeted = await resolveProjectPatchLock(directory, manifest, upstream, previous, registry, 'refresh', {
      name: 'tool',
      allowAbsent: false,
    });
    expect(targeted).toMatchObject({ ok: true, value: previous });
    const unreadable = await resolveProjectPatchLock(directory, manifest, upstream, previous, registry, 'refresh');
    expect(unreadable.ok).toBe(false);
    expect(unreadable.diagnostics[0].hint).toBeUndefined();
    const stale = ManifestSchema.parse({ ...manifest, patchedDependencies: { 'mesh@1.0.0': 'mesh.patch' } });
    const staleDuringLink = await resolveProjectPatchLock(directory, stale, upstream, previous, registry, 'refresh', {
      name: 'tool',
      allowAbsent: false,
    });
    expect(staleDuringLink.ok).toBe(false);
    expect(staleDuringLink.diagnostics[0].hint).toBeUndefined();
  });

  it('binds patches to registry identity or the exact Git URL, subdirectory, commit and content', async () => {
    const commit = 'd'.repeat(64);
    const name = '@studio/mesh';
    const path = 'mesh.patch';
    const upstream = LockfileSchema.parse({
      lockfileVersion: 1,
      packages: {
        [name]: {
          ...lock.packages.mesh,
          git: {
            url: 'https://example.test/mesh.git',
            subdirectory: 'Plugins/Mesh',
            commit,
          },
        },
      },
    });
    const game = ManifestSchema.parse({ ...project, patchedDependencies: { [name + '@' + commit]: path } });
    const gitBase = patchBase(name, Object.values(upstream.packages)[0]);
    const unavailable = {
      getOrCreateRegistry: () => {
        throw new Error('Git lookup should use its locked source');
      },
    } as unknown as RegistryCore;
    const resolve = () => resolveProjectPatchLock(directory, game, upstream, null, unavailable);
    await writeFile(join(directory, path), serializePluginPatch(gitBase, []));
    expect((await resolve()).ok).toBe(true);
    if (!gitBase.git) throw new Error('Expected a Git base');
    for (const other of [
      { ...gitBase, integrity: patchHash('different') },
      { ...gitBase, git: { ...gitBase.git, commit: 'e'.repeat(64) } },
      { ...gitBase, git: { ...gitBase.git, subdirectory: 'Plugins/Other' } },
      { ...gitBase, git: { ...gitBase.git, url: 'https://example.test/other.git' } },
    ]) {
      await writeFile(join(directory, path), serializePluginPatch(other, []));
      expect((await resolve()).ok).toBe(false);
    }
    const registryUpstream = LockfileSchema.parse(lock);
    const registryGame = ManifestSchema.parse({ ...project, patchedDependencies: { 'mesh@1.0.1': path } });
    const registryBase = patchBase('mesh', Object.values(registryUpstream.packages)[0], 'b'.repeat(64));
    await writeFile(join(directory, path), serializePluginPatch(registryBase, []));
    const switched = { getOrCreateRegistry: () => ok({ id: 'c'.repeat(64) }) } as unknown as RegistryCore;
    expect((await resolveProjectPatchLock(directory, registryGame, registryUpstream, null, switched)).ok).toBe(false);
  });

  it('keeps the bytes of a valid lock across frozen, regular, and deferred update operations', async () => {
    for (const options of [{ frozen: true }, {}, { updateTargets: [] }]) {
      const result = await pm.installWithReport({ ...options, nowMs: now * 1000 });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      if (result.ok && options.updateTargets) {
        expect(result.value.heldBack).toMatchObject([
          { name: 'mesh', selectedVersion: '1.0.1', blockedVersion: '1.0.2' },
        ]);
      }
      expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    }
  });

  it('orders Git fields consistently without sorting selector arrays or reporting spurious changes', async () => {
    const url = 'https://example.test/mesh.git';
    const git = { url, commit: gitTree };
    const mesh = { ...lock.packages.mesh, git, gitSelectors: ['z', 'a'] };
    const parsed = LockfileSchema.parse({ ...lock, packages: { mesh } });
    expect((await pm.writeLockfile(parsed)).ok).toBe(true);
    const text = await readFile(join(directory, 'uapkg.lock'), 'utf8');
    const saved = JSON.parse(text);
    expect(saved).toEqual(parsed);
    expect(Object.keys(saved.packages.mesh.git)).toEqual(['commit', 'url']);
    expect(new LockfileDiffer().diff(parsed, saved).summary.unchanged).toBe(1);
    saved.packages.mesh.git.commit = 'e'.repeat(40);
    expect(new LockfileDiffer().diff(parsed, saved).summary.updated).toBe(1);
  });

  it('repairs stale edges without upgrading their valid locked parent', async () => {
    const pinned = { ...lock, lifecycleRuntimes: { node: { '22': '22.9.0' } } };
    const stale = LockfileSchema.parse(pinned);
    Object.values(stale.packages)[0].dependencies = { orphan: '1.2.3' };
    await pm.writeLockfile(LockfileSchema.parse(pinned));
    const canonical = await readFile(join(directory, 'uapkg.lock'), 'utf8');
    await pm.writeLockfile(stale);
    expect((await pm.install({ frozen: true })).ok).toBe(false);
    const repaired = await pm.install({ nowMs: now * 1000 });
    expect(repaired.ok && repaired.value).toEqual(pinned);
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(canonical);
    expect(LockfileSchema.safeParse({ ...lock, lifecycleRuntimes: { node: { '22': '24.0.0' } } }).success).toBe(false);
  });

  it('refuses frozen graph repair but persists the compatible downgrade required by an explicit manifest edit', async () => {
    const registry = {
      getPackageManifest: async (name: string) =>
        ok({
          name,
          versions:
            name === 'terrain'
              ? {
                  '1.1.0': { ...published(123), dependencies: { mesh: { version: '1.0.0' } } },
                  '1.2.0': { ...published(123), dependencies: { mesh: { version: '2.0.0' } } },
                }
              : { '1.0.0': published(123), '2.0.0': published(123) },
        }),
    };
    pm = new PackageManifest({
      manifestRoot: directory,
      registryCore: { getOrCreateRegistry: () => ok(registry) } as unknown as RegistryCore,
    });
    const edited = { ...project, dependencies: { terrain: '^1.0.0', mesh: '1.0.0' } };
    const previous = LockfileSchema.parse({
      lockfileVersion: 1,
      packages: {
        terrain: { registry: 'default', version: '1.2.0', integrity: hash, gitTree, dependencies: { mesh: '2.0.0' } },
        mesh: { registry: 'default', version: '2.0.0', integrity: hash, gitTree },
      },
    });
    await writeFile(join(directory, 'uapkg.json'), JSON.stringify(edited));
    await writeFile(join(directory, 'uapkg.lock'), JSON.stringify(previous));

    const frozen = await pm.installWithReport({ frozen: true, nowMs: now * 1000 });
    expect(frozen.ok).toBe(false);
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(edited));
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(previous));

    const repaired = await pm.installWithReport({ nowMs: now * 1000 });
    expect(repaired.ok, JSON.stringify(repaired.diagnostics)).toBe(true);
    const persisted = await pm.readLockfile();
    expect(persisted).toMatchObject({
      ok: true,
      value: {
        packages: {
          terrain: { version: '1.1.0', registry: 'default', dependencies: { mesh: '1.0.0' } },
          mesh: { version: '1.0.0', registry: 'default' },
        },
      },
    });
    expect(persisted.ok && Object.keys(persisted.value.packages).sort()).toEqual(['mesh', 'terrain']);
    expect(repaired.ok && repaired.value.heldBack).toEqual([]);
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(edited));
  });

  it('reports actual wanted/latest versions even when the update is held back', async () => {
    const result = await pm.checkOutdated();
    expect(result.ok && result.value).toMatchObject([
      { name: 'mesh', current: '1.0.1', wanted: '1.0.2', latest: '1.0.2' },
    ]);
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
  });

  it('rejects modified integrity even with an age override and preserves the original files', async () => {
    const tampered = LockfileSchema.parse({
      ...lock,
      packages: { mesh: { ...lock.packages.mesh, integrity: `sha256:${'e'.repeat(64)}` } },
    });
    await pm.writeLockfile(tampered);
    const result = await pm.installWithReport({ ignoreReleaseAge: true });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('INTEGRITY_MISMATCH');
    expect(await pm.readLockfile()).toMatchObject({ ok: true, value: tampered });
  });

  it('leaves both inputs untouched when a staged manifest cannot resolve', async () => {
    const stagedManifest = ManifestSchema.parse({ ...project, dependencies: { mesh: '^2.0.0' } });
    const result = await pm.installWithReport({ stagedManifest });
    expect(result.ok).toBe(false);
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(project));
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
  });

  it('restores original manifest and lock bytes when the lock replacement fails after resolution', async () => {
    const stagedManifest = ManifestSchema.parse({ ...project, dependencies: { mesh: '^1.0.2' } });
    const rename = fs.rename;
    let failedLock = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failedLock && String(to) === join(directory, 'uapkg.lock')) {
        failedLock = true;
        throw Object.assign(new Error('Simulated locked file'), { code: 'EACCES' });
      }
      return rename(from, to);
    });
    const result = await pm.installWithReport({ stagedManifest, nowMs: now * 1000 });
    expect(failedLock).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain('MANIFEST_WRITE_ERROR');
    expect(await readFile(join(directory, 'uapkg.json'), 'utf8')).toBe(JSON.stringify(project));
    expect(await readFile(join(directory, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
    expect(await readdir(directory)).toEqual(expect.arrayContaining(['uapkg.json', 'uapkg.lock']));
    expect((await readdir(directory)).filter((name) => name.startsWith('.uapkg.'))).toEqual([]);
  });

  it('preserves file links and uses a destination-side copy only when the state rename crosses volumes', async (context) => {
    const manifestTarget = join(directory, 'manifest-target', 'project.json');
    const lockTarget = join(directory, 'lock-target', 'project.lock');
    await fs.mkdir(dirname(manifestTarget));
    await fs.mkdir(dirname(lockTarget));
    await fs.rename(join(directory, 'uapkg.json'), manifestTarget);
    await fs.rename(join(directory, 'uapkg.lock'), lockTarget);
    try {
      await fs.symlink(manifestTarget, join(directory, 'uapkg.json'), 'file');
      await fs.symlink(lockTarget, join(directory, 'uapkg.lock'), 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        context.skip();
        return;
      }
      throw error;
    }
    const rename = fs.rename;
    const replacements: Array<{ from: string; to: string }> = [];
    const transactions = join(directory, '.uapkg', 'state', 'transactions');
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === manifestTarget && String(from).startsWith(transactions))
        throw Object.assign(new Error('Across volumes'), { code: 'EXDEV' });
      if (String(to) === manifestTarget || String(to) === lockTarget)
        replacements.push({ from: String(from), to: String(to) });
      return rename(from, to);
    });
    const stagedManifest = ManifestSchema.parse({ ...project, dependencies: { mesh: '^1.0.2' } });
    const result = await pm.installWithReport({ stagedManifest, nowMs: now * 1000 });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect((await fs.lstat(join(directory, 'uapkg.json'))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(join(directory, 'uapkg.lock'))).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(join(directory, 'uapkg.json'))).toBe(manifestTarget);
    expect(await fs.readlink(join(directory, 'uapkg.lock'))).toBe(lockTarget);
    expect(JSON.parse(await readFile(manifestTarget, 'utf8')).dependencies.mesh).toBe('^1.0.2');
    expect(JSON.parse(await readFile(lockTarget, 'utf8')).packages.mesh.version).toBe('1.0.2');
    expect(replacements).toHaveLength(2);
    expect(dirname(replacements.find(({ to }) => to === manifestTarget)!.from)).toBe(dirname(manifestTarget));
    expect(dirname(dirname(replacements.find(({ to }) => to === lockTarget)!.from))).toBe(transactions);
    expect(await readdir(transactions)).toEqual([]);
    expect(await readdir(dirname(manifestTarget))).toEqual(['project.json']);
    expect(await readdir(dirname(lockTarget))).toEqual(['project.lock']);
  });
});

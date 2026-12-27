import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { installedReceiptPath, resolveActiveUapkgProfileRoot, sha256 } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { ok } from '@uapkg/diagnostics';
import { gitSnapshotIntegrity, patchBase, patchHash, serializePluginPatch } from '@uapkg/package-manifest';
import { LockfileSchema, ProjectManifestSchema, type Lockfile } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
import { c as createTar } from 'tar';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Installer } from '../src/core/Installer.ts';
import { vendorSnapshot } from '../src/index.ts';
import { shardLocations } from '../src/shards/ShardLocation.ts';
import { verifyShardOwnership } from '../src/shards/ShardStore.ts';
import { InstallPlanner } from '../src/core/InstallPlanner.ts';
import type { InstallPackageObservation } from '../src/contracts/InstallerTypes.ts';
import { PackageExtractor } from '../src/core/PackageExtractor.ts';
import { textPatch } from '../src/patch/ApplyPluginPatch.ts';
import {
  registryMetaFixture,
  type RegistryMetaFixtureFormat,
} from '../../uapkg-registry-schema/tests/fixtures/registryMetaFixture.ts';

interface FixtureArtifact {
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
}

interface RegistryFixtureVersion {
  readonly artifact: FixtureArtifact;
  readonly kind?: 'plugin' | 'shard';
  readonly recordDependencies?: Record<string, string>;
  readonly recordShards?: Record<string, string>;
  readonly recordPrivate?: boolean;
  readonly omitGitTree?: boolean;
}

const artifacts = new Map<string, Buffer>();
const redirects = new Map<string, string>();
let server: Server;
let baseUrl: string;
const tempDirs: string[] = [];
const originalProfileHome = process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME;

beforeAll(async () => {
  server = createServer((req, res) => {
    const redirect = redirects.get(req.url ?? '');
    if (redirect) {
      res.statusCode = 302;
      res.setHeader('location', redirect);
      res.end();
      return;
    }
    const body = artifacts.get(req.url ?? '');
    if (!body) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-length', body.length);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await writeRegistryMeta('testshortid', 'private');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  artifacts.clear();
  redirects.clear();
  if (originalProfileHome === undefined) delete process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME;
  else process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME = originalProfileHome;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Build a tgz artifact whose packaged uapkg.json carries the given manifest. */
async function makeArtifact(
  name: string,
  version: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<FixtureArtifact> {
  const staging = await makeTempDir('uapkg-installer-fixture-');
  // tar interprets a leading @ as an archive.
  const prefix = `${name.replace(/^@/, '').replace('/', '-')}-${version}`;
  const contentRoot = join(staging, prefix);
  await mkdir(contentRoot, { recursive: true });
  await writeFile(join(contentRoot, 'uapkg.json'), JSON.stringify(manifest), 'utf8');
  await writeFile(join(contentRoot, 'payload.txt'), `content of ${name}@${version}`, 'utf8');
  for (const [path, contents] of Object.entries(files)) {
    const file = join(contentRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  const archivePath = join(staging, 'package.tgz');
  await createTar({ gzip: true, file: archivePath, cwd: staging, portable: true }, [prefix]);
  const bytes = await readFile(archivePath);
  const urlPath = `/artifacts/${encodeURIComponent(name)}-${version}.tgz`;
  artifacts.set(urlPath, bytes);
  return {
    url: `${baseUrl}${urlPath}`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  };
}

/** Serve arbitrary bytes for a package, returning integrity computed from them. */
function serveRawArtifact(name: string, version: string, bytes: Buffer): FixtureArtifact {
  const urlPath = `/artifacts/${encodeURIComponent(name)}-${version}.tgz`;
  artifacts.set(urlPath, bytes);
  return {
    url: `${baseUrl}${urlPath}`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  };
}

function buildRegistryCore(
  fixtures: Map<string, RegistryFixtureVersion>,
  shortId: string,
  url = 'https://github.com/team/registry',
  kind?: 'plugin' | 'shard',
): RegistryCore {
  return {
    getOrCreateRegistry: () =>
      ok({
        shortId,
        descriptor: { url },
        id: createHash('sha256').update(shortId).digest('hex'),
        getPackageManifest: async (packageName: string) => {
          const versions: Record<string, unknown> = {};
          let packageKind = kind;
          for (const [key, fixture] of fixtures) {
            const [name, version] = key.split('@@');
            if (name !== packageName) continue;
            packageKind ??= fixture.kind;
            versions[version] = {
              meta: { publishedAt: 1_700_000_000 },
              ...(fixture.omitGitTree ? {} : { gitTree: 'a'.repeat(40) }),
              private: fixture.recordPrivate ?? false,
              releaseFiles: {
                package: {
                  url: fixture.artifact.url,
                  integrity: {
                    hash: `sha256:${fixture.artifact.sha256}`,
                    size: fixture.artifact.size,
                  },
                },
              },
              ...(fixture.recordDependencies || fixture.recordShards
                ? { dependencies: { ...fixture.recordDependencies, ...fixture.recordShards } }
                : {}),
            };
          }
          if (Object.keys(versions).length === 0) {
            return ok(undefined as never);
          }
          // Parse like production so dependency declarations normalize identically.
          const parsed = PackageRegistryManifestSchema.parse({
            name: packageName,
            ...(packageKind && { kind: packageKind }),
            packageSource: { type: 'git', url: 'https://example.com/source' },
            versions,
          });
          return ok(parsed);
        },
      }),
  } as unknown as RegistryCore;
}

function buildConfig(retries = 0): ConstructorParameters<typeof Installer>[0]['config'] {
  return {
    get: (key: string) => {
      if (key === 'network.maxConcurrentDownloads') return 2;
      if (key === 'network.retries') return retries;
      if (key === 'network.timeout') return 30;
      return undefined;
    },
  } as unknown as ConstructorParameters<typeof Installer>[0]['config'];
}

function buildLockfile(
  entries: Record<string, { version: string; sha256: string; dependencies?: Record<string, string> }>,
  registry = 'default',
): Lockfile {
  const packages: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(entries)) {
    packages[name] = {
      version: entry.version,
      registry,
      integrity: `sha256:${entry.sha256}`,
      gitTree: 'a'.repeat(40),
      ...(entry.dependencies ? { dependencies: entry.dependencies } : {}),
    };
  }
  return { lockfileVersion: 1, packages } as Lockfile;
}

async function writeRegistryMeta(
  shortId: string,
  registryType: 'public' | 'private',
  schemaVersion = 1,
  format: RegistryMetaFixtureFormat = 'reduced',
): Promise<void> {
  const profileRoot = await makeTempDir('uapkg-installer-profile-');
  process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME = profileRoot;
  const metaDir = join(profileRoot, 'registry', shortId, 'registry', '.uapkg');
  await mkdir(metaDir, { recursive: true });
  await writeFile(
    join(metaDir, 'registry.meta.json'),
    JSON.stringify(registryMetaFixture({ format, registryType, schemaVersion, name: 'Test registry' })),
    'utf8',
  );
}

async function runInstall(
  fixtures: Map<string, RegistryFixtureVersion>,
  lockfile: Lockfile,
  rootDependencies: readonly string[],
  shortId = 'testshortid',
) {
  const manifestRoot = await makeTempDir('uapkg-installer-root-');
  const installer = new Installer({
    registryCore: buildRegistryCore(fixtures, shortId),
    config: buildConfig(),
  });
  const result = await installer.execute(lockfile, null, { manifestRoot, rootDependencies });
  return { result, manifestRoot };
}

function fixtureKey(name: string, version: string): string {
  return `${name}@@${version}`;
}

/** Seed the isolated profile with pinned snapshots so the real Git loader validates their contents offline. */
async function gitFixture(name: string, kind: 'plugin' | 'shard', files: Record<string, string>) {
  const git = { url: 'https://example.test/' + name + '.git', commit: 'b'.repeat(40) };
  const key = sha256(JSON.stringify([git.url, git.commit, '']));
  const directory = join(resolveActiveUapkgProfileRoot(), 'cache/git', kind === 'shard' ? 'shards' : '', key);
  const source = join(directory, 'snapshot');
  const version = '1.0.0';
  for (const [file, text] of Object.entries({
    ...files,
    'uapkg.json': JSON.stringify({ name, version, kind, ...(kind === 'shard' && { shardType: 'runtime' }) }),
  })) {
    await mkdir(dirname(join(source, file)), { recursive: true });
    await writeFile(join(source, file), text);
  }
  const integrity = await gitSnapshotIntegrity(source);
  await writeFile(join(directory, 'integrity'), integrity);
  return { version, git, integrity, registry: 'default' };
}

it(
  'vendors a patched mixed-source graph, verifies a receipt-free clone offline and refuses edited sources even with force',
  { timeout: 30_000 },
  async () => {
    const root = await makeTempDir('uapkg-vendor-');
    const clone = await makeTempDir('uapkg-clone-');
    const version = '1.0.0';
    const header = 'include/shard.h';
    const original = '#pragma once\nnamespace UAPKG_RUNTIME {}\n';
    const mesh = await makeArtifact(
      'mesh',
      version,
      {
        kind: 'plugin',
        name: 'mesh',
        version,
        dependencies: { pricing: version },
      },
      { 'Mesh.uplugin': '{}' },
    );
    const pricing = await makeArtifact(
      'pricing',
      version,
      {
        kind: 'shard',
        shardType: 'runtime',
        name: 'pricing',
        version,
        build: { publicDependencyModuleNames: ['Json'] },
      },
      { [header]: original, 'src/State.cpp': '// pricing' },
    );
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [fixtureKey('mesh', version), { artifact: mesh, recordShards: { pricing: version } }],
      [fixtureKey('pricing', version), { artifact: pricing, kind: 'shard' }],
    ]);
    const mechanics = await gitFixture('mechanics', 'plugin', {
      'Mechanics.uplugin': '{}',
      'Source/Mechanics.cpp': '// mechanics',
    });
    const counter = await gitFixture('counter', 'shard', {
      [header]: original,
      'src/counter.cpp': '// counter',
      'src/State.cpp': '// counter runtime',
    });
    const manifest = {
      kind: 'project',
      name: 'game',
      version,
      vendor: true,
      dependencies: {
        mesh: { version, path: 'Plugins/CustomMesh' },
        mechanics: { git: mechanics.git.url, commit: mechanics.git.commit },
        counter: { git: counter.git.url, commit: counter.git.commit },
      },
      overrides: { pricing: { version, path: 'Vendor/Pricing' } },
      patchedDependencies: { 'pricing@1.0.0': 'pricing.patch' },
    };
    const entries = buildLockfile({
      mesh: { version, sha256: mesh.sha256 },
      pricing: { version, sha256: pricing.sha256 },
    }).packages;
    const registryId = sha256('testshortid');
    const before = Buffer.from(original);
    const after = Buffer.from(original + '// patched\n');
    const patch = serializePluginPatch(patchBase('pricing', entries[PackageNameSchema.parse('pricing')], registryId), [
      {
        path: header,
        before: patchHash(before),
        after: patchHash(after),
        binary: false,
        body: textPatch(header, before, after),
      },
    ]);
    const pricingId = 'a'.repeat(64);
    const counterId = 'b'.repeat(64);
    const lock = LockfileSchema.parse({
      lockfileVersion: 4,
      packages: { mesh: { ...entries[PackageNameSchema.parse('mesh')], shards: { pricing: pricingId } }, mechanics },
      rootShards: { counter: counterId },
      shards: {
        [counterId]: { ...counter, name: 'counter' },
        [pricingId]: {
          ...entries[PackageNameSchema.parse('pricing')],
          name: 'pricing',
          path: 'Vendor/Pricing',
          patch: { path: 'pricing.patch', digest: patchHash(patch), binaryDigests: {}, registryId },
        },
      },
    });
    await writeFile(join(root, 'uapkg.json'), JSON.stringify(manifest));
    await writeFile(join(root, 'uapkg.lock'), JSON.stringify(lock));
    await writeFile(join(root, 'pricing.patch'), patch);
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(),
    });
    const options = { manifest: ProjectManifestSchema.parse(manifest), rootDependencies: ['mesh', 'mechanics'] };
    const first = await installer.execute(lock, null, { ...options, manifestRoot: root });
    expect(first, JSON.stringify(first.diagnostics)).toMatchObject({ ok: true, value: { failed: [] } });
    const snapshot = await vendorSnapshot(root, { mode: 'publish' });
    expect(snapshot).toMatchObject({ plugins: 2, shards: 2 });
    const gitSource = shardLocations(lock.shards).get(counterId)!.path + '/src/counter.cpp';
    const gitRuntime = shardLocations(lock.shards).get(counterId)!.path + '/src/State.cpp';
    const registrySource = 'Vendor/Pricing/' + header;
    const selectors = new Map([
      ['Plugins/CustomMesh/payload.txt', 'mesh@1.0.0'],
      ['Plugins/uapkg/mechanics/Source/Mechanics.cpp', 'mechanics@' + mechanics.git.commit],
      [registrySource, 'pricing@1.0.0'],
      [gitSource, 'counter@' + counter.git.commit],
      [gitRuntime, 'counter@' + counter.git.commit],
    ]);
    const generated = snapshot.files.filter((file) => file.startsWith('Source/UapkgShardRuntime/'));
    expect(generated.filter((file) => file.endsWith('.Build.cs'))).toHaveLength(2);
    expect(generated.filter((file) => file.endsWith('.cxx'))).toHaveLength(3);
    expect(snapshot.byteExact).toEqual(expect.arrayContaining([...generated, gitRuntime, registrySource]));
    expect(snapshot.files).toEqual(
      expect.arrayContaining([
        'pricing.patch',
        '.uapkg/vendor.json',
        '.uapkg/bindings/shards/bindings.json',
        'Source/UapkgShardRuntime/.uapkg-generated',
        gitRuntime,
        gitSource,
        registrySource,
        'Plugins/CustomMesh/Mesh.uplugin',
        'Plugins/uapkg/mechanics/Source/Mechanics.cpp',
      ]),
    );
    expect(snapshot.files.some((p) => p.startsWith('.uapkg/state/') || p.startsWith('Source/UapkgIndex/'))).toBe(false);
    for (const file of snapshot.files) {
      await mkdir(dirname(join(clone, file)), { recursive: true });
      await copyFile(join(root, file), join(clone, file));
    }
    expect(await readFile(join(clone, registrySource))).toEqual(after);
    const pricingModule = 'UapkgRt_' + sha256(pricingId).slice(0, 16);
    expect(
      await readFile(join(clone, 'Source/UapkgShardRuntime', pricingModule, pricingModule + '.Build.cs'), 'utf8'),
    ).toContain('PublicDependencyModuleNames.AddRange(new[] { "Core", "Json" })');
    const profile = process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME!;
    process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME = await makeTempDir('uapkg-empty-profile-');
    try {
      expect(await vendorSnapshot(clone, { mode: 'verify' })).toEqual(snapshot);
      for (const [file, selector] of selectors) {
        const path = join(clone, file);
        await writeFile(path, 'unowned edit');
        for (const mode of ['verify', 'sync'] as const) {
          for (const index of [false, true]) {
            await expect(vendorSnapshot(clone, { mode, index })).rejects.toThrow(
              'Save your changes outside the project, restore the locked files and run "uapkg install --frozen" with the package sources available. ' +
                'Once installation succeeds, reapply your changes, run "uapkg patch update ' +
                selector +
                '" and then run "uapkg vendor verify".',
            );
          }
        }
        expect(await readFile(path, 'utf8')).toBe('unowned edit');
        await copyFile(join(root, file), path);
      }
      expect(existsSync(join(clone, '.uapkg/state'))).toBe(false);
    } finally {
      process.env.UAPKG_INTERNAL_CONFIG_CACHE_HOME = profile;
    }
    const recovered = await installer.execute(lock, lock, { ...options, manifestRoot: clone, frozen: true });
    expect(recovered, JSON.stringify(recovered.diagnostics)).toMatchObject({ ok: true, value: { failed: [] } });
    expect(await vendorSnapshot(clone, { mode: 'publish' })).toEqual(snapshot);
    const inventory = join(clone, '.uapkg/vendor.json');
    const pristine = await readFile(join(root, '.uapkg/vendor.json'));
    expect(await readFile(inventory)).toEqual(pristine);
    const managed = join(clone, 'Plugins/CustomMesh');
    await rename(managed, managed + '-offline');
    await expect(vendorSnapshot(clone, { mode: 'patch' })).rejects.toThrow('Missing vendored plugin');
    await expect(vendorSnapshot(clone, { mode: 'verify' })).rejects.toThrow('Missing vendored plugin');
    expect(await readFile(inventory)).toEqual(pristine);
    await rename(managed + '-offline', managed);
    const lockedMesh = lock.packages[PackageNameSchema.parse('mesh')];
    const stale = { ...lock, packages: { ...lock.packages, mesh: { ...lockedMesh, version: '3.0.0' } } };
    await writeFile(join(clone, 'uapkg.lock'), JSON.stringify(stale));
    await expect(vendorSnapshot(clone, { mode: 'patch' })).rejects.toThrow('differs from uapkg.lock');
    expect(await readFile(inventory)).toEqual(pristine);
    await writeFile(join(clone, 'uapkg.lock'), JSON.stringify(lock));
    for (const [file, selector] of selectors) {
      const path = join(clone, file);
      await writeFile(path, 'developer changes');
      const advice = 'Preserve your changes with "uapkg patch update ' + selector + '"';
      await expect(vendorSnapshot(clone, { mode: 'verify' })).rejects.toThrow(advice);
      await expect(vendorSnapshot(clone, { mode: 'sync' })).rejects.toThrow(advice);
      const forced = await installer.execute(lock, lock, { ...options, manifestRoot: clone, force: true });
      if ([registrySource, gitSource, gitRuntime].includes(file)) {
        expect(forced.ok).toBe(false);
        expect(JSON.stringify(forced.diagnostics)).toContain('patch update');
      } else expect(forced, JSON.stringify(forced.diagnostics)).toMatchObject({ ok: true, value: { failed: [] } });
      await expect(vendorSnapshot(clone, { mode: 'publish' })).rejects.toThrow(advice);
      expect(await readFile(path, 'utf8')).toBe('developer changes');
      expect(await readFile(inventory)).toEqual(pristine);
      await copyFile(join(root, file), path);
    }
    const receipt = installedReceiptPath(clone, 'mesh');
    const saved = await readFile(receipt, 'utf8');
    await writeFile(receipt, JSON.stringify({ ...JSON.parse(saved), physicalLocation: 'replaced' }));
    await rm(join(managed, 'payload.txt'));
    await expect(vendorSnapshot(clone, { mode: 'verify' })).rejects.toThrow(
      'no matching installation receipt for mesh@1.0.0',
    );
    await writeFile(receipt, saved);
    await expect(vendorSnapshot(clone, { mode: 'verify' })).rejects.toThrow(
      'Preserve your changes with "uapkg patch update mesh@1.0.0"',
    );
    await copyFile(join(root, 'Plugins/CustomMesh/payload.txt'), join(managed, 'payload.txt'));
    await writeFile(join(clone, 'pricing.patch'), patch + '\n');
    await expect(vendorSnapshot(clone, { mode: 'verify' })).rejects.toThrow(/patch/i);
    expect(await readFile(inventory)).toEqual(pristine);
  },
);

describe('verification-gated transactional installation', () => {
  it('rebuilds a patched registry plugin receipt once without claiming generated files or running the installed copy', async () => {
    const name = PackageNameSchema.parse('mesh');
    const version = '1.0.0';
    const manifestRoot = await makeTempDir('uapkg-recover-');
    const custom = 'Plugins/Custom';
    const manifest = ProjectManifestSchema.parse({
      kind: 'project',
      name: 'game',
      version,
      dependencies: { mesh: { version, path: custom } },
    });
    const hook = '.uapkg/lifecycle/postinstall.js';
    const artifact = await makeArtifact(
      name,
      version,
      { kind: 'plugin', name, version },
      {
        [hook]: 'throw new Error("Only lifecycle may execute this hook")',
        'Mesh.uplugin': '{}',
      },
    );
    const registryId = createHash('sha256').update('testshortid').digest('hex');
    const entry = buildLockfile({ [name]: { version, sha256: artifact.sha256 } }).packages[name];
    const before = Buffer.from('content of mesh@1.0.0');
    const after = Buffer.from('patched payload');
    const patch = serializePluginPatch(patchBase(name, entry, registryId), [
      {
        path: 'payload.txt',
        before: patchHash(before),
        after: patchHash(after),
        binary: false,
        body: textPatch('payload.txt', before, after),
      },
    ]);
    await writeFile(join(manifestRoot, 'mesh.patch'), patch);
    const lock = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        [name]: { ...entry, patch: { path: 'mesh.patch', digest: patchHash(patch), binaryDigests: {}, registryId } },
      },
    });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey(name, version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    const options = { manifest, manifestRoot };
    expect(await installer.execute(lock, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
    const first = await installer.getVerifiedRelease(lock, manifestRoot, name, manifest);
    const target = join(manifestRoot, custom);
    const generated = join(target, 'Binaries', 'Win64', 'Mesh.dll');
    await mkdir(dirname(generated), { recursive: true });
    await writeFile(generated, 'build');
    const state = join(manifestRoot, '.uapkg/state');
    await rm(state, { recursive: true });
    await rm(first.archivePath);
    const preview = await installer.execute(lock, lock, { ...options, dryRun: true });
    expect(preview.diagnostics).toContainEqual(expect.objectContaining({ code: 'PLUGIN_RECEIPT_RECOVERY' }));
    expect(existsSync(state)).toBe(false);
    expect(existsSync(first.archivePath)).toBe(false);
    const result = await installer.execute(lock, lock, { ...options, frozen: true });
    expect(result).toMatchObject({ ok: true, value: { failed: [], installed: [] } });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'PLUGIN_RECEIPT_RECOVERED', level: 'warning' }),
    );
    const recovered = await installer.getVerifiedRelease(lock, manifestRoot, name, manifest);
    expect(recovered.activationId).not.toBe(first.activationId);
    expect(await readFile(join(target, 'payload.txt'))).toEqual(after);
    expect(await readFile(generated, 'utf8')).toBe('build');
    const files = JSON.parse(await readFile(installedReceiptPath(manifestRoot, name), 'utf8')).files;
    expect(Object.keys(files).sort()).toEqual([hook, 'Mesh.uplugin', 'payload.txt', 'uapkg.json']);
    expect(await installer.withVerifiedSnapshot(recovered, (root) => readFile(join(root, 'payload.txt')))).toEqual(
      before,
    );
    expect(await installer.execute(lock, lock, options)).toMatchObject({
      ok: true,
      value: { failed: [], verifiedReleases: [recovered] },
    });
  });

  it('keeps modified or unverified plugins unowned, even with force, and blocks their children', async () => {
    const name = PackageNameSchema.parse('mesh');
    const version = '1.0.0';
    const artifact = await makeArtifact(name, version, {
      kind: 'plugin',
      name,
      version,
      dependencies: { child: version },
    });
    const child = await makeArtifact('child', version, { kind: 'plugin', name: 'child', version });
    const fixtures = new Map([
      [fixtureKey(name, version), { artifact, recordDependencies: { child: version } }],
      [fixtureKey('child', version), { artifact: child }],
    ]);
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(),
    });
    const lock = buildLockfile({
      [name]: { version, sha256: artifact.sha256, dependencies: { child: version } },
      child: { version, sha256: child.sha256 },
    });
    const manifestRoot = await makeTempDir('uapkg-recover-edited-');
    const options = { manifestRoot, rootDependencies: [name] };
    expect(await installer.execute(lock, null, options)).toMatchObject({ ok: true, value: { failed: [] } });
    const payload = join(manifestRoot, 'Plugins/uapkg/mesh/payload.txt');
    await rm(join(manifestRoot, '.uapkg/state'), { recursive: true });
    await writeFile(payload, 'local edit');
    const result = await installer.execute(lock, lock, { ...options, force: true });
    expect(result).toMatchObject({ ok: true, value: { failed: [name], skipped: ['child'], verifiedReleases: [] } });
    expect(result.diagnostics.map((d) => d.message).join(' ')).toContain('payload.txt');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'PLUGIN_RECEIPT_RECOVERY_FAILED' }));
    expect(await readFile(payload, 'utf8')).toBe('local edit');
    expect(existsSync(installedReceiptPath(manifestRoot, name))).toBe(false);
    expect(existsSync(installedReceiptPath(manifestRoot, 'child'))).toBe(false);
    await writeFile(payload, 'content of mesh@1.0.0');
    expect(await installer.execute(lock, null, { ...options, force: true })).toMatchObject({
      ok: true,
      value: { failed: [name] },
    });
    expect(existsSync(installedReceiptPath(manifestRoot, name))).toBe(false);
  });

  it('reacquires the locked archive to recover a registry shard after state loss', async () => {
    const name = PackageNameSchema.parse('counter');
    const version = '1.0.0';
    const id = 'a'.repeat(64);
    const manifestRoot = await makeTempDir('uapkg-recover-shard-');
    const artifact = await makeArtifact(
      name,
      version,
      { kind: 'shard', shardType: 'embedded', name, version },
      {
        'include/shard.h': '#pragma once\nnamespace UAPKG_EMBEDDED {}\n',
      },
    );
    const installer = new Installer({
      registryCore: buildRegistryCore(
        new Map([[fixtureKey(name, version), { artifact }]]),
        'testshortid',
        undefined,
        'shard',
      ),
      config: buildConfig(),
    });
    const entry = buildLockfile({ [name]: { version, sha256: artifact.sha256 } }).packages[name];
    const lock = LockfileSchema.parse({
      lockfileVersion: 4,
      packages: {},
      rootShards: { [name]: id },
      shards: { [id]: { ...entry, name } },
    });
    const location = shardLocations(lock.shards).get(id)!;
    const options = { manifestRoot };
    expect(await installer.execute(lock, null, options)).toMatchObject({ ok: true });
    const digest = await verifyShardOwnership(manifestRoot, location);
    await rm(join(manifestRoot, '.uapkg/state'), { recursive: true });
    expect(await installer.execute(lock, lock, { ...options, frozen: true })).toMatchObject({
      ok: true,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'SHARD_RECEIPT_RECOVERED' })]),
    });
    expect(await verifyShardOwnership(manifestRoot, location)).toBe(digest);
  });

  it.each([undefined, 'plugin', 'shard'] as const)(
    'checks the package kind (%s) before downloading any version',
    async (kind) => {
      const name = PackageNameSchema.parse('mesh');
      const versions = ['1.0.0', '2.0.0'];
      const fixture = { artifact: { url: baseUrl + '/never.tgz', sha256: 'a'.repeat(64), size: 12 } };
      const fixtures = new Map(versions.map((version) => [fixtureKey(name, version), fixture]));
      const planner = new InstallPlanner(buildRegistryCore(fixtures, 'testshortid', undefined, kind));
      const expected = kind ?? 'plugin';
      for (const version of versions) {
        const locked = buildLockfile({ [name]: { version, sha256: fixture.artifact.sha256 } }).packages[name];
        expect(await planner.fetchAssetMeta(locked, name, expected)).toMatchObject({
          ok: true,
          value: { packageKind: expected },
        });
        const wrong = expected === 'plugin' ? 'shard' : 'plugin';
        expect(await planner.fetchAssetMeta(locked, name, wrong)).toMatchObject({
          ok: false,
          diagnostics: [{ code: 'INSTALL_PACKAGE_KIND_MISMATCH' }],
        });
      }
    },
  );

  it('rejects a shard archive when the registry package omitted its kind', async () => {
    const name = PackageNameSchema.parse('counter');
    const version = '1.0.0';
    const artifact = await makeArtifact(name, version, { name, version, kind: 'shard', shardType: 'embedded' });
    const { result } = await runInstall(
      new Map([[fixtureKey(name, version), { artifact }]]),
      buildLockfile({ [name]: { version, sha256: artifact.sha256 } }),
      [name],
    );
    expect(result).toMatchObject({
      ok: true,
      value: { failed: [name], installed: [] },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'INSTALL_MANIFEST_CLAIMS_MISMATCH' })]),
    });
  });

  it.each(['new', 'old', 'changed'])(
    'revalidates retained package claims before accepting %s shard edges',
    async (change) => {
      const name = PackageNameSchema.parse('mesh');
      const version = '1.0.0';
      const artifact = await makeArtifact(name, version, { kind: 'plugin', name, version });
      const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey(name, version), { artifact }]]);
      const installer = new Installer({
        registryCore: buildRegistryCore(fixtures, 'testshortid'),
        config: buildConfig(),
      });
      const manifestRoot = await makeTempDir('uapkg-shard-claims-');
      const plain = buildLockfile({ [name]: { version, sha256: artifact.sha256 } });
      const initial = await installer.execute(plain, null, { manifestRoot });
      expect(initial).toMatchObject({ ok: true, value: { installed: [name] } });
      const id = 'd'.repeat(64);
      const graph = LockfileSchema.parse({
        lockfileVersion: 4,
        packages: { mesh: { ...plain.packages[name], shards: { common: id } } },
        shards: { [id]: { ...plain.packages[name], name: 'common' } },
      });
      fixtures.set(fixtureKey(name, version), {
        artifact: change === 'changed' ? { ...artifact, sha256: 'e'.repeat(64) } : artifact,
        recordShards: { common: '^1' },
      });
      const result = await installer.execute(change === 'old' ? plain : graph, change === 'old' ? graph : plain, {
        manifestRoot,
      });
      expect(result).toMatchObject({
        ok: true,
        value: { failed: [name], verifiedReleases: [] },
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: change === 'changed' ? 'INSTALL_INTEGRITY_MISMATCH' : 'INSTALL_MANIFEST_CLAIMS_MISMATCH',
          }),
        ]),
      });
    },
  );

  it('can install pristine upstream after a conflict, record it accurately and retry the saved patch', async () => {
    const name = PackageNameSchema.parse('mesh');
    const version = '1.0.0';
    const artifact = await makeArtifact(name, version, { kind: 'plugin', name, version });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey(name, version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    const manifestRoot = await makeTempDir('uapkg-patch-retry-');
    const upstream = buildLockfile({ [name]: { version, sha256: artifact.sha256 } });
    const registryId = createHash('sha256').update('testshortid').digest('hex');
    const base = patchBase(name, upstream.packages[name], registryId);
    const first = Buffer.from('first file\n');
    const before = Buffer.from('different upstream');
    const after = Buffer.from('patched payload');
    const patch = serializePluginPatch(base, [
      {
        path: 'added.txt',
        before: null,
        after: patchHash(first),
        binary: false,
        body: textPatch('added.txt', null, first),
      },
      {
        path: 'payload.txt',
        before: patchHash(before),
        after: patchHash(after),
        binary: false,
        body: textPatch('payload.txt', before, after),
      },
    ]);
    const path = 'mesh.patch';
    await writeFile(join(manifestRoot, path), patch);
    const locked = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        [name]: {
          ...upstream.packages[name],
          patch: { path, digest: patchHash(patch), binaryDigests: {}, registryId },
        },
      },
    });
    const installed = join(manifestRoot, 'Plugins', 'uapkg', name);
    const strict = await installer.execute(locked, null, { manifestRoot });
    expect(strict).toMatchObject({ ok: true, value: { failed: [name] } });
    expect(strict.diagnostics.map(({ hint }) => hint).join(' ')).not.toContain('--ignore-patch-failures');
    const actionable = await installer.execute(locked, null, { manifestRoot, suggestIgnorePatchFailures: true });
    expect(actionable).toMatchObject({
      ok: true,
      value: { failed: [name] },
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: 'PROJECT_PATCH_APPLY_CONFLICT',
          hint: expect.stringContaining('--ignore-patch-failures'),
          data: expect.objectContaining({ packageName: name, selector: 'mesh@1.0.0', path }),
        }),
      ]),
    });
    expect(existsSync(installed)).toBe(false);

    let pristineActivation: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const permitted = await installer.execute(locked, upstream, { manifestRoot, ignorePatchFailures: true });
      expect(permitted).toMatchObject({
        ok: true,
        value: {
          failed: [],
          ignoredPatchFailures: [name],
          verifiedReleases: [{ packageName: name, patch: undefined }],
        },
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            level: 'warning',
            code: 'PROJECT_PATCH_APPLY_SKIPPED',
            data: expect.objectContaining({ path, selector: 'mesh@1.0.0' }),
          }),
        ]),
      });
      expect(existsSync(join(installed, 'added.txt'))).toBe(false);
      expect(await readFile(join(installed, 'payload.txt'), 'utf8')).toBe('content of mesh@1.0.0');
      const receipt = await installer.getVerifiedRelease(upstream, manifestRoot, name);
      expect(receipt.patch).toBeUndefined();
      if (pristineActivation) expect(receipt.activationId).toBe(pristineActivation);
      pristineActivation = receipt.activationId;
      const retried = await installer.execute(locked, upstream, { manifestRoot });
      expect(retried).toMatchObject({ ok: true, value: { failed: [name] } });
    }

    // A changed patch digest stays fatal even when a content conflict could be ignored.
    await writeFile(join(manifestRoot, path), patch + '\n');
    expect(await installer.execute(locked, upstream, { manifestRoot, ignorePatchFailures: true })).toMatchObject({
      ok: true,
      value: { failed: [name] },
    });
    const malformed = patch.replace('diff --git a/payload.txt', 'diff --git a/wrong.txt');
    await writeFile(join(manifestRoot, path), malformed);
    const entry = locked.packages[name];
    const malformedLock = {
      ...locked,
      packages: { [name]: { ...entry, patch: { ...entry.patch!, digest: patchHash(malformed) } } },
    };
    const hard = await installer.execute(malformedLock, upstream, { manifestRoot, suggestIgnorePatchFailures: true });
    expect(hard).toMatchObject({
      ok: true,
      value: { failed: [name] },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'EXTRACTION_FAILED' })]),
    });
    expect(hard.diagnostics.map(({ hint }) => hint).join(' ')).not.toContain('--ignore-patch-failures');
  });

  it('explains the effect of force on a registry install into an existing folder on the first preview', async () => {
    const version = '1.0.0';
    const artifact = await makeArtifact('mesh', version, { kind: 'plugin', name: 'mesh', version });
    const lock = buildLockfile({ mesh: { version, sha256: artifact.sha256 } });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey('mesh', version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    const manifestRoot = await makeTempDir('uapkg-preview-marker-');
    const folder = join(manifestRoot, 'Plugins/uapkg/mesh');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'notes.txt'), 'local file');
    const blocked = await installer.execute(lock, null, { manifestRoot, dryRun: true });
    expect(blocked.ok).toBe(false);
    expect(blocked.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'SAFETY_TARGET_EXISTS_NO_MANIFEST',
        hint: expect.stringContaining('conflicts with existing files'),
      }),
    );
    const allowed = await installer.execute(lock, null, { manifestRoot, dryRun: true, force: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'SAFETY_OVERRIDDEN_BY_FORCE',
        message: expect.stringContaining('can install "mesh" into "Plugins/uapkg/mesh"'),
        data: { packageName: 'mesh', path: 'Plugins/uapkg/mesh', policy: 'no-marker' },
      }),
    );
    expect(existsSync(join(folder, 'uapkg.json'))).toBe(false);
    expect(await readFile(join(folder, 'notes.txt'), 'utf8')).toBe('local file');
  });
  it('previews the effect of activating a link override on an occupied install path', async () => {
    const version = '1.0.0';
    const plugin = { name: 'mesh', kind: 'plugin', version };
    const artifact = await makeArtifact('mesh', version, plugin);
    const lock = buildLockfile({ mesh: { version, sha256: artifact.sha256 } });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey('mesh', version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    vi.spyOn(installer, 'getLinkReference').mockResolvedValue({
      descriptor: 'Mesh',
      upstream: 'test',
      registryId: 'a'.repeat(64),
    });
    const manifestRoot = await makeTempDir('uapkg-preview-local-override-');
    const manifest = ProjectManifestSchema.parse({
      kind: 'project',
      name: 'sandbox',
      version,
      overrides: { mesh: { link: 'Local/Mesh' } },
    });
    for (const path of ['Plugins/uapkg/mesh', 'Local/Mesh']) {
      const directory = join(manifestRoot, path);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'Mesh.uplugin'), '{}');
      await writeFile(join(directory, 'uapkg.json'), JSON.stringify(plugin));
    }
    const edits = join(manifestRoot, 'Plugins/uapkg/mesh/my-edit.cpp');
    await writeFile(edits, 'user edits');
    for (const force of [false, true]) {
      const preview = await installer.execute(lock, null, { manifestRoot, manifest, dryRun: true, force });
      expect(preview.ok).toBe(force);
      expect(preview.diagnostics).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            effects: [
              expect.objectContaining({ action: 'discard-copy', files: expect.arrayContaining(['my-edit.cpp']) }),
            ],
          }),
          message: expect.stringContaining('Would discard the copy of mesh at "Plugins/uapkg/mesh"'),
        }),
      );
      expect(await readFile(edits, 'utf8')).toBe('user edits');
      expect(existsSync(join(manifestRoot, '.uapkg'))).toBe(false);
    }
  });
  it('uses a verified cached release after same-version registry drift, or verifies the new bytes when forced', async () => {
    const name = PackageNameSchema.parse('mesh');
    const version = '1.0.0';
    const identity = { name, version, kind: 'plugin' };
    const original = await makeArtifact(name, version, { ...identity, revision: 'original' });
    const fixtures = new Map([[fixtureKey(name, version), { artifact: original }]]);
    const old = buildLockfile({ mesh: { version, sha256: original.sha256 } });
    const workspace = await makeTempDir('uapkg-immutable-source-');
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(),
    });
    expect((await installer.execute(old, null, { manifestRoot: workspace, rootDependencies: [name] })).ok).toBe(true);
    const receipt = await installer.getVerifiedRelease(old, workspace, name);
    const changed = await makeArtifact(name, version, { ...identity, revision: 'changed' });
    fixtures.set(fixtureKey(name, version), { artifact: changed });
    const latest = buildLockfile({ mesh: { version, sha256: changed.sha256 } });
    const revision = (lock: Lockfile) =>
      installer.withLockedPluginSnapshot(
        workspace,
        lock,
        name,
        async (root) => JSON.parse(await readFile(join(root, 'uapkg.json'), 'utf8')).revision,
        undefined,
        true,
      );
    expect(await installer.choosePluginRegistrySource(workspace, name, old.packages[name], false)).toBe('previous');
    expect(await revision(old)).toBe('original');
    await writeFile(receipt.archivePath, 'unverified bytes');
    await expect(installer.choosePluginRegistrySource(workspace, name, old.packages[name], false)).rejects.toThrow(
      '--force',
    );
    expect(await installer.choosePluginRegistrySource(workspace, name, old.packages[name], true)).toBe('resolved');
    const route = new URL(changed.url).pathname;
    const valid = artifacts.get(route)!;
    artifacts.set(route, Buffer.alloc(valid.length));
    await expect(revision(latest)).rejects.toThrow();
    artifacts.set(route, valid);
    expect(await revision(latest)).toBe('changed');
    expect(JSON.parse(await readFile(join(workspace, 'Plugins/uapkg/mesh/uapkg.json'), 'utf8')).revision).toBe(
      'original',
    );
  });
  it('observes verified public downloads and receipted activations without counting retries or other registries', async () => {
    await writeRegistryMeta('testshortid', 'public');
    const version = '1.0.0';
    const rootName = 'root-pkg';
    const child = 'child-pkg';
    const dependencies = { [child]: version };
    const rootArtifact = await makeArtifact(rootName, version, {
      name: rootName,
      kind: 'plugin',
      version,
      dependencies,
    });
    const childArtifact = await makeArtifact(child, version, { name: child, kind: 'plugin', version });
    const fixtures = new Map([
      [fixtureKey(rootName, version), { artifact: rootArtifact, recordDependencies: dependencies }],
      [fixtureKey(child, version), { artifact: childArtifact }],
    ]);
    const lock = buildLockfile({
      [rootName]: { version, sha256: rootArtifact.sha256, dependencies },
      [child]: { version, sha256: childArtifact.sha256 },
    });
    const events: InstallPackageObservation[] = [];
    const make = (url: string) =>
      new Installer({
        registryCore: buildRegistryCore(fixtures, 'testshortid', url),
        config: buildConfig(),
        observePackage: (event) => {
          events.push(event);
        },
      });
    const official = 'https://github.com/uapkg/registry.git';
    const options = { manifestRoot: await makeTempDir('uapkg-install-observations-'), rootDependencies: [rootName] };
    await writeFile(join(options.manifestRoot, 'Example.uproject'), '{"EngineAssociation":"5.7.3"}');
    const installer = make(official);
    await installer.execute(lock, null, { ...options, dryRun: true });
    expect(events).toEqual([]);

    const extractor = new PackageExtractor();
    const original = extractor.extract.bind(extractor);
    const spy = vi.spyOn(PackageExtractor.prototype, 'extract').mockImplementation(function (...args) {
      if (args[0] === child) throw new Error('simulated activation failure');
      return original(...args);
    });
    try {
      await installer.execute(lock, null, options);
    } finally {
      spy.mockRestore();
    }
    expect(events.map((e) => [e.type, e.package])).toEqual([
      ['package.download', rootName],
      ['package.download', child],
    ]);
    events.length = 0;
    await installer.execute(lock, null, options);
    expect(events.map((e) => [e.type, e.package])).toEqual([
      ['package.download', rootName],
      ['package.download', child],
      ['package.install', rootName],
      ['package.install', child],
    ]);
    expect(events[2]).toMatchObject({
      registryId: registryMetaFixture({}).registry.id,
      dependencyType: 'direct',
      cacheHit: false,
    });
    expect(events[2]).not.toHaveProperty('engineVersion');
    expect(events[3]).toMatchObject({ dependencyType: 'transitive' });
    events.length = 0;
    await installer.execute(lock, null, options);
    await make('https://github.com/team/registry').execute(lock, null, {
      ...options,
      manifestRoot: await makeTempDir('uapkg-fork-'),
    });
    await writeRegistryMeta('testshortid', 'private');
    await make(official).execute(lock, null, { ...options, manifestRoot: await makeTempDir('uapkg-private-') });
    expect(events).toEqual([]);
  });
  it.each(['incorrect size', 'exhausted retries'])('withholds additions and removals after %s', async (failure) => {
    const version = '1.0.0';
    const fixtures = new Map<string, RegistryFixtureVersion>();
    for (const name of ['old-plugin', 'healthy', 'recovering']) {
      fixtures.set(fixtureKey(name, version), {
        artifact: await makeArtifact(name, version, { name, kind: 'plugin', version }),
      });
    }
    const selected = (names: string[]) =>
      buildLockfile(
        Object.fromEntries(
          names.map((name) => [name, { version, sha256: fixtures.get(fixtureKey(name, version))!.artifact.sha256 }]),
        ),
      );
    const previous = selected(['old-plugin']);
    const replacement = selected(['healthy', 'recovering']);
    const workspace = await makeTempDir('uapkg-deferred-');
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(2),
    });
    await installer.execute(previous, null, { manifestRoot: workspace, rootDependencies: ['old-plugin'] });
    const old = await installer.getVerifiedRelease(previous, workspace, 'old-plugin');
    const endpoint = new URL(fixtures.get(fixtureKey('recovering', version))!.artifact.url).pathname;
    const bytes = artifacts.get(endpoint)!;
    const originalReceipt = await readFile(installedReceiptPath(workspace, 'old-plugin'));
    const originalPayload = await readFile(join(old.installedPath, 'payload.txt'));
    let refused = 0;
    const request = globalThis.fetch;
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (failure === 'exhausted retries' && input instanceof URL && input.href === baseUrl + endpoint) {
        refused++;
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) });
      }
      return request(input, init);
    });
    if (failure === 'incorrect size') artifacts.set(endpoint, Buffer.from('incomplete download'));
    const options = { manifestRoot: workspace, rootDependencies: ['healthy', 'recovering'] };
    const partial = await installer.execute(replacement, previous, options).finally(() => mock.mockRestore());
    if (failure === 'exhausted retries') {
      expect(refused).toBe(3);
      expect(partial.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'DOWNLOAD_FAILED',
            data: expect.objectContaining({ errorCode: 'ECONNREFUSED', attempt: 3 }),
          }),
          expect.objectContaining({ code: 'NETWORK_RETRIES_EXHAUSTED' }),
        ]),
      );
    }
    expect(await readFile(installedReceiptPath(workspace, 'old-plugin'))).toEqual(originalReceipt);
    expect(await readFile(join(old.installedPath, 'payload.txt'))).toEqual(originalPayload);
    expect(partial).toMatchObject({
      ok: true,
      value: { installed: [], prepared: ['healthy'], failed: ['recovering'], deferredRemovals: ['old-plugin'] },
    });
    expect(existsSync(old.installedPath)).toBe(true);
    expect(existsSync(installedReceiptPath(workspace, 'healthy'))).toBe(false);
    artifacts.set(endpoint, bytes);
    const recovered = await installer.execute(replacement, replacement, options);
    expect(recovered).toMatchObject({
      ok: true,
      value: { installed: expect.arrayContaining(['healthy', 'recovering']), failed: [], deferredRemovals: [] },
    });
    expect(existsSync(old.installedPath)).toBe(false);
    if (recovered.ok) expect(recovered.value.outcomes).toContainEqual({ packageName: 'old-plugin', status: 'removed' });
    const again = await installer.execute(replacement, replacement, options);
    expect(again).toMatchObject({ ok: true, value: { plan: { summary: { removed: 0 } } } });
  });

  it('protects a game patch inside the custom directory of a plugin removed from both manifest and lock', async () => {
    const version = '1.0.0';
    const customPath = 'ThirdParty/Legacy';
    const workspace = await makeTempDir('uapkg-patch-orphan-');
    const legacy = await makeArtifact('legacy', version, { name: 'legacy', kind: 'plugin', version });
    const mesh = await makeArtifact('mesh', version, { name: 'mesh', kind: 'plugin', version });
    const installer = new Installer({
      registryCore: buildRegistryCore(
        new Map([
          [fixtureKey('legacy', version), { artifact: legacy }],
          [fixtureKey('mesh', version), { artifact: mesh }],
        ]),
        'testshortid',
      ),
      config: buildConfig(),
    });
    const initial = buildLockfile({ legacy: { version, sha256: legacy.sha256 } });
    const manifest = ProjectManifestSchema.parse({
      name: 'game',
      kind: 'project',
      version,
      dependencies: { legacy: { version, path: customPath } },
    });
    expect(await installer.execute(initial, null, { manifestRoot: workspace, manifest })).toMatchObject({
      ok: true,
      value: { failed: [] },
    });

    const upstream = buildLockfile({ mesh: { version, sha256: mesh.sha256 } });
    const meshEntry = upstream.packages[PackageNameSchema.parse('mesh')];
    const registryId = createHash('sha256').update('testshortid').digest('hex');
    const patch = serializePluginPatch(patchBase('mesh', meshEntry, registryId), [
      {
        path: 'added.txt',
        binary: false,
        before: null,
        after: patchHash('included\n'),
        body: '--- /dev/null\n+++ b/added.txt\n@@ -0,0 +1 @@\n+included\n',
      },
    ]);
    const path = customPath + '/mesh.patch';
    await writeFile(join(workspace, path), patch);
    const locked = LockfileSchema.parse({
      lockfileVersion: 3,
      packages: {
        mesh: { ...meshEntry, patch: { path, digest: patchHash(patch), binaryDigests: {}, registryId } },
      },
    });
    const unsafePatch = {
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: 'PROJECT_PATCH_INVALID', message: expect.stringContaining(customPath) }),
      ],
    };
    expect(await installer.execute(locked, locked, { manifestRoot: workspace })).toMatchObject(unsafePatch);
    const unusedDeclaration = ProjectManifestSchema.parse({
      ...manifest,
      dependencies: { mesh: { version } },
      patchedDependencies: { 'mesh@0.9.0': path },
    });
    for (const dryRun of [true, false]) {
      expect(
        await installer.execute(upstream, null, { manifestRoot: workspace, manifest: unusedDeclaration, dryRun }),
      ).toMatchObject(unsafePatch);
    }
    expect(await readFile(join(workspace, path), 'utf8')).toBe(patch);
    expect(existsSync(join(workspace, 'Plugins/uapkg/mesh'))).toBe(false);
  });

  it('retains the receipt after a failed removal and refuses to delete another directory at the same installed path', async () => {
    const name = 'mesh';
    const version = '1.0.0';
    const artifact = await makeArtifact(name, version, { name, version, kind: 'plugin' });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey(name, version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    const locked = buildLockfile({ [name]: { version, sha256: artifact.sha256 } });
    const empty = buildLockfile({});
    const workspace = await makeTempDir('uapkg-owned-remove-');
    await installer.execute(locked, null, { manifestRoot: workspace, rootDependencies: [name] });
    const owned = await installer.getVerifiedRelease(locked, workspace, name);
    const original = join(workspace, 'original-directory');
    await rename(owned.installedPath, original);
    await mkdir(owned.installedPath);
    await writeFile(join(owned.installedPath, 'uapkg.json'), JSON.stringify({ name, version, kind: 'plugin' }));
    const options = { manifestRoot: workspace, rootDependencies: [] };
    expect(await installer.execute(empty, locked, options)).toMatchObject({ ok: true, value: { failed: [name] } });
    expect(await installer.execute(empty, empty, options)).toMatchObject({ ok: true, value: { failed: [name] } });
    expect(existsSync(join(owned.installedPath, 'uapkg.json'))).toBe(true);
    await rename(owned.installedPath, join(workspace, 'unmanaged-directory'));
    await rename(original, owned.installedPath);
    expect(await installer.execute(empty, empty, options)).toMatchObject({
      ok: true,
      value: { failed: [], outcomes: [{ packageName: name, status: 'removed' }] },
    });
    expect(existsSync(owned.installedPath)).toBe(false);
  });
  it('retains a verified release across unchanged installs and snapshots its archived bytes independently of local edits', async () => {
    const name = 'mesh';
    const artifact = await makeArtifact(name, '1.0.0', { kind: 'plugin', name, version: '1.0.0' });
    const fixtures = new Map([[fixtureKey(name, '1.0.0'), { artifact }]]);
    const lockfile = buildLockfile({ [name]: { version: '1.0.0', sha256: artifact.sha256 } });
    const workspace = await makeTempDir('uapkg-retry-');
    const options = { manifestRoot: workspace, rootDependencies: [name] };
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(),
    });
    const installed = await installer.execute(lockfile, null, options);
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    const stateIgnore = join(workspace, '.uapkg/state/.gitignore');
    expect(await readFile(stateIgnore, 'utf8')).toBe('*\n');
    await rm(stateIgnore); // A receipt from an older client has no nested ignore rule.
    expect((await installer.execute(lockfile, lockfile, { ...options, dryRun: true })).ok).toBe(true);
    expect(existsSync(stateIgnore)).toBe(false);
    const original = await installer.getVerifiedRelease(lockfile, workspace, name);
    expect(original.activationId).toBe(installed.value.verifiedReleases[0].activationId);
    await writeFile(join(original.installedPath, 'payload.txt'), 'locally edited');
    artifacts.clear();
    const retried = await installer.execute(lockfile, lockfile, options);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.value.outcomes).toEqual([{ packageName: name, status: 'unchanged' }]);
    expect(await readFile(stateIgnore, 'utf8')).toBe('*\n');
    expect(retried.value.verifiedReleases).toEqual([original]);
    let temporaryPath = '';
    const contents = await installer.withVerifiedSnapshot(original, async (root) => {
      temporaryPath = root;
      return readFile(join(root, 'payload.txt'), 'utf8');
    });
    expect(contents).toBe('content of mesh@1.0.0');
    expect(existsSync(temporaryPath)).toBe(false);
    const redirected = new Installer({
      registryCore: buildRegistryCore(fixtures, 'other-registry'),
      config: buildConfig(),
    });
    await expect(redirected.getVerifiedRelease(lockfile, workspace, name)).rejects.toThrow('Run "uapkg install"');
    await writeFile(original.archivePath, 'replacement');
    await expect(installer.withVerifiedSnapshot(original, async () => true)).rejects.toThrow('archive changed');
    await expect(installer.getVerifiedRelease(lockfile, workspace, name)).rejects.toThrow('Run "uapkg install"');
  });

  it('starts a distinct lifecycle activation when the same verified release is removed and installed again', async () => {
    const name = 'mesh';
    const version = '1.0.0';
    const artifact = await makeArtifact(name, version, { kind: 'plugin', name, version });
    const fixtures = new Map([[fixtureKey(name, version), { artifact }]]);
    const installer = new Installer({
      registryCore: buildRegistryCore(fixtures, 'testshortid'),
      config: buildConfig(),
    });
    const lock = buildLockfile({ [name]: { version, sha256: artifact.sha256 } });
    const empty = buildLockfile({});
    const options = { manifestRoot: await makeTempDir('uapkg-reactivate-'), rootDependencies: [name] };
    expect((await installer.execute(lock, null, options)).ok).toBe(true);
    const before = await installer.getVerifiedRelease(lock, options.manifestRoot, name);
    expect((await installer.execute(empty, lock, { ...options, rootDependencies: [] })).ok).toBe(true);
    await expect(installer.getVerifiedRelease(lock, options.manifestRoot, name)).rejects.toThrow('Run "uapkg install"');
    expect((await installer.execute(lock, empty, options)).ok).toBe(true);
    const after = await installer.getVerifiedRelease(lock, options.manifestRoot, name);
    expect(after.activationId).not.toBe(before.activationId);
    expect({ ...after, activationId: before.activationId }).toEqual(before);
  });
  it('finishes a progress subscription attached before execution', async () => {
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map(), 'testshortid'),
      config: buildConfig(),
    });
    const progress = installer.getStatusStream()[Symbol.asyncIterator]();
    const first = progress.next();
    const manifestRoot = await makeTempDir('uapkg-progress-');
    const result = await installer.execute(buildLockfile({}), null, { manifestRoot, dryRun: true });
    expect(result.ok).toBe(true);
    expect((await first).done).toBe(false);
    expect((await progress.next()).done).toBe(true);
  });

  it('finishes progress when the registry rejects the install plan', async () => {
    const fixture = await makeArtifact('mesh', '1.0.0', { name: 'mesh', version: '1.0.0', kind: 'plugin' });
    const registryCore = buildRegistryCore(
      new Map([[fixtureKey('mesh', '1.0.0'), { artifact: fixture }]]),
      'testshortid',
    );
    const installer = new Installer({ registryCore, config: buildConfig() });
    const manifestRoot = await makeTempDir('uapkg-progress-');
    const execution = installer.execute(buildLockfile({ mesh: { version: '2.0.0', sha256: fixture.sha256 } }), null, {
      manifestRoot,
    });
    const last = installer.getStatusStream()[Symbol.asyncIterator]().next();
    const result = await execution;
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain('INSTALL_VERSION_NOT_IN_REGISTRY');
    expect((await last).done).toBe(true);
  });

  it('installs and removes a scoped dependency without touching a flat project plugin', async () => {
    const name = '@studio/mesh';
    const version = '1.0.0';
    const artifact = await makeArtifact(
      name,
      version,
      { name, version, kind: 'plugin' },
      { 'StudioMesh.uplugin': '{}' },
    );
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map([[fixtureKey(name, version), { artifact }]]), 'testshortid'),
      config: buildConfig(),
    });
    const manifestRoot = await makeTempDir('uapkg-scoped-');
    const manifest = ProjectManifestSchema.parse({
      name: 'game',
      kind: 'project',
      version,
      dependencies: { [name]: '*' },
    });
    const lockfile = buildLockfile({ [name]: { version, sha256: artifact.sha256 } });
    const options = { manifestRoot, manifest, rootDependencies: [name] };
    const flat = join(manifestRoot, 'Plugins', name);
    const managed = join(manifestRoot, 'Plugins/uapkg/@studio/mesh');
    await mkdir(flat, { recursive: true });
    await writeFile(join(flat, 'Local.uplugin'), '{}');

    expect(await installer.execute(lockfile, null, options)).toMatchObject({
      ok: true,
      value: { installed: [name], verifiedReleases: [{ installedPath: managed }] },
    });
    expect(await readFile(join(managed, 'payload.txt'), 'utf8')).toBe('content of @studio/mesh@1.0.0');
    expect(await installer.execute(lockfile, lockfile, options)).toMatchObject({
      ok: true,
      value: { outcomes: [{ packageName: name, status: 'unchanged' }] },
    });
    expect(await installer.execute(buildLockfile({}), lockfile, { manifestRoot })).toMatchObject({
      ok: true,
      value: { outcomes: [{ packageName: name, status: 'removed' }] },
    });
    expect(existsSync(managed)).toBe(false);
    expect(await readFile(join(flat, 'Local.uplugin'), 'utf8')).toBe('{}');
  });

  it('rejects a custom destination overlapping the default destination of another package', async () => {
    const manifestRoot = await makeTempDir('uapkg-path-overlap-');
    const version = '1.0.0';
    const entry = { version, sha256: 'a'.repeat(64) };
    const lockfile = buildLockfile({ mesh: entry, other: entry });
    const manifest = ProjectManifestSchema.parse({
      name: 'game',
      kind: 'project',
      version,
      dependencies: { mesh: version, other: { version, path: 'Plugins/uapkg/mesh/Other' } },
    });
    const installer = new Installer({
      registryCore: buildRegistryCore(new Map(), 'testshortid'),
      config: buildConfig(),
    });
    const result = await installer.execute(lockfile, null, { manifestRoot, manifest, dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('overlapping plugin installation path') }),
    );
    expect(existsSync(join(manifestRoot, 'Plugins'))).toBe(false);
  });

  it('installs a verified root and its verified dependency', async () => {
    const childArtifact = await makeArtifact('child-pkg', '1.0.0', {
      name: 'child-pkg',
      version: '1.0.0',
      kind: 'plugin',
    });
    const rootArtifact = await makeArtifact('root-pkg', '1.0.0', {
      name: 'root-pkg',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { 'child-pkg': '^1.0.0' },
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [fixtureKey('root-pkg', '1.0.0'), { artifact: rootArtifact, recordDependencies: { 'child-pkg': '^1.0.0' } }],
      [fixtureKey('child-pkg', '1.0.0'), { artifact: childArtifact }],
    ]);
    const lockfile = buildLockfile({
      'root-pkg': {
        version: '1.0.0',
        sha256: rootArtifact.sha256,
        dependencies: { 'child-pkg': '1.0.0' },
      },
      'child-pkg': { version: '1.0.0', sha256: childArtifact.sha256 },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['root-pkg']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.value.installed].sort()).toEqual(['child-pkg', 'root-pkg']);
    expect(result.value.failed).toEqual([]);
    expect(result.value.skipped).toEqual([]);
    expect(result.value.incompleteClosure).toEqual([]);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'root-pkg', 'uapkg.json'))).toBe(true);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'child-pkg', 'uapkg.json'))).toBe(true);
  });

  it('installs a redirected archive only after size, digest, and packaged claims verify', async () => {
    const directArtifact = await makeArtifact('redirected-pkg', '1.0.0', {
      name: 'redirected-pkg',
      version: '1.0.0',
      kind: 'plugin',
    });
    const directPath = new URL(directArtifact.url).pathname;
    const redirectPath = '/releases/download/v1.0.0/redirected-pkg-1.0.0.tgz';
    redirects.set(redirectPath, directPath);
    const artifact = { ...directArtifact, url: `${baseUrl}${redirectPath}` };
    const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey('redirected-pkg', '1.0.0'), { artifact }]]);
    const lockfile = buildLockfile({
      'redirected-pkg': { version: '1.0.0', sha256: artifact.sha256 },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['redirected-pkg']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.installed).toEqual(['redirected-pkg']);
    expect(result.value.failed).toEqual([]);
    expect(await readFile(join(manifestRoot, 'Plugins', 'uapkg', 'redirected-pkg', 'payload.txt'), 'utf8')).toBe(
      'content of redirected-pkg@1.0.0',
    );
  });

  it('rejects a package whose archive declares a dependency the registry omitted', async () => {
    const artifact = await makeArtifact('lying-pkg', '1.0.0', {
      name: 'lying-pkg',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { hidden: '^9.0.0' },
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey('lying-pkg', '1.0.0'), { artifact }]]);
    const lockfile = buildLockfile({ 'lying-pkg': { version: '1.0.0', sha256: artifact.sha256 } });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['lying-pkg']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.failed).toEqual(['lying-pkg']);
    expect(result.value.installed).toEqual([]);
    expect(
      result.diagnostics.some((diagnostic) => (diagnostic.code as string) === 'INSTALL_MANIFEST_CLAIMS_MISMATCH'),
    ).toBe(true);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'lying-pkg'))).toBe(false);
  });

  it('never admits an edge injected by the registry when the archive lacks it', async () => {
    const injectedArtifact = await makeArtifact('injected-dep', '1.0.0', {
      name: 'injected-dep',
      version: '1.0.0',
      kind: 'plugin',
    });
    const parentArtifact = await makeArtifact('clean-parent', '1.0.0', {
      name: 'clean-parent',
      version: '1.0.0',
      kind: 'plugin',
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [
        fixtureKey('clean-parent', '1.0.0'),
        { artifact: parentArtifact, recordDependencies: { 'injected-dep': '^1.0.0' } },
      ],
      [fixtureKey('injected-dep', '1.0.0'), { artifact: injectedArtifact }],
    ]);
    const lockfile = buildLockfile({
      'clean-parent': {
        version: '1.0.0',
        sha256: parentArtifact.sha256,
        dependencies: { 'injected-dep': '1.0.0' },
      },
      'injected-dep': { version: '1.0.0', sha256: injectedArtifact.sha256 },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['clean-parent']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Parent fails (registry claims an extra dependency), so the injected edge is never trusted.
    expect(result.value.failed).toEqual(['clean-parent']);
    expect(result.value.skipped).toEqual(['injected-dep']);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'injected-dep'))).toBe(false);
  });

  it('keeps a shared dependency eligible through its verified parent when another parent fails', async () => {
    const sharedArtifact = await makeArtifact('shared-dep', '1.0.0', {
      name: 'shared-dep',
      version: '1.0.0',
      kind: 'plugin',
    });
    const badParentArtifact = await makeArtifact('bad-parent', '1.0.0', {
      name: 'bad-parent',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { 'shared-dep': '^1.0.0', smuggled: '^1.0.0' },
    });
    const goodParentArtifact = await makeArtifact('good-parent', '1.0.0', {
      name: 'good-parent',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { 'shared-dep': '^1.0.0' },
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [
        fixtureKey('bad-parent', '1.0.0'),
        { artifact: badParentArtifact, recordDependencies: { 'shared-dep': '^1.0.0' } },
      ],
      [
        fixtureKey('good-parent', '1.0.0'),
        { artifact: goodParentArtifact, recordDependencies: { 'shared-dep': '^1.0.0' } },
      ],
      [fixtureKey('shared-dep', '1.0.0'), { artifact: sharedArtifact }],
    ]);
    const lockfile = buildLockfile({
      'bad-parent': {
        version: '1.0.0',
        sha256: badParentArtifact.sha256,
        dependencies: { 'shared-dep': '1.0.0' },
      },
      'good-parent': {
        version: '1.0.0',
        sha256: goodParentArtifact.sha256,
        dependencies: { 'shared-dep': '1.0.0' },
      },
      'shared-dep': { version: '1.0.0', sha256: sharedArtifact.sha256 },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['bad-parent', 'good-parent']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.failed).toEqual(['bad-parent']);
    expect(result.value.installed).toEqual([]);
    expect([...result.value.prepared!].sort()).toEqual(['good-parent', 'shared-dep']);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'shared-dep', 'uapkg.json'))).toBe(false);
  });

  it('fails a package whose byte count differs from the registry size', async () => {
    const artifact = await makeArtifact('size-mismatch', '1.0.0', {
      name: 'size-mismatch',
      version: '1.0.0',
      kind: 'plugin',
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [fixtureKey('size-mismatch', '1.0.0'), { artifact: { ...artifact, size: artifact.size + 1 } }],
    ]);
    const lockfile = buildLockfile({
      'size-mismatch': { version: '1.0.0', sha256: artifact.sha256 },
    });

    const { result } = await runInstall(fixtures, lockfile, ['size-mismatch']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.failed).toEqual(['size-mismatch']);
    expect(result.diagnostics.some((diagnostic) => (diagnostic.code as string) === 'INSTALL_SIZE_MISMATCH')).toBe(true);
  });

  it('fails a package whose bytes do not match the pinned hash', async () => {
    const artifact = await makeArtifact('hash-mismatch', '1.0.0', {
      name: 'hash-mismatch',
      version: '1.0.0',
      kind: 'plugin',
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey('hash-mismatch', '1.0.0'), { artifact }]]);
    // Lockfile pins a different digest than the served bytes.
    const lockfile = buildLockfile({
      'hash-mismatch': { version: '1.0.0', sha256: 'c'.repeat(64) },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['hash-mismatch']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.failed).toEqual(['hash-mismatch']);
    expect(existsSync(join(manifestRoot, 'Plugins', 'uapkg', 'hash-mismatch'))).toBe(false);
  });

  it('treats a corrupt archive as a failure, never a silent success', async () => {
    const garbage = Buffer.from('this is definitely not a gzip archive');
    const artifact = serveRawArtifact('corrupt-pkg', '1.0.0', garbage);
    const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey('corrupt-pkg', '1.0.0'), { artifact }]]);
    const lockfile = buildLockfile({
      'corrupt-pkg': { version: '1.0.0', sha256: artifact.sha256 },
    });

    const { result } = await runInstall(fixtures, lockfile, ['corrupt-pkg']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.failed).toEqual(['corrupt-pkg']);
    expect(result.value.installed).toEqual([]);
  });

  it.each(['reduced', 'rich'] as const)(
    'rejects private: true from a public registry with %s metadata even when the record agrees',
    async (format) => {
      const shortId = 'publicshort';
      await writeRegistryMeta(shortId, 'public', 1, format);
      const artifact = await makeArtifact('private-pkg', '1.0.0', {
        name: 'private-pkg',
        version: '1.0.0',
        kind: 'plugin',
        private: true,
      });
      const fixtures = new Map<string, RegistryFixtureVersion>([
        [fixtureKey('private-pkg', '1.0.0'), { artifact, recordPrivate: true }],
      ]);
      const lockfile = buildLockfile({
        'private-pkg': { version: '1.0.0', sha256: artifact.sha256 },
      });

      const { result } = await runInstall(fixtures, lockfile, ['private-pkg'], shortId);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.failed).toEqual(['private-pkg']);
      expect(
        result.diagnostics.some(
          (diagnostic) => (diagnostic.code as string) === 'INSTALL_PRIVATE_PACKAGE_IN_PUBLIC_REGISTRY',
        ),
      ).toBe(true);
    },
  );

  it.each(['reduced', 'rich'] as const)(
    'allows private: true without gitTree from a private registry with %s metadata when the record agrees',
    async (format) => {
      const shortId = 'privateshort';
      await writeRegistryMeta(shortId, 'private', 1, format);
      const artifact = await makeArtifact('private-ok', '1.0.0', {
        name: 'private-ok',
        version: '1.0.0',
        kind: 'plugin',
        private: true,
      });
      const fixtures = new Map<string, RegistryFixtureVersion>([
        [fixtureKey('private-ok', '1.0.0'), { artifact, recordPrivate: true, omitGitTree: true }],
      ]);
      const lockfile = buildLockfile({ 'private-ok': { version: '1.0.0', sha256: artifact.sha256 } });

      const { result } = await runInstall(fixtures, lockfile, ['private-ok'], shortId);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.installed).toEqual(['private-ok']);
    },
  );

  it.each(['reduced', 'rich'] as const)(
    'rejects a public registry version that omits gitTree with %s metadata',
    async (format) => {
      const shortId = 'publicnotree';
      await writeRegistryMeta(shortId, 'public', 1, format);
      const artifact = await makeArtifact('no-tree', '1.0.0', {
        name: 'no-tree',
        version: '1.0.0',
        kind: 'plugin',
      });
      const fixtures = new Map<string, RegistryFixtureVersion>([
        [fixtureKey('no-tree', '1.0.0'), { artifact, omitGitTree: true }],
      ]);
      const lockfile = buildLockfile({ 'no-tree': { version: '1.0.0', sha256: artifact.sha256 } });

      const { result } = await runInstall(fixtures, lockfile, ['no-tree'], shortId);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(
        result.diagnostics.some(
          (diagnostic) => (diagnostic.code as string) === 'INSTALL_PUBLIC_REGISTRY_GITTREE_REQUIRED',
        ),
      ).toBe(true);
    },
  );

  it('fails closed when the registry metadata file is absent', async () => {
    const shortId = 'missingmeta';
    const artifact = await makeArtifact('missing-meta-pkg', '1.0.0', {
      name: 'missing-meta-pkg',
      version: '1.0.0',
      kind: 'plugin',
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([[fixtureKey('missing-meta-pkg', '1.0.0'), { artifact }]]);
    const lockfile = buildLockfile({ 'missing-meta-pkg': { version: '1.0.0', sha256: artifact.sha256 } }, 'studio');

    const { result } = await runInstall(fixtures, lockfile, ['missing-meta-pkg'], shortId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const diagnostic = result.diagnostics.find((item) => (item.code as string) === 'INSTALL_REGISTRY_META_INVALID');
    expect(diagnostic?.message).toContain('registry "studio"');
    expect(diagnostic?.message).not.toContain(shortId);
  });

  it.each(['reduced', 'rich'] as const)(
    'fails closed when %s registry metadata uses an unknown schema version',
    async (format) => {
      const shortId = 'futuremeta';
      await writeRegistryMeta(shortId, 'private', 2, format);
      const artifact = await makeArtifact('future-meta-pkg', '1.0.0', {
        name: 'future-meta-pkg',
        version: '1.0.0',
        kind: 'plugin',
      });
      const fixtures = new Map<string, RegistryFixtureVersion>([
        [fixtureKey('future-meta-pkg', '1.0.0'), { artifact }],
      ]);
      const lockfile = buildLockfile({
        'future-meta-pkg': { version: '1.0.0', sha256: artifact.sha256 },
      });

      const { result } = await runInstall(fixtures, lockfile, ['future-meta-pkg'], shortId);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(
        result.diagnostics.some((diagnostic) => (diagnostic.code as string) === 'INSTALL_REGISTRY_META_INVALID'),
      ).toBe(true);
    },
  );

  it('reports an incomplete closure through every ancestor of a failed child', async () => {
    const brokenChildBytes = Buffer.from('broken child bytes');
    const childArtifact = serveRawArtifact('broken-child', '1.0.0', brokenChildBytes);
    const parentArtifact = await makeArtifact('sturdy-parent', '1.0.0', {
      name: 'sturdy-parent',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { 'broken-child': '^1.0.0' },
    });
    const rootArtifact = await makeArtifact('sturdy-root', '1.0.0', {
      name: 'sturdy-root',
      version: '1.0.0',
      kind: 'plugin',
      dependencies: { 'sturdy-parent': '^1.0.0' },
    });
    const fixtures = new Map<string, RegistryFixtureVersion>([
      [
        fixtureKey('sturdy-root', '1.0.0'),
        { artifact: rootArtifact, recordDependencies: { 'sturdy-parent': '^1.0.0' } },
      ],
      [
        fixtureKey('sturdy-parent', '1.0.0'),
        { artifact: parentArtifact, recordDependencies: { 'broken-child': '^1.0.0' } },
      ],
      [fixtureKey('broken-child', '1.0.0'), { artifact: childArtifact }],
    ]);
    const lockfile = buildLockfile({
      'sturdy-root': { version: '1.0.0', sha256: rootArtifact.sha256, dependencies: { 'sturdy-parent': '1.0.0' } },
      'sturdy-parent': {
        version: '1.0.0',
        sha256: parentArtifact.sha256,
        dependencies: { 'broken-child': '1.0.0' },
      },
      'broken-child': { version: '1.0.0', sha256: childArtifact.sha256 },
    });

    const { result, manifestRoot } = await runInstall(fixtures, lockfile, ['sturdy-root']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.transaction).toBe('unchanged');
    expect(result.value.installed).toEqual([]);
    expect([...result.value.prepared!].sort()).toEqual(['sturdy-parent', 'sturdy-root']);
    for (const name of ['sturdy-parent', 'sturdy-root', 'broken-child']) {
      expect(existsSync(join(manifestRoot, 'Plugins/uapkg', name))).toBe(false);
      expect(existsSync(installedReceiptPath(manifestRoot, name))).toBe(false);
    }
    expect(result.value.failed).toEqual(['broken-child']);
    expect([...result.value.incompleteClosure].sort()).toEqual(['sturdy-parent', 'sturdy-root']);
  });
});

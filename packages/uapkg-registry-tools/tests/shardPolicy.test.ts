import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { PackageRegistryManifestSchema, RegistryVersionSchema } from '@uapkg/registry-schema';
import { expect, it } from 'vite-plus/test';
import { RegistryTools } from '../src/index.ts';

const source = { type: 'git' as const, url: 'https://example.test/mesh' };
const release = RegistryVersionSchema.parse({
  meta: { publishedAt: 42 },
  releaseFiles: {
    package: { url: 'https://example.test/mesh.tgz', integrity: { hash: `sha256:${'a'.repeat(64)}`, size: 10 } },
  },
});
const request = {
  packageName: PackageNameSchema.parse('mesh'),
  version: PackageVersionSchema.parse('1.0.0'),
  packageSource: source,
  registryVersion: release,
  createPackageManifestIfMissing: true,
};

it('preserves a single kind across creating, adding and removing versions', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-shard-kind-'));
  try {
    const tools = new RegistryTools({ cwd, policy: { removals: 'allow-version-remove' } });
    const { packageName, version } = request;
    const file = join(cwd, 'packages/m/mesh.json');
    expect((await tools.addPackageVersion({ ...request, kind: 'shard' })).ok).toBe(true);
    const next = { ...request, version: PackageVersionSchema.parse('2.0.0') };
    expect((await tools.addPackageVersion(next)).ok).toBe(true);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.kind).toBe('shard');
    expect(saved.versions).toEqual({ '1.0.0': release, '2.0.0': release });
    expect(await tools.listPackages()).toMatchObject({ ok: true, value: [{ kind: 'shard', versionCount: 2 }] });
    expect((await tools.addPackageVersion({ ...next, kind: 'plugin', overwriteExistingVersion: true })).ok).toBe(false);
    expect((await tools.removePackageVersion({ packageName, version })).ok).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...saved, versions: { '2.0.0': release } });

    // Older package records without kind always identify plugins.
    await writeFile(file, JSON.stringify({ name: packageName, packageSource: source, versions: { '2.0.0': release } }));
    expect((await tools.planAddPackageVersion({ ...request, kind: 'shard' })).ok).toBe(false);
    expect(await tools.planAddPackageVersion(request)).toMatchObject({
      ok: true,
      value: { nextManifest: { kind: 'plugin' } },
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('checks shard ranges against shard releases and applies the registry policy to transitive edges', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-shard-policy-'));
  try {
    const tools = new RegistryTools({ cwd });
    const target = PackageRegistryManifestSchema.parse({
      name: 'counter',
      kind: 'shard',
      packageSource: source,
      versions: { '2.0.0': release },
    });
    expect((await tools.writePackageManifest(target)).ok).toBe(true);
    expect(
      (await tools.writePackageManifest({ ...target, name: PackageNameSchema.parse('widget'), kind: 'plugin' })).ok,
    ).toBe(true);
    const plan = (edges: Record<string, unknown>, kind?: 'plugin' | 'shard') =>
      tools.planAddPackageVersion({
        ...request,
        kind,
        registryVersion: RegistryVersionSchema.parse({ ...release, ...edges }),
      });
    expect((await plan({ dependencies: { counter: '^2' } }, 'shard')).ok).toBe(true);
    expect((await plan({ dependencies: { counter: '^2', widget: '^2' } })).ok).toBe(true);
    expect((await plan({ dependencies: { widget: '^2' } }, 'shard')).ok).toBe(false);
    expect((await plan({ dependencies: { widget: '^2' } })).ok).toBe(true);
    expect((await plan({ dependencies: { counter: '^2' } })).ok).toBe(true);
    expect((await plan({ dependencies: { counter: '^1' } })).ok).toBe(false);
    expect((await plan({ peerDependencies: { widget: '^2' } })).ok).toBe(true);
    expect((await plan({ peerDependencies: { widget: '^1' } })).ok).toBe(false);
    expect((await plan({ peerDependencies: { counter: '^2' } })).ok).toBe(false);
    expect((await plan({ peerDependencies: { missing: '*' } })).ok).toBe(false);
    expect((await plan({ dependencies: { counter: { version: '^2', registry: 'private' } } })).ok).toBe(false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

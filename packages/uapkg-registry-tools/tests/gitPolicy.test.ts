import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { PackageRegistryManifestSchema, RegistryVersionSchema } from '@uapkg/registry-schema';
import { expect, it } from 'vite-plus/test';
import { RegistryTools } from '../src/index.ts';

it('enforces Git submission policy only on the new version and skips Git reachability', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'uapkg-git-policy-'));
  try {
    const source = { type: 'git' as const, url: 'https://example.test/mesh' };
    const makeVersion = (git: boolean) =>
      RegistryVersionSchema.parse({
        meta: { publishedAt: 42 },
        ...(git ? { dependencies: { widget: { git: 'https://example.test/widget.git' } } } : {}),
        releaseFiles: {
          package: { url: 'https://example.test/mesh.tgz', integrity: { hash: `sha256:${'a'.repeat(64)}`, size: 10 } },
        },
      });
    const packageName = PackageNameSchema.parse('mesh');
    const request = {
      packageName,
      version: PackageVersionSchema.parse('1.0.0'),
      packageSource: source,
      registryVersion: makeVersion(true),
      createPackageManifestIfMissing: true,
    };
    const allowed = new RegistryTools({ cwd });
    expect((await allowed.planAddPackageVersion(request)).ok).toBe(true);
    const denied = new RegistryTools({ cwd, policy: { allowGitDependencies: false } });
    expect((await denied.planAddPackageVersion(request)).diagnostics.map((d) => d.code)).toContain(
      'REGISTRY_TOOLS_GIT_DEPENDENCY_DENIED',
    );
    const gitShard = {
      ...request,
      registryVersion: RegistryVersionSchema.parse({
        ...makeVersion(false),
        dependencies: { common: { git: 'https://example.test/common.git' } },
      }),
    };
    expect((await allowed.planAddPackageVersion(gitShard)).ok).toBe(true);
    expect((await denied.planAddPackageVersion(gitShard)).diagnostics).toMatchObject([
      { code: 'REGISTRY_TOOLS_GIT_DEPENDENCY_DENIED', data: { bucket: 'dependencies', dependency: 'common' } },
    ]);
    const previous = PackageRegistryManifestSchema.parse({
      name: packageName,
      packageSource: source,
      versions: { '1.0.0': makeVersion(true) },
    });
    expect((await allowed.writePackageManifest(previous)).ok).toBe(true);
    const next = await denied.planAddPackageVersion({
      ...request,
      version: PackageVersionSchema.parse('2.0.0'),
      registryVersion: makeVersion(false),
    });
    expect(next.ok, JSON.stringify(next.diagnostics)).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

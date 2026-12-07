import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { expect, it } from 'vite-plus/test';
import { RegistryTools } from '../src/index.ts';

it('rejects overrides in an extracted submission independently of the declared manifest kind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uapkg-official-overrides-'));
  try {
    const name = PackageNameSchema.parse('mesh');
    const version = PackageVersionSchema.parse('1.0.0');
    const file = join(dir, 'uapkg.json');
    const tools = new RegistryTools({ cwd: dir });
    const request = { extractedPackageDir: dir, expectedPackageName: name, expectedVersion: version };
    await writeFile(file, JSON.stringify({ name, version, kind: 'plugin' }));
    expect((await tools.validateOfficialRegistryPolicy(request)).ok).toBe(true);

    for (const kind of ['plugin', 'project']) {
      await writeFile(file, JSON.stringify({ name, version, kind, overrides: { shared: '2.0.0' } }));
      const result = await tools.validateOfficialRegistryPolicy(request);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatchObject([
        {
          code: 'REGISTRY_TOOLS_OFFICIAL_POLICY_VIOLATION',
          data: { rule: 'manifest-invalid', detail: 'overrides: Overrides are not allowed in plugin manifests' },
        },
      ]);
    }
    for (const patchedDependencies of [{}, null]) {
      await writeFile(file, JSON.stringify({ name, version, kind: 'plugin', patchedDependencies }));
      expect(await tools.validateOfficialRegistryPolicy(request)).toMatchObject({
        ok: false,
        diagnostics: [
          {
            data: {
              detail:
                "patchedDependencies: Move patchedDependencies to the project's uapkg.json. Store the .patch files in that project.",
            },
          },
        ],
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

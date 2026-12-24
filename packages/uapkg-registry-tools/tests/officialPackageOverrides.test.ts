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
    expect(await tools.validateOfficialRegistryPolicy({ ...request, expectedKind: 'shard' })).toMatchObject({
      ok: false,
      diagnostics: [{ data: { rule: 'kind-mismatch' } }],
    });
    await writeFile(file, JSON.stringify({ name, version, kind: 'shard', shardType: 'embedded' }));
    expect((await tools.validateOfficialRegistryPolicy({ ...request, expectedKind: 'shard' })).ok).toBe(true);
    expect(await tools.validateOfficialRegistryPolicy(request)).toMatchObject({
      ok: false,
      diagnostics: [{ data: { rule: 'kind-mismatch' } }],
    });

    for (const kind of ['plugin', 'shard']) {
      await writeFile(
        file,
        JSON.stringify({
          name,
          version,
          kind,
          ...(kind === 'shard' && { shardType: 'embedded' }),
          overrides: { shared: '2.0.0' },
        }),
      );
      const result = await tools.validateOfficialRegistryPolicy(request);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatchObject([
        {
          code: 'REGISTRY_TOOLS_OFFICIAL_POLICY_VIOLATION',
          data: { rule: 'manifest-invalid', detail: 'overrides: Overrides are not allowed in plugin manifests' },
        },
      ]);
    }
    for (const fields of [
      { kind: 'project' },
      { kind: 'plugin', dependencies: { tool: 'local:../Tool' } },
      { kind: 'plugin', dependencies: { tool: { version: '*', registry: 'other' } } },
      { kind: 'shard', shardType: 'embedded', dependencies: { tool: { git: 'https://example.test/tool.git' } } },
    ]) {
      await writeFile(file, JSON.stringify({ name, version, ...fields }));
      expect(
        (
          await tools.validateOfficialRegistryPolicy({
            ...request,
            expectedKind: fields.kind === 'shard' ? 'shard' : 'plugin',
          })
        ).ok,
      ).toBe(false);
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

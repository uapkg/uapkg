import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import type { RegistryIdentifier } from '@uapkg/common-schema';
import { createGitErrorDiagnostic, fail } from '@uapkg/diagnostics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getRegistryMetadataPath, getRegistryRepoPath } from '../src/paths/RegistryPaths.ts';
import { Registry } from '../src/registry/Registry.ts';
import { RegistryPackageReader } from '../src/registry/RegistryPackageReader.ts';
import { RegistryUpdater } from '../src/registry/RegistryUpdater.ts';
import {
  registryMetaFixture,
  type RegistryMetaFixtureFormat,
} from '../../uapkg-registry-schema/tests/fixtures/registryMetaFixture.ts';

const shortId = 'schema-context-test';
const previousProfileHome = process.env[INTERNAL_PROFILE_HOME_ENV];
let profileHome: string;

beforeEach(async () => {
  profileHome = await mkdtemp(join(tmpdir(), 'uapkg-registry-schema-context-'));
  process.env[INTERNAL_PROFILE_HOME_ENV] = profileHome;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousProfileHome === undefined) delete process.env[INTERNAL_PROFILE_HOME_ENV];
  else process.env[INTERNAL_PROFILE_HOME_ENV] = previousProfileHome;
  await rm(profileHome, { recursive: true, force: true });
});

it('reports a missing package without a cache ID when the reader has no configured name', async () => {
  const result = await new RegistryPackageReader(shortId).readPackageManifest('missing');

  expect(result.ok).toBe(false);
  expect(result.diagnostics).toMatchObject([{ code: 'PACKAGE_NOT_FOUND', data: { packageName: 'missing' } }]);
  expect(JSON.stringify(result.diagnostics)).not.toContain(shortId);
});

it.each([false, true])('names each alias when a shared sync fails (initialized cache: %s)', async (initialized) => {
  const id = 'a'.repeat(64) as RegistryIdentifier;
  const registry = Registry.create(
    'default',
    { type: 'git', url: 'https://example.test/registry', ref: { type: 'branch', value: 'main' } },
    id,
    shortId,
    'git',
    300,
  );
  registry.registerAlias('studio');
  if (initialized) {
    await mkdir(getRegistryRepoPath(shortId), { recursive: true });
    await writeFile(
      getRegistryMetadataPath(shortId),
      JSON.stringify({ registryIdentifier: id, lastRegistrySyncAt: 1 }),
    );
  }
  const update = vi
    .spyOn(RegistryUpdater.prototype, 'update')
    .mockResolvedValue(fail([createGitErrorDiagnostic('git fetch', 'unreachable', 1)]));

  const [first, second] = await Promise.all([
    registry.getPackageManifest('missing'),
    registry.getPackageManifest('missing', 'studio'),
  ]);

  expect(update).toHaveBeenCalledOnce();
  for (const [result, name] of [
    [first, 'default'],
    [second, 'studio'],
  ] as const) {
    expect(result.ok).toBe(false);
    const unreachable = {
      code: 'REGISTRY_UNREACHABLE',
      level: initialized ? 'warning' : 'error',
      message: expect.stringContaining(`"${name}" registry`),
      hint: expect.stringContaining(`uapkg registry auth ${name}'`),
      data: { registryName: name, gitExitCode: 1 },
    };
    const missing = { code: 'PACKAGE_NOT_FOUND', data: { packageName: 'missing', registry: name } };
    expect(result.diagnostics).toMatchObject(initialized ? [unreachable, missing] : [unreachable]);
  }
});

it.each([
  ['fatal: connection refused on port 443', undefined],
  ['fatal: repository path /403/robots at 127.0.0.1', undefined],
  ['remote: HTTP/1.1 503 message from a remote hook', undefined],
  ["fatal: unable to access 'https://example.test/404': The requested URL returned error: 403", 403],
  ['error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502', 502],
  ['HTTP/2 401 Unauthorized', 401],
  ['The requested URL returned error: 5000', undefined],
] as const)('uses only explicit HTTP failures in Git stderr (%s)', async (stderr, status) => {
  const url = 'https://example.test/404';
  const registry = Registry.create(
    'default',
    { type: 'git', url, ref: { type: 'branch', value: '503' } },
    'b'.repeat(64) as RegistryIdentifier,
    shortId,
    'git',
    300,
  );
  vi.spyOn(RegistryUpdater.prototype, 'update').mockResolvedValue(
    fail([createGitErrorDiagnostic(`git clone --branch 503 ${url}`, `sensitive detail\n${stderr}`, 128)]),
  );
  const result = await registry.ensureUpToDate();
  expect(result.ok).toBe(false);
  const [failure] = result.diagnostics;
  expect(failure.code).toBe('REGISTRY_UNREACHABLE');
  expect(failure.data).toMatchObject({ gitExitCode: 128 });
  if (status === undefined) expect(failure.data).not.toHaveProperty('httpStatus');
  else expect(failure.data).toHaveProperty('httpStatus', status);
  expect(JSON.stringify(failure)).not.toContain('sensitive detail');
});

describe.each(['reduced', 'rich'] as const)('RegistryPackageReader (%s metadata)', (format) => {
  it('requires gitTree for a public registry version', async () => {
    await writeRegistry('public', false, 1, format);

    const result = await new RegistryPackageReader(shortId).readPackageManifest('no-tree');

    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('SCHEMA_INVALID');
  });

  it('allows a trusted private registry version to omit gitTree', async () => {
    await writeRegistry('private', false, 1, format);

    const result = await new RegistryPackageReader(shortId).readPackageManifest('no-tree');

    expect(result.ok).toBe(true);
  });

  it('accepts a public registry version with gitTree', async () => {
    await writeRegistry('public', true, 1, format);

    const result = await new RegistryPackageReader(shortId).readPackageManifest('no-tree');

    expect(result.ok).toBe(true);
    if (result.ok) expect(Object.values(result.value.versions)[0].gitTree).toBe('a'.repeat(40));
  });

  it('fails closed when the registry metadata file is absent', async () => {
    await writeRegistry('private', false, 1, format);
    await rm(join(getRegistryRepoPath(shortId), '.uapkg', 'registry.meta.json'));

    const result = await new RegistryPackageReader(shortId).readPackageManifest('no-tree');

    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('SCHEMA_INVALID');
  });

  it('fails closed when present metadata has an unknown schema version', async () => {
    await writeRegistry('private', false, 2, format);

    const result = await new RegistryPackageReader(shortId).readPackageManifest('no-tree');

    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('SCHEMA_INVALID');
  });
});

async function writeRegistry(
  registryType: 'public' | 'private',
  includeGitTree: boolean,
  schemaVersion = 1,
  format: RegistryMetaFixtureFormat = 'reduced',
): Promise<void> {
  const repoPath = getRegistryRepoPath(shortId);
  const packagePath = join(repoPath, 'packages', 'n', 'no-tree.json');
  await mkdir(dirname(packagePath), { recursive: true });
  await mkdir(join(repoPath, '.uapkg'), { recursive: true });
  await writeFile(
    packagePath,
    JSON.stringify({
      name: 'no-tree',
      packageSource: { type: 'git', url: 'https://github.com/acme/no-tree' },
      versions: {
        '1.0.0': {
          meta: { publishedAt: 1_700_000_000 },
          ...(includeGitTree ? { gitTree: 'a'.repeat(40) } : {}),
          releaseFiles: {
            package: {
              url: 'https://example.test/no-tree.tgz',
              integrity: { hash: `sha256:${'b'.repeat(64)}`, size: 1 },
            },
          },
        },
      },
    }),
    'utf8',
  );
  await writeFile(
    join(repoPath, '.uapkg', 'registry.meta.json'),
    JSON.stringify(registryMetaFixture({ format, registryType, schemaVersion, name: 'Test registry' })),
    'utf8',
  );
}

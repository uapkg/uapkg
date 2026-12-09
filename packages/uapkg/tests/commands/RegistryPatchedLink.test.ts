import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { getRegistryRepoPath, getRegistryMetadataPath } from '@uapkg/registry-core';
import { getRegistryPackagePathSegments } from '@uapkg/registry-schema';
import { it, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { fixtureCli, patchedPluginRoundTrip } from './fixtures/patchedPluginWorkflow.ts';
import { verifyPatchInstallOptions } from './fixtures/patchInstallOptions.ts';

async function json(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

async function withRegistryProject(run: (game: string, checkout: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'uapkg-patched-registry-'));
  const game = join(root, 'game'),
    checkout = join(root, 'MeshTools');
  const archives = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const bytes = archives.get(req.url ?? '');
    if (!bytes) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  try {
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await json(join(game, 'uapkg.json'), {
      kind: 'project',
      name: 'game',
      version: '1.0.0',
      dependencies: { terrain: '1.0.0', vehicles: '1.0.0' },
    });
    await json(join(game, 'Game.uproject'), {});
    await json(join(game, '.uapkg/config.json'), {
      registries: { default: { url: url + '/catalog', ref: { type: 'branch', value: 'main' }, ttlSeconds: 86400 } },
    });
    const registry = new CompositionRoot({ cwd: game }).registryCore.getOrCreateRegistry('default');
    if (!registry.ok) throw new Error(JSON.stringify(registry.diagnostics));
    const { id, shortId } = registry.value;
    const repo = getRegistryRepoPath(shortId);
    await json(getRegistryMetadataPath(shortId), {
      registryIdentifier: id,
      lastRegistrySyncAt: Math.floor(Date.now() / 1000),
    });
    await json(join(repo, '.uapkg/registry.meta.json'), {
      schemaVersion: 1,
      registry: { id: '00000000-0000-4000-a000-000000000020', name: 'Local', registryType: 'private' },
    });
    for (const name of ['mesh', 'terrain', 'vehicles']) {
      const plugin = name === 'mesh' ? checkout : join(root, name);
      const version = name === 'mesh' ? '1.4.2' : '1.0.0';
      const dependencies = name === 'mesh' ? {} : { mesh: '^1.4.0' };
      await json(join(plugin, 'uapkg.json'), { kind: 'plugin', name, version, dependencies });
      await json(join(plugin, name + '.uplugin'), { FileVersion: 3, VersionName: version });
      await writeFile(join(plugin, 'asset.txt'), 'pristine registry asset\n');
      const archive = join(root, name + '.tgz');
      await fixtureCli(plugin, ['pack', '--outFile', archive]);
      const bytes = await readFile(archive);
      const resource = '/' + name + '.tgz';
      archives.set(resource, bytes);
      await json(join(repo, ...getRegistryPackagePathSegments(name)), {
        name,
        packageSource: { type: 'git', url: 'https://example.test/source' },
        versions: {
          [version]: {
            dependencies,
            meta: { publishedAt: 1700000000 },
            releaseFiles: {
              package: {
                url: url + resource,
                integrity: { hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length },
              },
            },
          },
        },
      });
    }
    await run(game, checkout);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

it('restores the patched registry artifact after unlink and reproduces it in a clean frozen game', async () => {
  await withRegistryProject(patchedPluginRoundTrip);
}, 120000);

it('skips unused or conflicting registry patches only for the requested install', async () => {
  await withRegistryProject(verifyPatchInstallOptions);
}, 120000);

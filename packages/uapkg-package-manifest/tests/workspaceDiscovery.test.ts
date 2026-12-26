import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { sha256 } from '@uapkg/common';
import { ManifestSchema } from '@uapkg/package-manifest-schema';
import { discoverWorkspace, findWorkspace, prepareWorkspace, readLocalPackage } from '../src/index.ts';

let root: string;
const project = { name: 'game', kind: 'project', version: '1.0.0' };
const member = (name: string) => ({ kind: 'plugin', name, version: '1.0.0' });
async function put(file: string, data: unknown) {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data));
}
async function read(workspaces: string[], fields = {}) {
  const manifest = { ...project, workspaces, ...fields };
  await put('uapkg.json', manifest);
  return discoverWorkspace(root, ManifestSchema.parse(manifest));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-discover-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('skips a physical plugin mount and its children after losing installation state', async () => {
  const path = 'Plugins/Studio/Inventory';
  await put(path + '/.uapkg-mount.json', {});
  await put(path + '/uapkg.json', member('inventory'));
  await put(path + '/Inventory.uplugin', {});
  await put(path + '/Nested/uapkg.json', { invalid: true });
  await put('Plugins/Studio/Actual/uapkg.json', member('actual'));
  for (const pattern of ['Plugins/Studio/*', 'Plugins/**']) {
    const result = await read([pattern]);
    expect(result.members.map((m) => m.original.name)).toEqual(['actual']);
    expect(result.diagnostics).toEqual([]);
  }
  await expect(readLocalPackage(root, path, 'inventory', 'plugin')).rejects.toThrow('original checkout');
});

it('orders, deduplicates and prunes matches before loading any protected manifests', async () => {
  for (const dir of ['Plugins/Game/A', 'Plugins/Game/B', 'Plugins/Tools/Utilities', 'Plugins/uapkg-tools']) {
    await put(dir + '/uapkg.json', member(dir.split('/').at(-1)!.toLowerCase()));
  }
  for (const dir of [
    'Plugins/Game/Excluded',
    'Plugins/uapkg/bad',
    'Plugins/Intermediate',
    'Plugins/Installed',
    'Plugins/Old',
    'Plugins/CustomShard',
    'Source/Test',
    '.uapkg/state/test',
    '.uapkg/preserved/backup',
    'node_modules/vendor',
  ]) {
    await put(dir + '/uapkg.json', { bad: true });
  }
  await put('.uapkg/state/installed/' + sha256('old') + '.json', { installedPath: join(root, 'Plugins/Old') });
  const path = 'Plugins/CustomShard';
  await put(
    '.uapkg/state/shard-receipts/' + sha256(process.platform === 'win32' ? path.toLowerCase() : path) + '.json',
    {},
  );
  const ctx = await read(['Plugins/Game/B', '**', '!Plugins/Game/Excluded', 'Plugins/*'], {
    overrides: { external: { version: '1.0.0', path: 'Plugins/Installed' } },
  });
  expect(ctx.members.map((m) => m.original.name)).toEqual(['b', 'a', 'utilities', 'uapkg-tools']);
  expect(ctx.diagnostics).toEqual([]);
  const found = await findWorkspace(join(root, 'Plugins/Game/A'));
  expect(found?.members.map((m) => m.path)).toEqual(ctx.members.map((m) => m.path));
});

it('warns about targeted managed folders, missing manifests and Source even before installation', async () => {
  const result = await read(
    [
      'Source/*',
      'Source/UapkgIndex/**',
      'Plugins/uapkg',
      'Plugins/uapkg/.shards/*',
      'Plugins/Missing',
      'Plugins/Vendor/*',
      '.uapkg/*',
    ],
    { dependencies: { external: { version: '1.0.0', path: 'Plugins/Vendor' } } },
  );
  expect(result.members).toHaveLength(0);
  expect(result.diagnostics.map((d) => d.code)).toEqual([
    'WORKSPACE_ROOT_SOURCE',
    'WORKSPACE_ROOT_SOURCE',
    'WORKSPACE_MANAGED_DIRECTORY',
    'WORKSPACE_MANAGED_DIRECTORY',
    'WORKSPACE_MANIFEST_MISSING',
    'WORKSPACE_MANAGED_DIRECTORY',
    'WORKSPACE_MANAGED_DIRECTORY',
  ]);
  expect(result.diagnostics.every((d) => d.level === 'warning')).toBe(true);
});

it('never traverses directory links, including junctions pointing to the parent directory', async () => {
  await put('Plugins/Game/uapkg.json', member('mine'));
  await symlink(root, join(root, 'Plugins/Loop'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await read(['Plugins/**', 'Plugins/Loop/Plugins/Game']);
  expect(result.members.map((m) => m.path)).toEqual(['Plugins/Game']);
  expect(result.diagnostics).toHaveLength(1);
});

it('rejects conflicting identities, invalid packages, nested projects and out-of-project patterns', async () => {
  await put('Plugins/A/uapkg.json', member('same'));
  await put('Plugins/B/uapkg.json', member('same'));
  await expect(read(['Plugins/*'])).rejects.toThrow('Duplicate workspace');
  await put('Plugins/B/uapkg.json', {});
  await expect(read(['Plugins/*'])).rejects.toThrow('Invalid workspace member');
  await put('Plugins/B/uapkg.json', project);
  await expect(read(['Plugins/*'])).rejects.toThrow('Nested projects');
  for (const pattern of ['../Outside', 'Plugins/../../Other', 'C:/Elsewhere', '/Outside', '!../Other']) {
    expect(ManifestSchema.safeParse({ ...project, workspaces: [pattern] }).success).toBe(false);
  }
});

it('does not let a stale selected member overwrite a concurrently edited manifest', async () => {
  await put('Plugins/A/uapkg.json', member('first'));
  const ctx = await read(['Plugins/*']);
  const original = ctx.members[0]!.original;
  await put('Plugins/A/uapkg.json', { ...member('first'), version: '2.0.0' });
  await expect(
    prepareWorkspace(root, ctx.original, null, {
      member: 'first',
      originalManifest: original,
      stagedManifest: original,
    }),
  ).rejects.toThrow('changed');
});

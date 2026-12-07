import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitUrlSchema } from '@uapkg/common-schema';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { matchesReplacementPlugin, readPluginPackageName } from '../src/core/LocalPluginCheckout.ts';
import { packageFiles } from '../src/core/ManagedPluginTree.ts';
import { installedReceiptPath, VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';

let workspace: string, folder: string;
const expected = { name: '@team/mesh', descriptor: 'Mesh' };
const manifest = { kind: 'plugin', name: expected.name, version: '1.4.2' };

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'uapkg-replacement-'));
  folder = join(workspace, 'Mesh');
  await mkdir(folder);
  await writeFile(join(folder, 'Mesh.uplugin'), '{}');
});
afterEach(() => rm(workspace, { recursive: true, force: true }));

it('requires the exact package name and one matching Unreal descriptor', async () => {
  const path = join(folder, 'uapkg.json');
  await writeFile(path, JSON.stringify(manifest));
  expect(await matchesReplacementPlugin(folder, expected)).toBe(true);
  await writeFile(path, JSON.stringify({ ...manifest, name: '@other/mesh' }));
  expect(await readPluginPackageName(folder)).toBe('@other/mesh');
  expect(await matchesReplacementPlugin(folder, expected)).toBe(false);
  await writeFile(path, JSON.stringify(manifest));
  await writeFile(join(folder, 'Another.uplugin'), '{}');
  expect(await matchesReplacementPlugin(folder, expected)).toBe(false);
});

it('accepts only an exact recorded tree when a plain plugin has no manifest', async () => {
  const plain = { ...expected, plainFiles: await packageFiles(folder) };
  expect(await matchesReplacementPlugin(folder, expected)).toBe(false);
  expect(await matchesReplacementPlugin(folder, plain)).toBe(true);
  await mkdir(join(folder, 'Untracked'));
  expect(await matchesReplacementPlugin(folder, plain)).toBe(false);
  await rm(join(folder, 'Untracked'), { recursive: true });
  await writeFile(join(folder, 'Mesh.uplugin'), '{"EnabledByDefault":true}');
  expect(await matchesReplacementPlugin(folder, plain)).toBe(false);
});

it('does not use linked or malformed package metadata to establish a match', async () => {
  const path = join(folder, 'uapkg.json');
  await writeFile(path, '{');
  const plain = { ...expected, plainFiles: await packageFiles(folder) };
  expect(await matchesReplacementPlugin(folder, plain)).toBe(false);
  expect(await readPluginPackageName(folder)).toBeUndefined();
  await writeFile(path, JSON.stringify(manifest));
  const external = join(workspace, 'external');
  await rename(folder, external);
  await symlink(external, folder, process.platform === 'win32' ? 'junction' : 'dir');
  expect(await matchesReplacementPlugin(folder, expected)).toBe(false);
  expect(await readPluginPackageName(folder)).toBeUndefined();
});

it('binds the recorded inventory to the package, install path, and plain Git source', async () => {
  const releases = new VerifiedReleaseStore();
  const source = { url: GitUrlSchema.parse('https://example.com/mesh.git'), commit: 'a'.repeat(40), plain: true };
  const path = installedReceiptPath(workspace, expected.name);
  const files = await packageFiles(folder);
  const receipt = { packageName: expected.name, installedPath: folder, git: source, files };
  const recorded = () => releases.recordedPlainFiles(workspace, expected.name, 'Mesh', source);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(receipt));
  expect(await recorded()).toEqual(files);
  for (const change of [
    { packageName: '@other/mesh' },
    { installedPath: join(workspace, 'Other') },
    { git: { ...source, plain: false } },
    { git: { ...source, commit: 'b'.repeat(40) } },
    { git: { ...source, url: 'https://example.com/other.git' } },
    { git: { ...source, subdirectory: 'SecondPlugin' } },
    { files: { '../outside': 'a'.repeat(64) } },
    { files: { 'Mesh.uplugin': 'invalid digest' } },
  ]) {
    await writeFile(path, JSON.stringify({ ...receipt, ...change }));
    expect(await recorded()).toBeUndefined();
  }
});

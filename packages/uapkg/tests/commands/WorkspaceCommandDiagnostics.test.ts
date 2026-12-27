import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { patchHash, serializePluginPatch } from '@uapkg/package-manifest';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let directory: string;
let project: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'uapkg-command-errors-'));
  project = join(directory, 'project');
  await mkdir(project);
  await writeFile(join(project, 'uapkg.json'), JSON.stringify({ kind: 'project', name: 'orbit', version: '1.0.0' }));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it.each([
  { args: ['link', 'mesh', '../checkout'], heading: 'uapkg link mesh', code: 'PLUGIN_LINK_FAILED' },
  { args: ['patch', 'status', 'mesh'], heading: 'uapkg patch status mesh', code: 'PLUGIN_PATCH_FAILED' },
  { args: ['patch', 'update', 'mesh'], heading: 'uapkg patch update mesh', code: 'PLUGIN_PATCH_FAILED' },
  { args: ['install', '--frozen'], heading: 'uapkg install', code: 'LOCKFILE_MISSING' },
])('identifies $heading once when the project has no lockfile or installed plugin', async ({ args, heading, code }) => {
  const text = await fixtureCli(project, args, 1);
  expect(text.trimStart().startsWith(heading + '\n')).toBe(true);
  expect(text.split('\n').filter((line) => line === heading)).toHaveLength(1);
  const result = JSON.parse(await fixtureCli(project, [...args, '--json'], 1));
  expect(result).toMatchObject({ status: 'error', command: args[0], diagnostics: [{ code }] });
  if (args[0] === 'patch') expect(result.diagnostics[0].data).toMatchObject({ action: args[1], packageName: 'mesh' });
});

it('reports an already unlinked plugin successfully even without a lockfile', async () => {
  expect((await fixtureCli(project, ['unlink', 'mesh'])).trim()).toBe('mesh is already unlinked.');
  expect(await readdir(join(project, '.uapkg'))).toEqual(['state']);
  expect(await readdir(join(project, '.uapkg', 'state', 'locks'))).toEqual([]);
  expect(await readFile(join(project, '.uapkg', 'state', '.gitignore'), 'utf8')).toBe('*\n');
  const result = JSON.parse(await fixtureCli(project, ['unlink', 'mesh', '--json']));
  expect(result).toMatchObject({ status: 'ok', command: 'unlink', diagnostics: [], data: { packageName: 'mesh' } });
});

it('reviews a saved patch in a fresh project checkout, without creating install or lock state', async () => {
  const name = '@team/mesh';
  const manifest = {
    kind: 'project',
    name: 'orbit',
    version: '1.0.0',
    patchedDependencies: { [name + '@1.4.2']: 'mesh.patch' },
  };
  await writeFile(join(project, 'uapkg.json'), JSON.stringify(manifest));
  const patch = serializePluginPatch(
    { name, version: '1.4.2', integrity: patchHash('release'), registryId: 'a'.repeat(64) },
    [{ path: 'Content/Mesh.uasset', before: patchHash('old asset'), after: null, binary: true, body: '' }],
  );
  await writeFile(join(project, 'mesh.patch'), patch);
  const files = await readdir(project);
  const args = ['patch', 'show', name];
  expect(await fixtureCli(project, args)).toContain('deleted Content/Mesh.uasset (binary)');
  expect(JSON.parse(await fixtureCli(project, [...args, '--json'])).data.patches).toEqual([
    {
      selector: '@team/mesh@1.4.2',
      path: 'mesh.patch',
      files: [{ path: 'Content/Mesh.uasset', change: 'deleted', binary: true }],
    },
  ]);
  expect(await readdir(project)).toEqual(files);
  await writeFile(join(project, 'mesh.patch'), patch.replace('"name":"@team/mesh"', '"name":"other"'));
  expect(await fixtureCli(project, args, 1)).toContain('other@1.4.2');
});

it('keeps the patch action and package when project discovery or locking fails', async () => {
  const args = ['patch', 'update', 'mesh'];
  const data = { packageName: 'mesh', action: 'update' };
  const outside = JSON.parse(await fixtureCli(directory, [...args, '--json'], 1));
  expect(outside).toMatchObject({ command: 'patch', diagnostics: [{ code: 'PROJECT_MANIFEST_REQUIRED', data }] });
  expect(await fixtureCli(directory, args, 1)).toContain('uapkg patch update mesh\n');
  await writeFile(join(project, '.uapkg'), '');
  const locked = JSON.parse(await fixtureCli(project, [...args, '--json'], 1));
  expect(locked).toMatchObject({ command: 'patch', diagnostics: [{ code: 'WORKSPACE_COMMAND_FAILED', data }] });
});

it('reads patch status --diff without creating project state', async () => {
  const result = JSON.parse(await fixtureCli(project, ['patch', 'status', 'mesh', '--diff', '--json'], 1));
  expect(result.diagnostics[0]).toMatchObject({ code: 'PLUGIN_PATCH_FAILED', data: { action: 'status' } });
  expect(await readdir(project)).toEqual(['uapkg.json']);
});

it('reports a blocked recovery before update planning in JSON output', async () => {
  const state = join(project, '.uapkg', 'state');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'transactions'), 'local contents');
  const result = JSON.parse(await fixtureCli(project, ['update', '--json'], 1));
  expect(result).toMatchObject({
    command: 'update',
    status: 'error',
    diagnostics: [{ code: 'WORKSPACE_RECOVERY_FAILED', message: expect.stringContaining('transactions') }],
  });
  expect(await readFile(join(state, 'transactions'), 'utf8')).toBe('local contents');
});

it('distinguishes unfinished installs from pending vendor work without replaying a preview', async () => {
  const transactions = join(project, '.uapkg', 'state', 'transactions');
  const pending = 'install-2cc6f1bc-d0d7-4b4f-9042-adab45038e7d';
  await mkdir(join(transactions, pending), { recursive: true });
  for (const args of [['sync'], ['install', '--dry-run'], ['vendor', 'verify'], ['vendor', 'verify', '--index']]) {
    const result = JSON.parse(await fixtureCli(project, [...args, '--json'], 1));
    expect(result).toMatchObject({
      command: args[0],
      status: 'error',
      diagnostics: [
        {
          code: args[0] === 'sync' ? 'SHARD_SYNC_FAILED' : 'WORKSPACE_RECOVERY_FAILED',
          message: expect.stringContaining('uapkg install'),
        },
      ],
    });
    expect(await readdir(transactions)).toEqual([pending]);
  }
  await fixtureCli(project, ['install']);
  expect(await readdir(transactions)).toEqual([]);
});

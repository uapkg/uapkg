import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { readPackageClaimsFromArchive } from '@uapkg/package-claims';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { FileRegistryGrantLock } from '../../src/control-plane/RegistryGrantLock.ts';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';
import { UAPKGCommandLineParser } from '../../src/cli/parsing/UAPKGCommandLineParser.ts';

let root: string;
let project: string;
let inventory: string;
let crafting: string;
function put(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}
function read(dir: string, name = 'uapkg.json') {
  return JSON.parse(readFileSync(join(dir, name), 'utf8'));
}
function plugin(folder: string, name: string, scripts: Record<string, string> = {}) {
  const dir = join(project, 'Plugins', 'Game', folder);
  put(join(dir, 'uapkg.json'), { name, kind: 'plugin', version: '1.0.0', scripts });
  put(join(dir, folder + '.uplugin'), { FileVersion: 3 });
  return dir;
}
async function command(cwd: string, args: string[], expected = 0) {
  return JSON.parse(await fixtureCli(cwd, [...args, '--json'], expected));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-workspace-cli-'));
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  project = join(root, 'Game');
  put(join(project, 'Game.uproject'), { FileVersion: 3 });
  put(join(project, 'uapkg.json'), {
    name: 'game',
    kind: 'project',
    version: '1.0.0',
    workspaces: ['Plugins/Game/Inventory', 'Plugins/Game/*', 'Shards/*', 'Source/*'],
    scripts: { test: 'exit 9' },
    catalog: { '@team/math': 'workspace:*' },
    catalogs: { old: { '@team/math': 'workspace:^1.0.0' } },
  });
  inventory = plugin('Inventory', 'inventory', { test: 'node record.cjs' });
  crafting = plugin('Crafting', 'crafting', { test: 'node record.cjs' });
  const shard = join(project, 'Shards', 'Math');
  put(join(shard, 'uapkg.json'), { kind: 'shard', shardType: 'embedded', name: '@team/math', version: '1.0.0' });
  mkdirSync(join(shard, 'include'));
  writeFileSync(join(shard, 'include', 'shard.h'), '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
  mkdirSync(join(crafting, 'Source'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it('selects an ordered member set and preserves script working directories, forwarding and exit codes', async () => {
  const cwd = join(crafting, 'Source');
  const preview = await command(cwd, ['run', 'test', '--workspaces', '--dry-run', '--if-present']);
  expect(preview.data.workspaces).toMatchObject([
    { workspace: 'inventory', cwd: inventory, initCwd: cwd },
    { workspace: 'crafting', cwd: crafting, initCwd: cwd },
    { workspace: '@team/math', skipped: true, initCwd: cwd },
  ]);
  expect(preview.diagnostics.filter((d: { level: string }) => d.level === 'warning')).toHaveLength(1);
  expect((await command(cwd, ['run', 'test', '--workspace', 'inventory', '--dry-run'])).data.cwd).toBe(inventory);
  expect((await command(cwd, ['run', 'test', '--dry-run'])).data.cwd).toBe(crafting);
  expect((await command(cwd, ['run', 'test', '--project', '--dry-run'])).data.cwd).toBe(project);
  expect((await command(cwd, ['run', '--workspaces'])).data.workspaces).toHaveLength(3);
  expect((await command(cwd, ['run', '--workspace', 'missing'], 1)).diagnostics[0].message).toMatch(/missing/);
  expect((await command(cwd, ['run', 'test', '--workspaces'], 1)).diagnostics.at(-1).code).toBe(
    'SCRIPT_JSON_UNSUPPORTED',
  );
  const record =
    "require('node:fs').writeFileSync('record.json', JSON.stringify([process.env.UAPKG_PACKAGE_NAME,process.env.INIT_CWD,...process.argv.slice(2)]));";
  writeFileSync(join(inventory, 'record.cjs'), record + 'process.exitCode=27;');
  writeFileSync(join(crafting, 'record.cjs'), record);
  await fixtureCli(cwd, ['run', 'test', '--workspaces', '--if-present', '--', '--workspace', 'a b'], 27);
  expect(read(inventory, 'record.json')).toEqual(['inventory', cwd, '--workspace', 'a b']);
  expect(existsSync(join(crafting, 'record.json'))).toBe(false);
});
it('runs a single member pack against the project context and leaves the source manifest untouched', async () => {
  const git = { git: 'https://example.com/render.git', commit: 'a'.repeat(40), subdirectory: 'Render' };
  const registry = { version: '^3.0.0', registry: 'studio' };
  put(join(project, 'uapkg.json'), { ...read(project), catalog: { render: git, test: registry } });
  const original = {
    ...read(crafting),
    dependencies: { inventory: 'workspace:^', render: 'catalog:', test: 'catalog:', '@team/math': 'catalog:old' },
  };
  put(join(crafting, 'uapkg.json'), original);
  await fixtureCli(project, ['pack', '--workspace', 'crafting', '--ignore-scripts']);
  const claims = await readPackageClaimsFromArchive(join(crafting, 'package.tgz'));
  expect(claims).toMatchObject({
    ok: true,
    value: {
      dependencies: {
        inventory: { version: '^1.0.0' },
        render: { version: '*', ...git },
        '@team/math': { version: '^1.0.0' },
        test: registry,
      },
    },
  });
  expect(read(crafting)).toEqual(original);
  expect(existsSync(join(crafting, '.uapkg', 'state', 'locks'))).toBe(false);
});
it('refreshes only selected prepack pins in the project lock without running member code', async () => {
  vi.stubEnv('UAPKG_OFFLINE', '1');
  put(join(root, 'profile/cache/node-runtimes/index.json'), [{ version: 'v22.1.0' }, { version: 'v24.1.0' }]);
  for (const [dir, node] of [
    [inventory, '22'],
    [crafting, '24'],
  ] as const) {
    put(join(dir, 'uapkg.json'), { ...read(dir), lifecycle: { runtime: { node }, scripts: { prepack: 'build.mjs' } } });
    writeFileSync(join(dir, 'build.mjs'), 'throw new Error("Do not execute prepack on update");');
  }
  await command(project, ['update', '--workspaces', '--ignore-scripts']);
  expect(read(project, 'uapkg.lock').lifecycleRuntimes).toBeUndefined();
  await command(project, ['update', '--workspace', 'inventory']);
  expect(read(project, 'uapkg.lock').lifecycleRuntimes.node).toEqual({ '22': '22.1.0' });
  await command(project, ['update', '--workspaces']);
  expect(read(project, 'uapkg.lock').lifecycleRuntimes.node).toEqual({ '22': '22.1.0', '24': '24.1.0' });
  await command(project, ['install', '--frozen']);
  for (const dir of [inventory, crafting]) expect(existsSync(join(dir, 'uapkg.lock'))).toBe(false);
});
it('edits only the selected member, with root locking, member reports and explicit references', async () => {
  const cwd = join(crafting, 'Source');
  const initial = read(project);
  await command(project, ['add', 'inventory', '--workspace', 'crafting', '--dry-run']);
  expect(read(crafting).dependencies).toBeUndefined();
  expect(existsSync(join(project, 'uapkg.lock'))).toBe(false);
  await command(project, ['add', 'inventory', '--workspace', 'crafting']);
  expect(read(crafting).dependencies).toEqual({ inventory: 'workspace:*' });
  await command(cwd, ['add', '@team/math@catalog:old']);
  expect(read(crafting).dependencies).toEqual({ inventory: 'workspace:*', '@team/math': 'catalog:old' });
  expect(read(project)).toEqual(initial);
  expect(read(project, 'uapkg.lock').lockfileVersion).toBe(5);
  expect(read(project, 'Game.uproject').Plugins ?? []).toEqual([]);
  expect(existsSync(join(crafting, '.uapkg'))).toBe(false);
  expect(existsSync(join(crafting, 'uapkg.lock'))).toBe(false);
  const installed = await command(cwd, ['install', '--frozen']);
  expect(installed.data.localDependencies).toBeUndefined();
  expect(installed.data.workspaces.members.inventory.path).toBe('Plugins/Game/Inventory');
  expect(installed.data.shards).toContainEqual(expect.objectContaining({ workspace: '@team/math' }));
  expect(await fixtureCli(cwd, ['list'])).toContain('inventory@1.0.0  [workspace Plugins/Game/Inventory]');
  const listed = await command(project, ['list', '--workspace', 'crafting']);
  expect(listed.data.declared.sort()).toEqual(['@team/math', 'inventory']);
  expect(Object.keys(listed.data.packages)).toEqual(['inventory']);
  expect(Object.keys(listed.data.rootShards)).toEqual(['@team/math']);
  expect(
    (await command(cwd, ['list', '--workspaces'])).data.workspaces.map((x: { workspace: string }) => x.workspace),
  ).toEqual(['inventory', 'crafting', '@team/math']);
  await command(project, ['why', 'inventory', '--workspace', 'crafting']);
  await command(project, ['outdated', '--workspaces']);
  await command(project, ['update', '--workspaces']);
  await command(cwd, ['update', '@team/math']);
  await command(cwd, ['update', '@team/math@2.0.0'], 1);
  expect(read(crafting).dependencies).toEqual({ inventory: 'workspace:*', '@team/math': 'catalog:old' });
  await command(cwd, ['remove', 'inventory']);
  expect(read(crafting).dependencies).toEqual({ '@team/math': 'catalog:old' });
  expect(existsSync(join(inventory, 'Inventory.uplugin'))).toBe(true);
  await command(cwd, ['add', 'inventory@workspace:~']);
  expect(read(crafting).dependencies.inventory).toBe('workspace:~');
  await command(cwd, ['add', '@team/math@catalog:']);
  expect(read(crafting).dependencies['@team/math']).toBe('catalog:');
  await command(cwd, ['add', 'inventory@workspace:^2'], 1);
  await command(cwd, ['add', 'unknown@workspace:*'], 1);
  expect(read(crafting).dependencies.inventory).toBe('workspace:~');
});
it('never retargets pending edits if a member moved while the command waited for the project lock', async () => {
  const original = read(project);
  vi.spyOn(FileRegistryGrantLock.prototype, 'withLock').mockImplementationOnce(
    async (_issuer, _registry, operation) => {
      plugin('Moved', 'crafting');
      put(join(project, 'uapkg.json'), { ...original, workspaces: ['Plugins/Game/Inventory', 'Plugins/Game/Moved'] });
      return operation();
    },
  );
  const error = await command(project, ['add', 'inventory', '--workspace', 'crafting'], 1);
  expect(error.diagnostics[0]).toMatchObject({
    code: 'WORKSPACE_SELECTION_FAILED',
    message: expect.stringContaining('selection changed'),
  });
  expect(read(crafting).dependencies).toBeUndefined();
  expect(read(join(project, 'Plugins', 'Game', 'Moved')).dependencies).toBeUndefined();
  expect(existsSync(join(project, 'uapkg.lock'))).toBe(false);
});
it('applies edits to current member contents and rebases local paths relative to the selected manifest', async () => {
  const external = join(root, 'External');
  put(join(external, 'External.uplugin'), { FileVersion: 3 });
  put(join(external, 'uapkg.json'), { kind: 'plugin', name: 'external', version: '1.0.0' });
  const scripts = { test: 'exit 5' };
  vi.spyOn(FileRegistryGrantLock.prototype, 'withLock').mockImplementationOnce(
    async (_issuer, _registry, operation) => {
      put(join(crafting, 'uapkg.json'), { ...read(crafting), scripts });
      return operation();
    },
  );
  await command(join(crafting, 'Source'), ['add', '../../../../../External']);
  expect(read(crafting)).toMatchObject({ scripts, dependencies: { external: 'local:../../../../External' } });
  expect(read(project).dependencies).toBeUndefined();
  expect(read(external)).toEqual({ kind: 'plugin', name: 'external', version: '1.0.0' });
});
it('reports workspace selection failures as one JSON error without writing a lockfile', async () => {
  const other = join(root, 'Other');
  put(join(other, 'uapkg.json'), { kind: 'project', name: 'other', version: '1.0.0' });
  const result = await command(other, ['list', '--workspaces'], 1);
  expect(result).toMatchObject({
    status: 'error',
    command: 'list',
    diagnostics: [{ code: 'WORKSPACE_SELECTION_FAILED' }],
  });
  put(join(project, 'uapkg.json'), { ...read(project), workspaces: ['../Other'] });
  const error = await command(project, ['install'], 1);
  expect(error).toMatchObject({
    status: 'error',
    command: 'install',
    diagnostics: [{ code: 'WORKSPACE_SELECTION_FAILED' }],
  });
  expect(existsSync(join(project, 'uapkg.lock'))).toBe(false);
});
it('forwards supported selectors only to commands that declare them', async () => {
  const parser = new UAPKGCommandLineParser();
  for (const args of [
    ['add', 'inventory'],
    ['remove', 'inventory'],
    ['pack'],
    ['update'],
    ['run'],
    ['list'],
    ['outdated'],
    ['why', 'inventory'],
  ]) {
    expect(await parser.parse(['node', 'uapkg', ...args, '--workspace', '@team/math'])).toMatchObject({
      workspace: '@team/math',
    });
  }
});

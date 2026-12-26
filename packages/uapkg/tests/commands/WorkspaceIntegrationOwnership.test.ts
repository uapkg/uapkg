import { expectPluginMount } from './fixtures/pluginMount.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { WhoamiCommand } from '../../src/commands/WhoamiCommand.ts';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string;
let game: string;
let member: string;
let target: string;
const manifest = { kind: 'project', name: 'game', version: '1.0.0', workspaces: ['Packages/*'] };
const plugin = {
  kind: 'plugin',
  name: 'optional',
  version: '1.0.0',
  dependencies: { editor: 'local:../../../Editor' },
};
function put(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function lock() {
  return JSON.parse(readFileSync(join(game, 'uapkg.lock'), 'utf8'));
}
function install(args: string[] = [], code = 0) {
  return fixtureCli(game, ['install', '--json', ...args], code);
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'uapkg-member-')));
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  game = join(root, 'Game');
  member = join(game, 'Packages', 'Optional');
  target = join(game, 'Plugins', 'uapkg', 'optional');
  put(join(game, 'Game.uproject'), { FileVersion: 3 });
  put(join(game, 'uapkg.json'), manifest);
  put(join(member, 'uapkg.json'), plugin);
  put(join(member, 'Optional.uplugin'), { FileVersion: 3 });
  put(join(root, 'Editor', 'uapkg.json'), { kind: 'plugin', name: 'editor', version: '1.0.0' });
  put(join(root, 'Editor', 'Editor.uplugin'), { FileVersion: 3 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('warns only during workspace operations and skips protected paths before parsing their contents', async () => {
  const configure = (workspaces: string[]) => put(join(game, 'uapkg.json'), { ...manifest, workspaces });
  configure(['Source/*', 'Plugins/uapkg', 'Plugins/uapkg/.shards/*', 'Packages/*']);
  put(join(game, 'Source', 'Gameplay', 'uapkg.json'), { invalid: true });
  put(join(game, 'Plugins', 'uapkg', 'Hidden', 'uapkg.json'), { invalid: true });
  const preview = JSON.parse(await install(['--dry-run']));
  const warnings = preview.diagnostics.filter((d: { level: string }) => d.level === 'warning');
  expect(warnings.map((d: { code: string }) => d.code)).toEqual([
    'WORKSPACE_ROOT_SOURCE',
    'WORKSPACE_MANAGED_DIRECTORY',
    'WORKSPACE_MANAGED_DIRECTORY',
  ]);
  expect(existsSync(join(game, 'uapkg.lock'))).toBe(false);
  const whoami = vi.spyOn(WhoamiCommand.prototype, 'execute').mockResolvedValue(0);
  expect(await fixtureCli(game, ['whoami'])).toBe('');
  configure(['../Outside']);
  expect(await fixtureCli(game, ['whoami'])).toBe('');
  expect(whoami).toHaveBeenCalledTimes(2);
});

it('mounts a workspace plugin outside Unreal search paths only on explicit consumption and keeps its dev graph', async () => {
  const descriptor = join(game, 'Game.uproject');
  const before = readFileSync(descriptor);
  await install();
  expect(readFileSync(descriptor)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(lock().workspaces.members.optional.dependencies).toEqual({ editor: '1.0.0' });
  await expectPluginMount(join(game, 'Plugins', 'uapkg', 'editor'), join(root, 'Editor'), 'local');
  await fixtureCli(game, ['add', 'optional', '--json']);
  await expectPluginMount(target, member, 'local');
  await install(['--frozen']);
  await fixtureCli(game, ['remove', 'optional', '--json']);
  expect(existsSync(target)).toBe(false);
  expect(lock().workspaces.members.optional.dependencies).toEqual({ editor: '1.0.0' });
  put(join(game, 'uapkg.json'), { ...manifest, workspaces: [] });
  await install(['--force']);
  expect(existsSync(join(game, 'Plugins', 'uapkg', 'editor'))).toBe(false);
  expect(JSON.parse(readFileSync(join(member, 'uapkg.json'), 'utf8'))).toEqual(plugin);
  expect(existsSync(join(root, 'Editor', 'Editor.uplugin'))).toBe(true);
});
it('accepts source edits but rejects changed workspace requirements on frozen installs', async () => {
  await install();
  const original = lock();
  put(join(member, 'uapkg.json'), { ...plugin, scripts: { test: 'exit 0' } });
  put(join(member, 'Source', 'Edited.cpp'), 'local source');
  await install(['--frozen']);
  put(join(member, 'uapkg.json'), { ...plugin, dependencies: {} });
  expect(await install(['--frozen'], 1)).toMatch(/frozen|lockfile/i);
  expect(lock()).toEqual(original);
  await install();
  expect(lock().packages.editor).toBeUndefined();
  expect(existsSync(join(member, 'Source', 'Edited.cpp'))).toBe(true);
});
it('protects a former member against a conflicting custom install path even with force', async () => {
  await install();
  put(join(game, 'uapkg.json'), {
    ...manifest,
    workspaces: [],
    dependencies: { editor: { local: '../Editor', path: 'Packages/Optional' } },
  });
  const failure = await install(['--force'], 1);
  expect(failure).toMatch(/overlap|occupied|owned|unexpected|replace|conflict/i);
  expect(JSON.parse(readFileSync(join(member, 'uapkg.json'), 'utf8'))).toEqual(plugin);
  expect(existsSync(join(member, 'Optional.uplugin'))).toBe(true);
});

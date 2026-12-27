import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV, sha256 } from '@uapkg/common';
import { ManifestInstallWriter } from '@uapkg/package-manifest';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { FileRegistryGrantLock } from '../../src/control-plane/RegistryGrantLock.ts';
import { fixtureCli } from './fixtures/patchedPluginWorkflow.ts';

let root: string, game: string;
const project = { kind: 'project', name: 'game', version: '1.0.0' };
const bindings = '.uapkg/state/shards/bindings.json';
function put(path: string, data: unknown) {
  const file = join(game, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}
const read = (path: string) => readFileSync(join(game, path), 'utf8');
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uapkg-sync-'));
  game = join(root, 'Game');
  vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
  vi.stubEnv('UAPKG_OFFLINE', '1');
  put('Game.uproject', { FileVersion: 3, Modules: [{ Name: 'Game', Type: 'Runtime' }] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const transactions = '.uapkg/state/transactions';
function projectSnapshot() {
  const files = new Map<string, { content: string; ino: bigint; mtimeNs: bigint }>();
  for (const entry of readdirSync(game, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const { ino, mtimeNs } = lstatSync(path, { bigint: true });
    const content = entry.isSymbolicLink() ? readlinkSync(path) : entry.isFile() ? sha256(readFileSync(path)) : 'dir';
    files.set(path, { content, ino, mtimeNs });
  }
  return files;
}

async function expectSyncBlocked(...options: string[]) {
  const result = JSON.parse(await fixtureCli(game, ['sync', ...options, '--json'], 1));
  expect(result).toMatchObject({
    command: 'sync',
    status: 'error',
    diagnostics: [{ code: 'SHARD_SYNC_FAILED', message: expect.stringContaining('uapkg install') }],
  });
  expect(result.diagnostics[0].message).not.toContain('--dry-run');
}

it('never refreshes a plugin mount from a provisional lock with only a manifest journal left', async () => {
  put('uapkg.json', { ...project, dependencies: { mesh: 'local:../External' } });
  const source = (version: string) => {
    put('../External/uapkg.json', { kind: 'plugin', name: 'mesh', version });
    put('../External/Mesh.uplugin', { FileVersion: 3, VersionName: version });
  };
  put('../External/Source/Mesh.cpp', '// local plugin');
  source('1.1.0');
  await fixtureCli(game, ['install']);
  const provisional = read('uapkg.lock');
  source('1.0.0');
  await fixtureCli(game, ['install']);
  const committed = read('uapkg.lock');
  source('1.1.0');

  // Interrupt publication after the new lock becomes visible, retaining the original for rollback.
  const rename = fs.rename;
  const interrupt = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith('.finished')) throw new Error('simulated interruption');
    return rename(from, to);
  });
  const result = await new ManifestInstallWriter().write(game, [{ name: 'uapkg.lock', contents: provisional }]);
  interrupt.mockRestore();
  expect(result.ok).toBe(false);
  expect(read('uapkg.lock')).toBe(provisional);
  const descriptor = 'Plugins/uapkg/mesh/Mesh.uplugin';
  expect(JSON.parse(read(descriptor)).VersionName).toBe('1.0.0');
  expect(readdirSync(join(game, transactions))).toEqual([expect.stringMatching(/^manifest-/)]);
  const pending = projectSnapshot();
  for (const args of [[], ['--index']]) {
    await expectSyncBlocked(...args);
    expect(projectSnapshot()).toEqual(pending);
  }

  source('1.0.0');
  await fixtureCli(game, ['install', '--frozen']);
  expect(read('uapkg.lock')).toBe(committed);
  expect(readdirSync(join(game, transactions))).toEqual([]);
  for (const args of [[], ['--index']]) {
    put('../External/notes.txt', ['sync', ...args].join(' '));
    const summary = JSON.parse(await fixtureCli(game, ['sync', ...args, '--json']));
    expect(summary.data.mounts).toBe(1);
    expect(read('Plugins/uapkg/mesh/notes.txt')).toBe(read('../External/notes.txt'));
    expect(read(descriptor)).toBe(read('../External/Mesh.uplugin'));
  }
});

it('rechecks recovery after waiting for the workspace lock and enables indexing on request after recovery', async () => {
  put('uapkg.json', { ...project, dependencies: { common: 'local:Shards/Common' } });
  put('Shards/Common/uapkg.json', { kind: 'shard', shardType: 'embedded', name: 'common', version: '1.0.0' });
  put('Shards/Common/include/shard.h', 'namespace UAPKG_EMBEDDED {}\n');
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await fixtureCli(game, ['install']);
  const index = join(game, 'Source/UapkgIndex');
  expect(existsSync(index)).toBe(false);
  let pending: ReturnType<typeof projectSnapshot> | undefined;
  vi.spyOn(FileRegistryGrantLock.prototype, 'withLock').mockImplementationOnce(
    async (_issuer, _registry, operation) => {
      mkdirSync(join(game, transactions, 'install-2cc6f1bc-d0d7-4b4f-9042-adab45038e7d'));
      pending = projectSnapshot();
      return operation();
    },
  );
  await expectSyncBlocked('--index');
  expect(projectSnapshot()).toEqual(pending);
  await expectSyncBlocked();
  expect(projectSnapshot()).toEqual(pending);
  await fixtureCli(game, ['install', '--frozen']);
  expect(readdirSync(join(game, transactions))).toEqual([]);
  await fixtureCli(game, ['sync']);
  expect(existsSync(index)).toBe(false);
  await fixtureCli(game, ['sync', '--index']);
  expect(existsSync(index)).toBe(true);
});

it('syncs new and removed translation units from a workspace subfolder using the project config', async () => {
  put('uapkg.json', { ...project, workspaces: ['Plugins/*'] });
  put('Plugins/A/A.uplugin', { FileVersion: 3, Modules: [{ Name: 'A', Type: 'Runtime' }] });
  put('Plugins/A/uapkg.json', {
    kind: 'plugin',
    name: 'a',
    version: '1.0.0',
    dependencies: { common: 'local:../../Shards/Common' },
  });
  put('Plugins/A/Source/A/A.Build.cs', '// Module rules\n');
  put('Shards/Common/uapkg.json', { kind: 'shard', shardType: 'runtime', name: 'common', version: '1.0.0' });
  put('Shards/Common/include/shard.h', 'namespace UAPKG_EMBEDDED {}\n');
  put('Shards/Common/include/shard.h', 'namespace UAPKG_RUNTIME {}\n');
  put('Shards/Common/src/Entry.cpp', '// entry\n');
  await fixtureCli(game, ['install']);
  const lock = read('uapkg.lock');
  const manifest = read('uapkg.json');
  const { runtime } = JSON.parse(await fixtureCli(game, ['list', '--shards', '--json'])).data.shards[0];
  const wrappers = () =>
    readdirSync(join(game, 'Source/UapkgShardRuntime', runtime, 'Private')).filter((file) => file.endsWith('.cxx'));
  expect(wrappers()).toHaveLength(1);
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  const source = 'Shards/Common/src/Other.cpp';
  put(source, '// new unit\n');
  const member = join(game, 'Plugins/A/Source/A');
  const summary = JSON.parse(await fixtureCli(member, ['sync', '--json']));
  expect(summary).toMatchObject({ status: 'ok', command: 'sync', data: { shards: 1, runtimes: 1 } });
  expect(summary.data.consumers).toBeGreaterThanOrEqual(1);
  expect(wrappers()).toHaveLength(2);
  expect(read(source)).toBe('// new unit\n');
  expect(existsSync(join(game, bindings))).toBe(true);
  expect(existsSync(join(game, 'Source/UapkgIndex'))).toBe(false);
  expect(existsSync(join(member, '.uapkg'))).toBe(false);
  rmSync(join(game, source));
  expect(await fixtureCli(game, ['sync'])).toContain('1 shard and 1 runtime shard');
  expect(wrappers()).toHaveLength(1);
  expect(read('uapkg.lock')).toBe(lock);
  expect(read('uapkg.json')).toBe(manifest);
});

it('reports a missing project or missing lockfile in JSON without resolving packages', async () => {
  expect(JSON.parse(await fixtureCli(game, ['sync', '--json'], 1))).toMatchObject({
    status: 'error',
    command: 'sync',
    diagnostics: [{ code: 'PROJECT_MANIFEST_REQUIRED' }],
  });
  put('uapkg.json', { ...project, dependencies: { common: '^1' } });
  expect(JSON.parse(await fixtureCli(game, ['sync', '--json'], 1))).toMatchObject({
    status: 'error',
    command: 'sync',
    diagnostics: [{ code: 'SHARD_SYNC_FAILED' }],
  });
  expect(existsSync(join(game, 'uapkg.lock'))).toBe(false);
  expect(existsSync(join(game, 'Plugins'))).toBe(false);
});

it('preserves an occupied navigation directory and refuses to resolve a changed manifest', async () => {
  put('uapkg.json', { ...project, dependencies: { common: 'local:Shards/Common' } });
  put('Shards/Common/uapkg.json', { kind: 'shard', shardType: 'embedded', name: 'common', version: '1.0.0' });
  put('Shards/Common/include/shard.h', 'namespace UAPKG_EMBEDDED {}\n');
  put('.uapkg/config.json', { install: { shardIndexing: false } });
  await fixtureCli(game, ['install']);
  const lock = read('uapkg.lock');
  put('.uapkg/config.json', { install: { shardIndexing: true } });
  put('Source/UapkgIndex/User.cpp', '// developer-owned\n');
  const result = JSON.parse(await fixtureCli(game, ['sync', '--json']));
  expect(result.status).toBe('ok');
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHARD_INDEX_UNAVAILABLE' }));
  expect(read('Source/UapkgIndex/User.cpp')).toBe('// developer-owned\n');
  const generated = read(bindings);
  put('uapkg.json', { ...project, dependencies: { common: '^2' } });
  const failure = JSON.parse(await fixtureCli(game, ['sync', '--json'], 1));
  expect(failure).toMatchObject({ status: 'error', diagnostics: [{ code: 'SHARD_SYNC_FAILED' }] });
  expect(read(bindings)).toBe(generated);
  expect(read('uapkg.lock')).toBe(lock);
});

it('requires install after the first unclassified dependency is added by hand', async () => {
  put('uapkg.json', project);
  await fixtureCli(game, ['install']);
  const lock = read('uapkg.lock');
  await fixtureCli(game, ['sync']);
  put('uapkg.json', { ...project, dependencies: { counter: '^1' } });
  const failure = JSON.parse(await fixtureCli(game, ['sync', '--json'], 1));
  expect(failure.diagnostics[0]).toMatchObject({
    code: 'SHARD_SYNC_FAILED',
    message: expect.stringContaining('uapkg install'),
  });
  expect(read('uapkg.lock')).toBe(lock);
});

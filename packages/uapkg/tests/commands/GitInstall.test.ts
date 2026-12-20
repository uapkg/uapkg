import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERNAL_PROFILE_HOME_ENV } from '@uapkg/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { CompositionRoot } from '../../src/app/CompositionRoot.ts';
import { PermissionsCommand } from '../../src/commands/PermissionsCommand.ts';
import { AddCommand } from '../../src/commands/AddCommand.ts';
import { InstallCommand } from '../../src/commands/InstallCommand.ts';
import { UpdateCommand } from '../../src/commands/UpdateCommand.ts';
import { RemoveCommand } from '../../src/commands/RemoveCommand.ts';
import { fixtureCli, patchedPluginRoundTrip, replacementPluginSwitches } from './fixtures/patchedPluginWorkflow.ts';
import { verifyPatchInstallOptions } from './fixtures/patchInstallOptions.ts';

describe('Git install and local project state', () => {
  let root: string, repo: string, project: string, url: string, server: ChildProcess;
  const options = { force: false, dryRun: false, outputFormat: 'json' as const };
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    }).trim();
  }
  const host = (cwd: string) => new CompositionRoot({ cwd });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'uapkg-cli-git-'));
    const gitConfig = join(root, 'fixture.gitconfig');
    await writeFile(gitConfig, '');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    vi.stubEnv('GIT_TERMINAL_PROMPT', '0');
    vi.stubEnv('GCM_INTERACTIVE', 'Never');
    repo = join(root, 'remote.git');
    project = join(root, 'game');
    await mkdir(project);
    await mkdir(join(repo, 'Plugins', 'Mesh'), { recursive: true });
    git(repo, 'init', '-b', 'engine');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test');
    await writeFile(join(repo, 'Plugins', 'Mesh', 'FancyMesh.uplugin'), '{}');
    await writeFile(join(repo, 'Plugins', 'Mesh', 'asset.txt'), 'old');
    const packaged = join(repo, 'Plugins', 'PackagedMesh');
    await cp(join(repo, 'Plugins', 'Mesh'), packaged, { recursive: true });
    await writeFile(join(packaged, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name: 'mesh', version: '1.0.0' }));
    const shard = join(repo, 'Common');
    await mkdir(join(shard, 'include'), { recursive: true });
    await writeFile(
      join(shard, 'uapkg.json'),
      JSON.stringify({
        kind: 'shard',
        shardType: 'embedded',
        name: 'common',
        version: '2.0.0',
        build: { privateDependencyModuleNames: ['Json'] },
      }),
    );
    await writeFile(join(shard, 'include', 'shard.h'), '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
    const scoped = join(repo, 'Legacy');
    await cp(shard, scoped, { recursive: true });
    await writeFile(
      join(scoped, 'uapkg.json'),
      JSON.stringify({ kind: 'shard', shardType: 'embedded', name: '@scope/legacy', version: '1.0.0' }),
    );
    const runtime = join(repo, 'Runtime');
    await mkdir(join(runtime, 'include'), { recursive: true });
    await mkdir(join(runtime, 'src'));
    await writeFile(
      join(runtime, 'uapkg.json'),
      JSON.stringify({
        kind: 'shard',
        shardType: 'runtime',
        name: 'runtime',
        version: '1.0.0',
        build: { publicDependencyModuleNames: ['Json'], privateDependencyModuleNames: ['Projects'] },
      }),
    );
    await writeFile(join(runtime, 'include/shard.h'), '#pragma once\nnamespace UAPKG_RUNTIME {}\n');
    await writeFile(join(runtime, 'src/Run.cpp'), '#include "../include/shard.h"\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'first');
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const endpoint = probe.address();
        if (!endpoint || typeof endpoint === 'string') throw new Error('No port available');
        probe.close(() => resolve(endpoint.port));
      });
    });
    url = 'git://127.0.0.1:' + port + '/remote.git';
    server = spawn(
      'git',
      ['daemon', '--export-all', '--reuseaddr', '--base-path=' + root, '--port=' + port, '--listen=127.0.0.1'],
      { windowsHide: true, stdio: 'ignore' },
    );
    for (let i = 0; ; i++) {
      try {
        git(root, 'ls-remote', url);
        break;
      } catch (err) {
        if (i === 25) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'profile'));
    await writeFile(join(project, 'uapkg.json'), JSON.stringify({ kind: 'project', name: 'game', version: '1.0.0' }));
    await writeFile(join(project, 'Game.uproject'), '{"EngineAssociation":"5.7"}');
  }, 30000);
  afterAll(async () => {
    if (server?.pid && process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/pid', String(server.pid), '/t', '/f'], { stdio: 'ignore' });
      } catch {}
    } else server?.kill();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
  });
  async function createGitProject(name: string, subdirectory: string, path?: string) {
    const game = join(root, name);
    const checkout = join(root, name + '-sibling');
    await mkdir(game);
    await cp(join(repo, subdirectory), checkout, { recursive: true });
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(
      join(game, 'uapkg.json'),
      JSON.stringify({
        name: 'game',
        version: '1.0.0',
        kind: 'project',
        dependencies: { mesh: { git: url, commit: git(repo, 'rev-parse', 'HEAD'), subdirectory, path } },
      }),
    );
    return { game, checkout };
  }
  it('infers both kinds for Git catalogs and installs an optional member dev plugin without activation', async () => {
    const game = join(root, 'git-workspaces');
    const member = join(game, 'Plugins', 'Inventory');
    await mkdir(member, { recursive: true });
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(
      join(game, 'uapkg.json'),
      JSON.stringify({
        kind: 'project',
        name: 'game',
        version: '1.0.0',
        workspaces: ['Plugins/*'],
        catalog: { mesh: { git: url, branch: 'engine', subdirectory: 'Plugins/PackagedMesh' } },
        catalogs: { legacy: { '@scope/legacy': { git: url, branch: 'engine', subdirectory: 'Legacy' } } },
      }),
    );
    await writeFile(join(member, 'Inventory.uplugin'), '{}');
    await writeFile(
      join(member, 'uapkg.json'),
      JSON.stringify({ kind: 'plugin', name: 'inventory', version: '1.0.0' }),
    );
    await fixtureCli(game, ['add', 'mesh@catalog:', '--dev', '--workspace', 'inventory']);
    await fixtureCli(member, ['add', '@scope/legacy@catalog:legacy']);
    const manifest = JSON.parse(await readFile(join(member, 'uapkg.json'), 'utf8'));
    expect(manifest.shards).toEqual({ '@scope/legacy': 'catalog:legacy' });
    expect(manifest.devDependencies).toEqual({ mesh: 'catalog:' });
    await fixtureCli(member, ['install', '--frozen']);
    expect(await readFile(join(game, 'Game.uproject'), 'utf8')).toBe('{}');
    expect(await readFile(join(game, 'Plugins/uapkg/mesh/asset.txt'), 'utf8')).toBe('old');
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const owner = lock.workspaces.members.inventory;
    expect(owner.devDependencies).toEqual({ mesh: '1.0.0' });
    expect(lock.shards[owner.shards['@scope/legacy']].git.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
  }, 60000);
  it('overrides a registry shard with a Git checkout and verifies the commit on frozen installs', async () => {
    const game = join(root, 'overridden-shard');
    await mkdir(game);
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(
      join(game, 'uapkg.json'),
      JSON.stringify({
        kind: 'project',
        name: 'game',
        version: '1.0.0',
        shards: { common: '^1' },
        overrides: { common: { git: url, branch: 'engine', subdirectory: 'Common', path: 'ThirdParty/Shared' } },
      }),
    );
    const result = JSON.parse(await fixtureCli(game, ['install', '--json']));
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'OVERRIDE_RANGE_MISMATCH',
        data: expect.objectContaining({ range: '^1', version: '2.0.0' }),
      }),
    );
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    expect(lock.shards[lock.rootShards.common].git.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(lock.packages).toEqual({});
    expect(await readFile(join(game, 'ThirdParty/Shared/include/shard.h'), 'utf8')).toContain('UAPKG_EMBEDDED');
    await fixtureCli(game, ['install', '--frozen']);
  }, 60000);
  it('uses a Git runtime override for a local runtime parent, including patch replay and state recovery', async () => {
    const game = join(root, 'git-runtime');
    const local = join(game, 'Suite');
    const target = 'ThirdParty/Runtime';
    await cp(join(repo, 'Runtime'), local, { recursive: true });
    await writeFile(
      join(local, 'uapkg.json'),
      JSON.stringify({
        kind: 'shard',
        shardType: 'runtime',
        name: 'suite',
        version: '1.0.0',
        build: { privateShards: ['runtime'] },
        shards: { runtime: '^1' },
      }),
    );
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(
      join(game, 'uapkg.json'),
      JSON.stringify({
        kind: 'project',
        name: 'game',
        version: '1.0.0',
        shards: { suite: 'local:Suite', runtime: '^1' },
        overrides: { runtime: { git: url, branch: 'engine', subdirectory: 'Runtime', path: target } },
      }),
    );
    await fixtureCli(game, ['install']);
    const text = (path: string) => readFile(join(game, path), 'utf8');
    const lock = JSON.parse(await text('uapkg.lock'));
    const { suite, runtime } = lock.rootShards;
    expect(lock.shards[suite].shards.runtime).toBe(runtime);
    expect(lock.shards[runtime].git.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
    const data = JSON.parse(await text('.uapkg/state/shards/bindings.json'));
    const ids = data.consumers[0].shards;
    const module = 'UapkgRt_' + ids.runtime;
    const rules = (id: string) => {
      const name = data.nodes[id].modules[0];
      return text(`Source/UapkgShardRuntime/${name}/${name}.Build.cs`);
    };
    expect(data.nodes[ids.suite].modules[0]).not.toBe('UapkgRt_' + ids.suite);
    expect(await rules(ids.suite)).toContain(
      `Uapkg.ConfigureRuntime(this, "${ids.suite}", ConditionalAddModuleDirectory)`,
    );
    expect(data.nodes[ids.suite].dependencies).toEqual([ids.runtime]);
    expect(await rules(ids.suite)).not.toContain('Projects');
    expect(await rules(ids.runtime)).toContain('Projects');
    expect(data.nodes[ids.runtime].modules).toEqual([module, 'Core', 'Json']);
    const added = target + '/src/More.cpp';
    await writeFile(join(game, added), '// new runtime translation unit\n');
    expect(await fixtureCli(game, ['patch', 'update', 'runtime'])).toContain('regenerate shard bindings');
    await rm(join(game, target), { recursive: true });
    await fixtureCli(game, ['install', '--frozen']);
    expect(await text(added)).toContain('new runtime translation unit');
    const pinned = await text('uapkg.lock');
    await rm(join(game, '.uapkg/state'), { recursive: true });
    await fixtureCli(game, ['install', '--frozen']);
    expect(await text('uapkg.lock')).toBe(pinned);
    expect(await rules(ids.runtime)).toContain('Projects');
    expect(await fixtureCli(game, ['patch', 'remove', 'runtime'])).toContain('regenerate shard bindings');
    await fixtureCli(game, ['install', '--frozen']);
    await expect(text(added)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60000);
  it('pins Git shards and keeps edited sources in one project', async () => {
    const game = join(root, 'shard-game');
    await mkdir(game);
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(join(game, 'uapkg.json'), JSON.stringify({ kind: 'project', name: 'game', version: '1.0.0' }));
    await fixtureCli(game, ['add', url, '--shard', '--subdirectory', 'Common', '--branch', 'engine']);
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const id = lock.rootShards.common;
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(lock.shards[id].git.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
    const pinned = join(game, 'Plugins', 'Inventory');
    await mkdir(pinned, { recursive: true });
    await writeFile(join(pinned, 'Inventory.uplugin'), '{}');
    await writeFile(
      join(pinned, 'uapkg.json'),
      JSON.stringify({
        kind: 'plugin',
        name: 'inventory',
        version: '1.0.0',
        shards: { common: { git: url, subdirectory: 'Common', commit: lock.shards[id].git.commit } },
      }),
    );
    await fixtureCli(game, ['add', './Plugins/Inventory']);
    const shared = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    expect(shared.packages.inventory.shards.common).toBe(id);
    expect(Object.keys(shared.shards)).toHaveLength(1);
    await fixtureCli(game, ['install', '--frozen']);
    const bindings = JSON.parse(await readFile(join(game, '.uapkg/state/shards/bindings.json'), 'utf8'));
    expect(bindings.nodes[bindings.consumers[0].shards.common].build).toEqual({
      privateDependencyModuleNames: ['Json'],
    });
    await fixtureCli(game, ['remove', 'inventory']);
    const relativeHeader = join('Plugins/uapkg/.shards/common', '2.0.0-' + id.slice(0, 8), 'include/shard.h');
    const header = join(game, relativeHeader);
    const original = await readFile(header, 'utf8');
    await writeFile(header, '// local edit\n' + original);
    expect(await fixtureCli(game, ['install', '--json'])).toContain('SHARD_MODIFIED');
    expect(await fixtureCli(game, ['install', '--frozen', '--json'], 1)).toContain('pristine');
    const other = join(root, 'clean-shard-game');
    await mkdir(other);
    for (const file of ['Game.uproject', 'uapkg.json', 'uapkg.lock']) await cp(join(game, file), join(other, file));
    await fixtureCli(other, ['install', '--frozen']);
    expect(await readFile(join(other, relativeHeader), 'utf8')).toBe(original);
    await fixtureCli(game, ['remove', '--shard', 'common']);
    expect(await readFile(header, 'utf8')).toContain('local edit');
    await fixtureCli(other, ['remove', '--shard', 'common']);
    await expect(readFile(join(other, relativeHeader))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }, 60000);

  it('captures a scoped Git shard patch by commit and replays it during a clean frozen install', async () => {
    const game = join(root, 'patched-shard');
    await mkdir(game);
    await writeFile(join(game, 'Game.uproject'), '{}');
    await writeFile(join(game, 'uapkg.json'), JSON.stringify({ kind: 'project', name: 'game', version: '1.0.0' }));
    await fixtureCli(game, ['add', url, '--shard', '--subdirectory', 'Legacy', '--branch', 'engine', '--pin']);
    const lock = JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8'));
    const id = lock.rootShards['@scope/legacy'];
    expect(lock.shards[id].override).toBe('@scope/legacy');
    const selector = '@scope/legacy@' + lock.shards[id].git.commit;
    const directory = join('Plugins/uapkg/.shards/@scope/legacy', '1.0.0-' + id.slice(0, 8));
    const header = join(directory, 'include/shard.h');
    const original = await readFile(join(game, header), 'utf8');
    const edited = '// patched\n' + original;
    await writeFile(join(game, header), edited);
    const addedSource = join(directory, 'src', 'added.cpp');
    await mkdir(join(game, addedSource, '..'), { recursive: true });
    await writeFile(join(game, addedSource), '// added\n');
    expect(await fixtureCli(game, ['patch', 'update', '@scope/legacy'])).toContain('regenerate shard bindings');
    const manifest = JSON.parse(await readFile(join(game, 'uapkg.json'), 'utf8'));
    const patch = manifest.patchedDependencies[selector];
    expect(patch).toMatch(/\.patch$/);
    expect(await fixtureCli(game, ['patch', 'show', selector, '--json'])).toContain('patched');
    const other = join(root, 'patched-shard-clean');
    await mkdir(join(other, 'patches'), { recursive: true });
    for (const file of ['Game.uproject', 'uapkg.json', 'uapkg.lock', patch])
      await cp(join(game, file), join(other, file));
    await fixtureCli(other, ['install', '--frozen']);
    expect(await readFile(join(other, header), 'utf8')).toBe(edited);
    expect(await readFile(join(other, addedSource), 'utf8')).toBe('// added\n');
    expect(await fixtureCli(other, ['patch', 'remove', selector])).toContain('regenerate shard bindings');
    await expect(readFile(join(other, addedSource))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(other, header), 'utf8')).toBe(original);
    await fixtureCli(other, ['install', '--frozen']);
    expect(await readFile(join(game, header), 'utf8')).toBe(edited);
  }, 60000);

  it('restores a patched plain Git plugin after switching between plugin folders', async () => {
    const { game, checkout } = await createGitProject('patched-game', 'Plugins/Mesh');
    await patchedPluginRoundTrip(game, checkout);
  }, 120000);
  it('skips unused or conflicting Git patches only for the requested install', async () => {
    const { game } = await createGitProject('patch-options-game', 'Plugins/Mesh');
    await verifyPatchInstallOptions(game);
  }, 120000);
  it('honors an explicit flat Git destination through update and removal', async () => {
    const path = 'Plugins/mesh';
    const { game } = await createGitProject('custom-game', 'Plugins/Mesh', path);
    const descriptor = join(game, path, 'FancyMesh.uplugin');
    await fixtureCli(game, ['install']);
    await fixtureCli(game, ['update', 'mesh']);
    expect(JSON.parse(await readFile(join(game, 'uapkg.lock'), 'utf8')).packages.mesh.git.path).toBe(path);
    expect(await readFile(descriptor, 'utf8')).toBe('{}');
    await expect(realpath(join(game, 'Plugins/uapkg/mesh'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fixtureCli(game, ['remove', 'mesh']);
    await expect(readFile(descriptor)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120000);
  it('discards matching Git plugin copies and keeps different plugins on forced link and unlink', async () => {
    const { game, checkout } = await createGitProject('manifest-game', 'Plugins/PackagedMesh');
    await fixtureCli(game, ['install']);
    await fixtureCli(game, ['link', checkout]);
    expect(await realpath(join(game, 'Plugins/uapkg/mesh'))).toBe(await realpath(checkout));
    await fixtureCli(game, ['unlink', 'mesh']);
    await writeFile(join(game, 'Plugins/uapkg/mesh/asset.txt'), 'patched Git asset\n');
    await fixtureCli(game, ['patch', 'update', 'mesh']);
    await writeFile(join(checkout, 'asset.txt'), 'sibling edits\n');
    await replacementPluginSwitches(game, checkout);
  }, 120000);
  it('reproduces the locked plugin, blocks destructive changes and preserves build products', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const first = git(repo, 'rev-parse', 'HEAD');
    const run = async (command: { execute(): Promise<number> }, expected = 0) => {
      output.mockClear();
      const result = await command.execute();
      const message = output.mock.calls.map(([x]) => String(x)).join('');
      expect(result, message).toBe(expected);
      return message;
    };
    const subdirectory = 'Plugins/Mesh';
    const unrelated = join(project, 'Plugins', 'mesh');
    await mkdir(unrelated, { recursive: true });
    await writeFile(join(unrelated, 'Personal.uplugin'), '{}');
    await run(
      new AddCommand(host(project), { ...options, spec: url, dev: false, pin: false, name: 'mesh', subdirectory }),
    );
    const lockPath = join(project, 'uapkg.lock');
    const original = await readFile(lockPath, 'utf8');
    expect(JSON.parse(original).packages.mesh.git.commit).toBe(first);
    expect(JSON.parse(await readFile(join(project, 'uapkg.json'), 'utf8')).dependencies.mesh).toEqual({
      git: url,
      subdirectory,
    });
    const installed = join(project, 'Plugins', 'uapkg', 'mesh');
    await writeFile(join(repo, subdirectory, 'asset.txt'), 'new');
    git(repo, 'commit', '-am', 'advance');
    const next = git(repo, 'rev-parse', 'HEAD');

    const fresh = join(root, 'fresh');
    await mkdir(fresh);
    for (const file of ['uapkg.json', 'uapkg.lock', 'Game.uproject']) await cp(join(project, file), join(fresh, file));
    vi.stubEnv(INTERNAL_PROFILE_HOME_ENV, join(root, 'fresh-profile'));
    await run(new InstallCommand(host(fresh), { ...options, frozen: true }));
    expect(await readFile(join(fresh, 'Plugins', 'uapkg', 'mesh', 'asset.txt'), 'utf8')).toBe('old');
    const repeated = await run(new InstallCommand(host(fresh), { ...options, frozen: true }));
    expect(JSON.parse(repeated).data.plan.unchanged).toBe(1);

    const update = () => new UpdateCommand(host(project), { ...options, specs: ['mesh'] });
    await mkdir(join(installed, 'Binaries'));
    await writeFile(join(installed, 'Binaries', 'build'), 'compiled');
    await writeFile(join(installed, 'asset.txt'), 'local');
    expect(await run(update(), 1)).toContain('asset.txt');
    expect(await readFile(lockPath, 'utf8')).toBe(original);
    expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe('local');
    await writeFile(join(installed, 'asset.txt'), 'old');
    expect(await run(update())).toContain(next);
    expect(await readFile(join(installed, 'asset.txt'), 'utf8')).toBe('new');
    const remove = () => new RemoveCommand(host(project), { ...options, packageName: 'mesh' });
    await mkdir(join(installed, '.git'));
    expect(await run(remove(), 1)).toContain('Protected Git repository');
    await rm(join(installed, '.git'), { recursive: true });
    await run(remove());
    await expect(readFile(join(installed, 'FancyMesh.uplugin'))).rejects.toThrow();
    expect(await readFile(join(installed, 'Binaries', 'build'), 'utf8')).toBe('compiled');
    expect(await readFile(join(unrelated, 'Personal.uplugin'), 'utf8')).toBe('{}');
  }, 120000);
  it('keeps hook grants bound to the reviewed commit and detects competing Unreal descriptors', async () => {
    const cwd = join(root, 'author-game');
    const descriptor = join(repo, 'Plugins', 'Mesh');
    await mkdir(cwd);
    await writeFile(join(cwd, 'Game.uproject'), '{}');
    await writeFile(join(cwd, 'uapkg.json'), JSON.stringify({ name: 'game', version: '1.0.0', kind: 'project' }));
    await mkdir(join(descriptor, '.uapkg', 'lifecycle'), { recursive: true });
    await writeFile(join(descriptor, '.uapkg', 'lifecycle', 'postinstall.mjs'), 'export default () => {};');
    await writeFile(
      join(descriptor, 'uapkg.json'),
      JSON.stringify({ kind: 'plugin', name: '@studio/mesh', version: '1.0.0' }),
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'manifest plugin');
    const app = host(cwd);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const result = await new AddCommand(app, {
      ...options,
      spec: url,
      subdirectory: 'Plugins/Mesh',
      dev: false,
      pin: false,
    }).execute();
    expect(result, String(out.mock.lastCall?.[0])).toBe(0);
    expect(String(out.mock.lastCall?.[0])).toContain('LIFECYCLE_APPROVAL_REQUIRED');
    const approve = new PermissionsCommand(app, {
      command: 'permissions',
      action: 'approve',
      cwd,
      packageName: '@studio/mesh',
      capability: 'postinstall',
    });
    expect(await approve.execute()).toBe(0);
    const saved = JSON.parse(await readFile(join(cwd, 'uapkg.json'), 'utf8')).permissions.releases[0];
    git(repo, 'commit', '--allow-empty', '-m', 'same package bytes different revision');
    out.mockClear();
    expect(
      await new UpdateCommand(host(cwd), { ...options, specs: ['@studio/mesh'] }).execute(),
      String(out.mock.lastCall?.[0]),
    ).toBe(0);
    expect(String(out.mock.lastCall?.[0])).toContain('LIFECYCLE_APPROVAL_REQUIRED');
    const manager = host(cwd);
    const lock = await manager.packageManifest.readLockfile();
    if (!lock.ok) throw new Error('lock missing');
    const release = await manager.installer.getVerifiedRelease(lock.value, cwd, '@studio/mesh');
    expect(release.installedPath).toBe(join(cwd, 'Plugins', 'uapkg', '@studio', 'mesh'));
    expect(release.integrity).toBe(saved.integrity);
    expect(release.registryId).not.toBe(saved.registryId);

    await mkdir(join(repo, 'other'));
    await writeFile(join(repo, 'other', 'FancyMesh.uplugin'), '{}');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'duplicate descriptor');
    const original = await readFile(join(cwd, 'uapkg.lock'), 'utf8');
    expect(
      await new AddCommand(host(cwd), {
        ...options,
        spec: url,
        name: 'other',
        subdirectory: 'other',
        dev: false,
        pin: false,
      }).execute(),
    ).toBe(1);
    expect(String(out.mock.lastCall?.[0])).toContain('descriptor');
    expect(await readFile(join(cwd, 'uapkg.lock'), 'utf8')).toBe(original);
  }, 120000);
});

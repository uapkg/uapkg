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

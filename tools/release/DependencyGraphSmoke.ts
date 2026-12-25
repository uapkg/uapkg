import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type Run = (dir: string, args: string[], exit?: number) => Promise<string>;
const version = '1.0.0';

async function json(dir: string, file: string, data: unknown) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), JSON.stringify(data));
}

async function plugin(dir: string, name: string, extra: object = {}) {
  await json(dir, 'uapkg.json', { kind: 'plugin', name, version, ...extra });
  await json(dir, name[0]!.toUpperCase() + name.slice(1) + '.uplugin', { FileVersion: 3 });
}

async function lock(dir: string) {
  return JSON.parse(await readFile(join(dir, 'uapkg.lock'), 'utf8')).packages;
}

// Exercise the actual Git transport and intentionally move the branch after locking it.
async function gitProject(dir: string, env: NodeJS.ProcessEnv, run: Run) {
  const root = join(dir, 'remotes');
  const repo = join(root, 'tools.git');
  await plugin(repo, 'tools');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', windowsHide: true, env }).trim();
  git('init', '-b', 'main');
  function snapshot() {
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'Test input',
    );
    return git('rev-parse', 'HEAD');
  }
  const commit = snapshot();
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') return reject(new Error('No port for Git fixture'));
      probe.close(() => resolve(addr.port));
    });
  });
  const url = 'git://127.0.0.1:' + port + '/tools.git';
  const server = spawn(
    'git',
    ['daemon', '--reuseaddr', '--export-all', '--base-path=' + root, '--port=' + port, '--listen=127.0.0.1'],
    { cwd: root, stdio: 'ignore', windowsHide: true, env },
  );
  try {
    for (let i = 0; ; i++) {
      try {
        assert.equal(git('ls-remote', url, 'HEAD').split(/\s/)[0], commit);
        break;
      } catch (error) {
        if (i === 25) throw error;
        await delay(100);
      }
    }
    const client = join(dir, 'Plugins/client');
    const dep = { git: url, branch: 'main' };
    await plugin(client, 'client', { peerDependencies: { tools: '^1' } });
    const manifest = {
      name: 'game',
      kind: 'project',
      version,
      dependencies: { tools: dep, client: 'local:./Plugins/client' },
    };
    await json(dir, 'uapkg.json', manifest);
    await run(dir, ['install']);
    assert.equal((await lock(dir)).tools.git.commit, commit);
    await plugin(client, 'client', { peerDependencies: { tools: '^2' } });
    assert.match(await run(dir, ['install'], 1), /VERSION_(NOT_FOUND|CONFLICT)/);
    await plugin(client, 'client', { dependencies: { tools: { git: url, commit } } });
    await run(dir, ['install']);
    const entry = (await lock(dir)).tools;
    assert.deepEqual(entry.gitSelectors, ['branch:main', 'commit:' + commit]);
    await writeFile(join(repo, 'revision.txt'), 'new branch revision');
    snapshot();
    await run(dir, ['install', '--frozen']);
    assert.equal((await lock(dir)).tools.git.commit, commit);
    assert.match(await run(dir, ['update'], 1), /SOURCE_COLLISION/);
    assert.equal((await lock(dir)).tools.git.commit, commit);
  } finally {
    if (server.pid && server.exitCode === null && process.platform === 'win32') {
      // taskkill can report an already-exited worker even when the server was stopped.
      spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else server.kill();
    for (let i = 0; i < 100 && server.exitCode === null && server.signalCode === null; i++) await delay(50);
  }
  assert.ok(server.exitCode !== null || server.signalCode !== null, 'Git fixture server did not stop');
}

/** Regressions that need a real packaged CLI, fresh locks, transport and filesystem links. */
export async function smokeDependencyGraph(temp: string, config: object, env: NodeJS.ProcessEnv, run: Run) {
  async function game(name: string) {
    const dir = join(temp, 'graphs', name);
    await json(join(dir, '.uapkg'), 'config.json', config);
    await json(dir, 'Game.uproject', { FileVersion: 3 });
    return dir;
  }
  const dir = await game('links');
  const base = {
    kind: 'project',
    name: 'game',
    version,
    dependencies: { adapter: { registry: 'secondary', version } },
  };
  await json(dir, 'uapkg.json', base);
  await run(dir, ['install']);
  assert.equal((await lock(dir)).tools.registry, 'secondary');
  const checkout = join(dir, 'checkout');
  const file = join(dir, 'uapkg.lock');
  const before = await readFile(file, 'utf8');
  await plugin(checkout, 'tools', { dependencies: { adapter: version } });
  assert.match(await run(dir, ['link', 'tools', './checkout'], 1), /tools.*adapter.*tools/);
  const linked = { ...base, overrides: { tools: 'link:./checkout' } };
  await json(dir, 'uapkg.json', linked);
  assert.match(await run(dir, ['install'], 1), /tools.*adapter.*tools/);
  assert.equal(await readFile(file, 'utf8'), before);
  await plugin(checkout, 'tools');
  const path = join(dir, 'Plugins/uapkg/tools');
  await run(dir, ['install']);
  await json(dir, 'uapkg.json', base);
  await run(dir, ['install', '--dry-run']);
  assert.equal(await realpath(path), await realpath(checkout));
  await run(dir, ['install']);
  assert.notEqual(await realpath(path), await realpath(checkout));
  assert.equal(await readFile(file, 'utf8'), before);
  await run(dir, ['install', '--frozen']);

  const workspace = await game('members');
  await plugin(join(workspace, 'Plugins/tools'), 'tools');
  await plugin(join(workspace, 'Plugins/client'), 'client', { peerDependencies: { tools: '^1' } });
  await json(workspace, 'uapkg.json', {
    ...base,
    workspaces: ['Plugins/tools', 'Plugins/client'],
    dependencies: { client: 'workspace:*', tools: 'workspace:*' },
  });
  await run(workspace, ['install']);
  const members = await lock(workspace);
  assert.equal(members.tools.local, 'Plugins/tools');
  assert.equal(members.client.dependencies.tools, version);
  await gitProject(await game('git'), env, run);
  process.stdout.write('Packaged CLI graph checks passed.\n');
}

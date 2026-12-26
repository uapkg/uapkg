import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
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

// Two nodes per layer, each depending on both nodes in the next layer.
// The final pair resolves the same release from two different registries.
export async function smokeWhy(temp: string, config: object, shard: string, run: Run) {
  const dir = join(temp, 'why');
  const layers = 12;
  const name = (level: number, side: number) => 'layer' + level + (side ? 'b' : 'a');
  const folder = (level: number) => (level < 6 ? 'Plugins' : 'Lib');
  function pair(level: number, from: string) {
    return Object.fromEntries(
      [0, 1].map((side) => {
        const child = name(level, side);
        return [child, 'local:' + from + folder(level) + '/' + child];
      }),
    );
  }
  await json(dir, 'Game.uproject', { FileVersion: 3 });
  await json(join(dir, '.uapkg'), 'config.json', config);
  await json(dir, 'uapkg.json', { name: 'game', kind: 'project', version, dependencies: pair(0, './') });
  for (let level = 0; level < layers; level++) {
    for (const side of [0, 1]) {
      const pkg = name(level, side);
      const src = join(dir, folder(level), pkg);
      const dependencies =
        level + 1 === layers
          ? { [shard]: { version, registry: side ? 'secondary' : 'default' } }
          : pair(level + 1, '../../');
      if (folder(level) === 'Plugins') {
        await plugin(src, pkg, { dependencies });
      } else {
        await json(src, 'uapkg.json', {
          name: pkg,
          version,
          kind: 'shard',
          shardType: 'embedded',
          dependencies,
          build: { privateShards: Object.keys(dependencies) },
        });
        await mkdir(join(src, 'include'), { recursive: true });
        await writeFile(join(src, 'include/shard.h'), '#pragma once\nnamespace UAPKG_EMBEDDED {}\n');
      }
    }
  }
  await run(dir, ['install', '--json']);
  const { shards } = JSON.parse(await readFile(join(dir, 'uapkg.lock'), 'utf8'));
  const { data } = JSON.parse(await run(dir, ['why', shard, '--json']));
  assert.equal(data.totalPaths, '4096');
  assert.equal(data.truncated, true);
  assert.equal(data.paths.length, 50);
  const seen = new Set<string>();
  const origins = new Map<string, string>();
  for (const { path } of data.paths) {
    assert.equal(path.length, layers + 1);
    assert.equal(path[0].kind, 'plugin');
    assert.equal(path[0].source, 'local');
    assert.equal(path[6].kind, 'shard');
    const leaf = path.at(-1);
    assert.equal(leaf.name, shard);
    assert.equal(leaf.version, version);
    assert.equal(leaf.source, 'registry');
    assert.equal(leaf.registry, shards[leaf.id].registry);
    origins.set(leaf.registry, leaf.id);
    seen.add(JSON.stringify(path));
  }
  assert.equal(seen.size, 50);
  assert.deepEqual(new Set(origins.keys()), new Set(['default', 'secondary']));
  assert.equal(new Set(origins.values()).size, 2);
  const text = await run(dir, ['why', shard]);
  assert.match(text, /Showing 50 of 4096 dependency paths/);
  for (const [registry, id] of origins) assert.ok(text.includes('registry ' + registry + ', ' + id.slice(0, 12)));
  const missing = JSON.parse(await run(dir, ['why', 'missing', '--json'], 3)).data;
  assert.equal(missing.totalPaths, '0');
  assert.equal(missing.truncated, false);
  assert.deepEqual(missing.paths, []);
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
    const tools = JSON.parse(await run(dir, ['why', 'tools'])).data.paths[0].path[0];
    assert.equal(tools.source, 'git');
    assert.equal(tools.git.commit, commit);
    await plugin(client, 'client', { peerDependencies: { tools: '^2' } });
    const [conflict] = JSON.parse(await run(dir, ['install'], 1)).diagnostics;
    assert.equal(conflict.code, 'GIT_VERSION_CONFLICT');
    assert.equal(conflict.data.packageName, 'tools');
    assert.equal(conflict.data.commit, commit);
    assert.equal(conflict.data.version, version);
    assert.deepEqual(conflict.data.peers, [{ consumer: 'client', range: '^2' }]);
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
  const source = join(checkout, 'Source');
  await mkdir(source);
  await writeFile(join(source, 'Probe.cpp'), '// local checkout\n');
  const path = join(dir, 'Plugins/uapkg/tools');
  const marker = join(path, '.uapkg-mount.json');
  await run(dir, ['install']);
  const mount = await readFile(marker, 'utf8');
  await json(dir, 'uapkg.json', base);
  await run(dir, ['install', '--dry-run']);
  // Previewing the switch back to the release must leave the isolated mount intact.
  assert.ok((await lstat(path)).isDirectory());
  assert.notEqual(await realpath(path), await realpath(checkout));
  assert.equal(await realpath(join(path, 'Source')), await realpath(source));
  assert.equal(await readFile(marker, 'utf8'), mount);
  await run(dir, ['install']);
  assert.ok((await lstat(join(path, 'Tools.uplugin'))).isFile());
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await assert.rejects(lstat(join(path, 'Source')), { code: 'ENOENT' });
  assert.equal(await readFile(join(source, 'Probe.cpp'), 'utf8'), '// local checkout\n');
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

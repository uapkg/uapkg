import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { acquireGitSource, gitSnapshotIntegrity, inspectShardSource } from '../src/git/GitSource.ts';

let root: string;
let repo: string;
let cacheRoot: string;
let server: ChildProcess;
let url: string;
let commit: string;
const isolatedEnvironment = new Map<string, string | undefined>();

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_LFS_SKIP_PUSH: '1', GIT_LFS_SKIP_SMUDGE: '1' },
  }).trim();
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.on('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      if (!address || typeof address === 'string') return reject(new Error('No port'));
      listener.close(() => resolve(address.port));
    });
  });
}

describe('Git source snapshots', () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'uapkg-git-test-'));
    const globalConfig = join(root, 'isolated-gitconfig');
    await writeFile(globalConfig, '');
    const env: Record<string, string | undefined> = {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_COUNT: '0',
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      GIT_ASKPASS: 'false',
      SSH_ASKPASS: 'false',
    };
    for (const [key, value] of Object.entries(env)) {
      isolatedEnvironment.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    repo = join(root, 'source');
    cacheRoot = join(root, 'cache');
    await mkdir(join(repo, 'plugins', 'Widget'), { recursive: true });
    git(repo, 'init', '-b', 'develop');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test');
    await writeFile(join(repo, 'plugins', 'Widget', 'Widget.uplugin'), '{}');
    await writeFile(join(repo, 'plugins', 'Widget', 'file.txt'), 'original');
    await writeFile(join(repo, 'plugins', 'Widget', 'lines.txt'), 'one\ntwo\n');
    const external = join(repo, 'plugins', 'External');
    await mkdir(external);
    await writeFile(join(external, 'External.uplugin'), '{}');
    await writeFile(
      join(external, 'uapkg.json'),
      JSON.stringify({
        name: 'external',
        kind: 'plugin',
        version: '1.0.0',
        dependencies: { inventory: 'workspace:*' },
      }),
    );
    for (const [name, common] of Object.entries({
      counter: '^1',
      invalid: 'local:../Common',
      external: 'catalog:legacy',
      runtime: '^1',
      incomplete: '^1',
    })) {
      const shard = join(repo, 'shards', name);
      await mkdir(join(shard, 'include'), { recursive: true });
      if (name !== 'runtime') await writeFile(join(shard, 'include', 'shard.h'), 'namespace UAPKG_EMBEDDED {}');
      await writeFile(
        join(shard, 'uapkg.json'),
        JSON.stringify({
          name,
          kind: 'shard',
          shardType: name === 'runtime' || name === 'incomplete' ? 'runtime' : 'embedded',
          version: '2.0.0',
          dependencies: { common },
          build: {
            privateShards: ['common'],
            ...((name === 'runtime' || name === 'incomplete') && { publicDependencyModuleNames: ['Json'] }),
          },
        }),
      );
    }
    const runtime = join(repo, 'shards/runtime');
    await mkdir(join(runtime, 'include'), { recursive: true });
    await mkdir(join(runtime, 'src'));
    await writeFile(join(runtime, 'include/shard.h'), '// shared header');
    await writeFile(join(runtime, 'src/State.cpp'), '// shared source');
    await writeFile(join(repo, '.gitattributes'), '*.txt text\n');
    await writeFile(join(repo, 'outside.txt'), 'not a plugin file');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'initial');
    commit = git(repo, 'rev-parse', 'HEAD');
    git(root, 'clone', '--bare', repo, 'remote.git');
    const port = await freePort();
    url = `git://127.0.0.1:${port}/remote.git`;
    server = spawn(
      'git',
      ['daemon', '--reuseaddr', '--export-all', `--base-path=${root}`, '--listen=127.0.0.1', `--port=${port}`],
      { stdio: 'ignore', windowsHide: true },
    );
    // ls-remote retries only during daemon startup.
    let ready = false;
    for (let i = 0; i < 30 && !ready; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        git(root, 'ls-remote', url);
        ready = true;
      } catch {
        /* starting */
      }
    }
    if (!ready) throw new Error('Git daemon failed to start.');
  }, 30000);

  afterAll(async () => {
    try {
      if (server?.pid && process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/pid', String(server.pid), '/t', '/f'], { stdio: 'ignore' });
        } catch {
          /* Already stopped. */
        }
      } else server?.kill();
      if (root) await rm(root, { recursive: true, force: true });
    } finally {
      for (const [key, value] of isolatedEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('uses the remote default branch, installs the selected directory, and verifies a pinned cache', async () => {
    const source = { url, subdirectory: 'plugins/Widget' };
    const first = await acquireGitSource(source, { cacheRoot });
    expect(first.commit).toBe(commit);
    expect(first.descriptorName).toBe('Widget');
    expect(first.manifest).toBeUndefined();
    expect(await readFile(join(first.snapshotDir, 'file.txt'), 'utf8')).toBe('original');
    await expect(readFile(join(first.snapshotDir, 'outside.txt'))).rejects.toThrow();
    expect(await gitSnapshotIntegrity(first.snapshotDir)).toBe(first.integrity);
    await writeFile(join(first.snapshotDir, 'file.txt'), 'corrupt');
    const restored = await acquireGitSource({ ...source, commit }, { cacheRoot, expectedIntegrity: first.integrity });
    expect(await readFile(join(restored.snapshotDir, 'file.txt'), 'utf8')).toBe('original');
  }, 30000);

  it('verifies pinned Git shards separately from plugin snapshots and refuses remote local sources', async () => {
    const source = { url, commit, subdirectory: 'shards/counter' };
    const shard = await acquireGitSource(source, { cacheRoot, kind: 'shard' });
    expect(shard.manifest).toMatchObject({
      name: 'counter',
      kind: 'shard',
      dependencies: { common: { version: '^1' } },
    });
    expect(await acquireGitSource(source, { cacheRoot, kind: 'shard', expectedIntegrity: shard.integrity })).toEqual(
      shard,
    );
    await expect(acquireGitSource(source, { cacheRoot })).rejects.toThrow('.uplugin');
    await expect(
      acquireGitSource({ ...source, subdirectory: 'shards/invalid' }, { cacheRoot, kind: 'shard' }),
    ).rejects.toThrow('local dependencies');
    await expect(
      acquireGitSource({ ...source, subdirectory: 'plugins/Widget' }, { cacheRoot, kind: 'shard' }),
    ).rejects.toThrow('Git shard requires a valid shard uapkg.json');
  }, 30000);

  it('pins a runtime Git runtime with module declarations and rejects incomplete runtime checkouts', async () => {
    const source = { url, commit, subdirectory: 'shards/runtime' };
    const snapshot = await acquireGitSource(source, { cacheRoot, kind: 'shard' });
    expect(snapshot.manifest).toMatchObject({
      name: 'runtime',
      build: { publicDependencyModuleNames: ['Json'] },
      dependencies: { common: { version: '^1' } },
    });
    expect(await inspectShardSource(snapshot.snapshotDir, snapshot.manifest)).toEqual(['src/State.cpp']);
    expect(await acquireGitSource(source, { cacheRoot, kind: 'shard', expectedIntegrity: snapshot.integrity })).toEqual(
      snapshot,
    );
    await expect(
      acquireGitSource({ ...source, subdirectory: 'shards/incomplete' }, { cacheRoot, kind: 'shard' }),
    ).rejects.toThrow('at least one .cpp');
  }, 30000);

  it('rejects Git sources that try to resolve against consumer workspaces or catalogs', async () => {
    await expect(acquireGitSource({ url, commit, subdirectory: 'plugins/External' }, { cacheRoot })).rejects.toThrow(
      'workspace or catalog',
    );
    await expect(
      acquireGitSource({ url, commit, subdirectory: 'shards/external' }, { cacheRoot, kind: 'shard' }),
    ).rejects.toThrow('workspace or catalog');
  }, 30000);

  it('honors explicit branches and reads package metadata', async () => {
    git(repo, 'checkout', '-b', 'feature');
    await writeFile(
      join(repo, 'plugins', 'Widget', 'uapkg.json'),
      JSON.stringify({ name: 'widget', version: '1.2.3', kind: 'plugin', dependencies: { other: '^1.0.0' } }),
    );
    git(repo, 'add', 'plugins/Widget/uapkg.json');
    git(repo, 'commit', '-m', 'metadata');
    git(repo, 'push', join(root, 'remote.git'), 'feature');
    const result = await acquireGitSource({ url, branch: 'feature', subdirectory: 'plugins/Widget' }, { cacheRoot });
    expect(result.manifest?.name).toBe('widget');
    expect(result.manifest?.dependencies?.other.version).toBe('^1.0.0');
    expect(result.commit).not.toBe(commit);
    await writeFile(join(repo, 'plugins', 'Widget', 'file.txt'), 'updated');
    git(repo, 'add', 'plugins/Widget/file.txt');
    git(repo, 'commit', '-m', 'update feature');
    git(repo, 'push', join(root, 'remote.git'), 'feature');
    const updated = await acquireGitSource({ url, branch: 'feature', subdirectory: 'plugins/Widget' }, { cacheRoot });
    expect(updated.commit).not.toBe(result.commit);
    expect(await readFile(join(updated.snapshotDir, 'file.txt'), 'utf8')).toBe('updated');
  }, 30000);

  it('rejects unsafe sources and corrupt lock integrity', async () => {
    await expect(acquireGitSource({ url: 'file:///tmp/repo' }, { cacheRoot })).rejects.toThrow('HTTPS, SSH, or Git');
    await expect(acquireGitSource({ url, subdirectory: '../outside' }, { cacheRoot })).rejects.toThrow(
      'repository-relative',
    );
    await expect(acquireGitSource({ url, branch: 'main^{tree}' }, { cacheRoot })).rejects.toThrow('Invalid Git branch');
    await expect(
      acquireGitSource(
        { url, commit, subdirectory: 'plugins/Widget' },
        { cacheRoot, expectedIntegrity: `sha256:${'0'.repeat(64)}` },
      ),
    ).rejects.toThrow('integrity');
    const unavailable = 'f'.repeat(40);
    await expect(acquireGitSource({ url, commit: unavailable }, { cacheRoot })).rejects.toThrow(unavailable);
  }, 30000);

  it('rejects a cache and its metadata both changed after the lock was written', async () => {
    const isolated = join(root, 'tampered-cache');
    const source = { url, commit, subdirectory: 'plugins/Widget' };
    const initial = await acquireGitSource(source, { cacheRoot: isolated });
    await writeFile(join(initial.snapshotDir, 'file.txt'), 'changed');
    await writeFile(join(dirname(initial.snapshotDir), 'integrity'), await gitSnapshotIntegrity(initial.snapshotDir));
    await expect(
      acquireGitSource(source, { cacheRoot: isolated, expectedIntegrity: initial.integrity }),
    ).rejects.toThrow('integrity');
  }, 30000);

  it('publishes a complete snapshot when fetches race', async () => {
    const isolated = join(root, 'concurrent-cache');
    const source = { url, commit, subdirectory: 'plugins/Widget' };
    const [first, second] = await Promise.all([
      acquireGitSource(source, { cacheRoot: isolated }),
      acquireGitSource(source, { cacheRoot: isolated }),
    ]);
    expect(second.integrity).toBe(first.integrity);
    expect(await gitSnapshotIntegrity(first.snapshotDir)).toBe(first.integrity);
    expect(await readFile(join(second.snapshotDir, 'file.txt'), 'utf8')).toBe('original');
  }, 30000);

  it('initializes in-scope submodules recursively without fetching unrelated submodules', async () => {
    const grandchild = join(root, 'grandchild');
    await mkdir(grandchild);
    git(grandchild, 'init', '-b', 'main');
    git(grandchild, 'config', 'user.email', 'test@example.invalid');
    git(grandchild, 'config', 'user.name', 'Test');
    await writeFile(join(grandchild, 'nested.txt'), 'nested content');
    await writeFile(join(grandchild, 'Nested.uplugin'), '{}');
    git(grandchild, 'add', '.');
    git(grandchild, 'commit', '-m', 'nested');
    git(root, 'clone', '--bare', grandchild, 'grandchild.git');
    const child = join(root, 'child');
    await mkdir(child);
    git(child, 'init', '-b', 'main');
    git(child, 'config', 'user.email', 'test@example.invalid');
    git(child, 'config', 'user.name', 'Test');
    await writeFile(join(child, 'asset.txt'), 'submodule content');
    git(child, 'submodule', 'add', url.replace('remote.git', 'grandchild.git'), 'nested');
    git(child, 'add', '.');
    git(child, 'commit', '-m', 'asset');
    git(root, 'clone', '--bare', child, 'child.git');
    const childUrl = url.replace('remote.git', 'child.git');
    git(repo, 'checkout', '-b', 'submodules');
    git(repo, 'submodule', 'add', childUrl, 'plugins/Widget/Assets');
    git(repo, 'submodule', 'add', childUrl, 'plugins/Widget/Skip');
    git(repo, 'config', '-f', '.gitmodules', 'submodule.plugins/Widget/Skip.update', 'none');
    git(repo, 'submodule', 'add', childUrl, 'unrelated');
    git(repo, 'config', '-f', '.gitmodules', 'submodule.unrelated.url', 'git://127.0.0.1:1/unreachable.git');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'submodules');
    git(repo, 'push', join(root, 'remote.git'), 'submodules');
    const result = await acquireGitSource({ url, branch: 'submodules', subdirectory: 'plugins/Widget' }, { cacheRoot });
    expect(await readFile(join(result.snapshotDir, 'Assets', 'asset.txt'), 'utf8')).toBe('submodule content');
    expect(await readFile(join(result.snapshotDir, 'Assets', 'nested', 'nested.txt'), 'utf8')).toBe('nested content');
    await expect(readFile(join(result.snapshotDir, 'Skip', 'asset.txt'))).rejects.toThrow();
    await expect(readFile(join(result.snapshotDir, 'Assets', '.git'))).rejects.toThrow();
    const nested = await acquireGitSource(
      { url, branch: 'submodules', subdirectory: 'plugins/Widget/Assets/nested' },
      { cacheRoot },
    );
    expect(nested.descriptorName).toBe('Nested');
    expect(await readFile(join(nested.snapshotDir, 'nested.txt'), 'utf8')).toBe('nested content');
  }, 120000);

  it('uses stable line endings even if the user enables autocrlf', async () => {
    const config = join(root, 'gitconfig');
    await writeFile(config, '[core]\n  autocrlf = true\n');
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      const result = await acquireGitSource({ url, branch: 'develop', subdirectory: 'plugins/Widget' }, { cacheRoot });
      expect(await readFile(join(result.snapshotDir, 'lines.txt'), 'utf8')).toBe('one\ntwo\n');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  }, 30000);

  it('materializes only selected Git LFS assets using the configured credentials', async () => {
    const included = Buffer.from('real Unreal asset bytes');
    const includedNested = Buffer.from('asset in a nested Git submodule');
    const excluded = Buffer.from('unrelated test project asset');
    const oid = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
    const objects = new Map([
      [oid(included), included],
      [oid(includedNested), includedNested],
      [oid(excluded), excluded],
    ]);
    const requested: string[] = [];
    const unauthorized: string[] = [];
    const lfs = createHttpServer((request, response) => {
      if (request.headers.authorization !== 'Basic Zml4dHVyZTpmaXh0dXJl') {
        unauthorized.push(request.url ?? '');
        response.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end();
        return;
      }
      if (request.method === 'POST' && request.url === '/objects/batch') {
        let body = '';
        request.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on('end', () => {
          const batch = JSON.parse(body) as { objects: { oid: string; size: number }[] };
          const address = lfs.address();
          if (!address || typeof address === 'string') throw new Error('Missing LFS address');
          response.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
          response.end(
            JSON.stringify({
              objects: batch.objects.map((object) => ({
                ...object,
                actions: {
                  download: {
                    href: `http://127.0.0.1:${address.port}/objects/${object.oid}`,
                    header: { Authorization: 'Basic Zml4dHVyZTpmaXh0dXJl' },
                  },
                },
              })),
            }),
          );
        });
        return;
      }
      const id = request.url?.split('/').at(-1) ?? '';
      const contents = objects.get(id);
      if (!contents) {
        response.writeHead(404).end();
        return;
      }
      requested.push(id);
      response.writeHead(200, { 'content-length': contents.length }).end(contents);
    });
    await new Promise<void>((resolve) => lfs.listen(0, '127.0.0.1', resolve));
    const address = lfs.address();
    if (!address || typeof address === 'string') throw new Error('Missing LFS address');
    const config = join(root, 'lfs-gitconfig');
    await writeFile(
      config,
      '[credential]\n  helper =\n  helper = "!f() { echo username=fixture; echo password=fixture; }; f"\n',
    );
    const previous = process.env.GIT_CONFIG_GLOBAL;
    try {
      git(repo, 'checkout', '-b', 'lfs-success', 'develop');
      await mkdir(join(repo, 'other'), { recursive: true });
      await writeFile(join(repo, '.lfsconfig'), `[lfs]\n  url = http://127.0.0.1:${address.port}\n`);
      await writeFile(join(repo, '.gitattributes'), '*.txt text\n*.uasset filter=lfs diff=lfs merge=lfs -text\n');
      const pointer = (bytes: Buffer) =>
        `version https://git-lfs.github.com/spec/v1\noid sha256:${oid(bytes)}\nsize ${bytes.length}\n`;
      await writeFile(join(repo, 'plugins', 'Widget', 'asset.uasset'), pointer(included));
      await writeFile(join(repo, 'other', 'asset.uasset'), pointer(excluded));
      const submodule = join(root, 'lfs-child');
      await mkdir(submodule);
      git(submodule, 'init', '-b', 'main');
      git(submodule, 'config', 'user.email', 'test@example.invalid');
      git(submodule, 'config', 'user.name', 'Test');
      await writeFile(join(submodule, '.lfsconfig'), `[lfs]\n  url = http://127.0.0.1:${address.port}\n`);
      await writeFile(join(submodule, '.gitattributes'), '*.uasset filter=lfs diff=lfs merge=lfs -text\n');
      await writeFile(join(submodule, 'nested.uasset'), pointer(includedNested));
      git(submodule, 'add', '.');
      git(submodule, 'commit', '-m', 'nested LFS asset');
      git(root, 'clone', '--bare', submodule, 'lfs-child.git');
      git(repo, 'submodule', 'add', url.replace('remote.git', 'lfs-child.git'), 'plugins/Widget/Embedded');
      git(
        repo,
        'add',
        '.gitmodules',
        '.lfsconfig',
        '.gitattributes',
        'plugins/Widget/asset.uasset',
        'other/asset.uasset',
        'plugins/Widget/Embedded',
      );
      git(repo, 'commit', '-m', 'LFS assets');
      git(repo, 'push', join(root, 'remote.git'), 'lfs-success');
      process.env.GIT_CONFIG_GLOBAL = config;
      const result = await acquireGitSource(
        { url, branch: 'lfs-success', subdirectory: 'plugins/Widget' },
        { cacheRoot },
      );
      expect(await readFile(join(result.snapshotDir, 'asset.uasset'))).toEqual(included);
      expect(await readFile(join(result.snapshotDir, 'Embedded', 'nested.uasset'))).toEqual(includedNested);
      const repeated = await acquireGitSource(
        { url, branch: 'lfs-success', subdirectory: 'plugins/Widget' },
        { cacheRoot },
      );
      expect(repeated.integrity).toBe(result.integrity);
      expect(requested.sort()).toEqual([oid(included), oid(includedNested)].sort());
      expect(unauthorized.length).toBeGreaterThan(0);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
      await new Promise<void>((resolve) => lfs.close(() => resolve()));
    }
  }, 120000);

  it('does not install an unresolved Git LFS pointer as plugin content', async () => {
    git(repo, 'checkout', '-b', 'missing-lfs', 'develop');
    await writeFile(
      join(repo, 'plugins', 'Widget', 'asset.uasset'),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 20\n`,
    );
    git(repo, 'add', 'plugins/Widget/asset.uasset');
    git(repo, 'commit', '-m', 'missing LFS object');
    git(repo, 'push', join(root, 'remote.git'), 'missing-lfs');
    await expect(
      acquireGitSource({ url, branch: 'missing-lfs', subdirectory: 'plugins/Widget' }, { cacheRoot }),
    ).rejects.toThrow('Git LFS');
  }, 30000);
});

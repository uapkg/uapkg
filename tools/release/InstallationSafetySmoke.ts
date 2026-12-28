import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

type Run = (dir: string, args: string[], exit?: number, timeout?: number) => Promise<string>;

async function files(root: string) {
  const snapshot: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const key = relative(root, file).replaceAll('\\', '/');
    snapshot[key] = createHash('sha256')
      .update(await readFile(file))
      .digest('hex');
  }
  return snapshot;
}

/** Exercise the shipped resolver, project writer, generated runtime tree and registry lock together. */
export async function smokeInstallationSafety(temp: string, config: object, caches: string[], run: Run) {
  async function project(name: string, dependencies: Record<string, string>, vendor = false) {
    const dir = join(temp, name);
    await mkdir(join(dir, '.uapkg'), { recursive: true });
    await writeFile(join(dir, '.uapkg/config.json'), JSON.stringify({ ...config, install: { shardIndexing: false } }));
    await writeFile(join(dir, 'Game.uproject'), '{"FileVersion":3}');
    await writeFile(
      join(dir, 'uapkg.json'),
      JSON.stringify({ kind: 'project', name, version: '1.0.0', dependencies, vendor }),
    );
    return dir;
  }

  async function previews() {
    const dir = await project('previews', { tools: '1.0.0' }, true);
    async function preview(args: string[], change: string) {
      const before = await files(dir);
      const report = JSON.parse(await run(dir, [...args, '--dry-run']));
      assert.equal(report.data.plan[change], 1);
      assert.deepEqual(await files(dir), before, 'Preview wrote project files: ' + args.join(' '));
    }
    await preview(['install'], 'added');
    await run(dir, ['install']);
    await preview(['remove', 'tools'], 'removed');
    await preview(['update', 'tools@1.1.0'], 'updated');
    await preview(['add', 'tools@1.1.0', '--registry', 'default'], 'updated');
    await run(dir, ['vendor', 'verify']);
    await run(dir, ['install', '--frozen']);
    assert.equal(JSON.parse(await readFile(join(dir, 'uapkg.lock'), 'utf8')).packages.tools.version, '1.0.0');
  }

  async function removal() {
    const dir = await project('recovery', { counter: '1.0.0' });
    await run(dir, ['install']);
    await rename(join(dir, '.uapkg/state/shard-receipts'), join(temp, 'missing-receipts'));
    const before = await files(dir);
    assert.ok(
      Object.keys(before).some((key) => key.startsWith('Source/UapkgShardRuntime/') && key.endsWith('.Build.cs')),
    );
    assert.match(await run(dir, ['remove', 'counter'], 1), /SHARD_INSTALL_FAILED/);
    assert.deepEqual(await files(dir), before, 'Rejected removal changed the project');
    await run(dir, ['install', '--frozen']);
    await run(dir, ['remove', 'counter']);
    assert.ok(!Object.keys(await files(dir)).some((key) => key.startsWith('Source/UapkgShardRuntime/')));
  }

  async function contention() {
    const dir = await project('contention', { tools: '1.0.0' });
    const now = Math.floor(Date.now() / 1000);
    // Keep the writer in the gap between clone and metadata publication.
    // An active writer must yield contention, a stopped one must expose a broken cache.
    for (const cache of caches) {
      await writeFile(join(cache, '.lock'), JSON.stringify({ pid: process.pid, startedAt: now, heartbeat: now }));
      await rename(join(cache, 'registry.json'), join(cache, 'pending'));
    }
    // Allow the full 60-second registry wait plus CLI startup and reporting.
    const pending = await run(dir, ['install', '--dry-run'], 1, 90_000);
    const { diagnostics }: { diagnostics: { code: string; data?: { ownerPid: number; timeoutMs: number } }[] } =
      JSON.parse(pending);
    const failure = diagnostics.find(({ code }) => code === 'LOCK_ACQUISITION_FAILED');
    assert.ok(failure?.data, pending);
    assert.equal(failure.data.ownerPid, process.pid);
    assert.equal(failure.data.timeoutMs, 60_000);
    for (const cache of caches) await unlink(join(cache, '.lock'));
    assert.match(await run(dir, ['install', '--dry-run'], 1), /CACHE_CORRUPT/);
    for (const cache of caches) await rename(join(cache, 'pending'), join(cache, 'registry.json'));
    await run(dir, ['install']);
  }

  await previews();
  await removal();
  await contention();
  process.stdout.write('Packaged CLI installation safety checks passed.\n');
}

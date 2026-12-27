import fs, { cp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { installedReceiptPath, projectTransactionsDirectory } from '@uapkg/common';
import { InstallPathSchema } from '@uapkg/common-schema';
import { gitSnapshotIntegrity, ManifestInstallWriter, recoverManifestTransactions } from '@uapkg/package-manifest';
import { LockfileSchema } from '@uapkg/package-manifest-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { InstallContext } from '../src/core/InstallContext.ts';
import { finishInstall, recoverInstallTransactions } from '../src/core/InstallTransaction.ts';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { changePluginTree, packageFiles } from '../src/core/ManagedPluginTree.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';
import { planGeneratedTree } from '../src/shards/GeneratedShardFiles.ts';
import { shardLocations } from '../src/shards/ShardLocation.ts';
import { publishShard, verifyShardOwnership } from '../src/shards/ShardStore.ts';
import { publishGeneratedTrees, recoverShardTransactions } from '../src/shards/ShardTransaction.ts';
import { syncShards } from '../src/shards/SyncShards.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const io = await load();
  return { ...io, rm: vi.fn(io.rm), cp: vi.fn(io.cp), rename: vi.fn(io.rename) };
});

let workspace: string, transactions: string;
beforeEach(async () => {
  workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'uapkg-install-tx-')));
  transactions = await projectTransactionsDirectory(workspace, true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

const lock = (version: string) =>
  JSON.stringify({
    lockfileVersion: 1,
    packages: { mesh: { version, registry: 'default', integrity: 'sha256:' + 'a'.repeat(64) } },
  });

it.each([false, true])(
  'retains the commit decision when manifest retirement fails (generated outputs %s)',
  async (generated) => {
    const file = join(workspace, 'uapkg.lock');
    const before = lock('1.0.0'),
      after = lock('2.0.0');
    await fs.writeFile(file, before);
    const tx = await InstallContext.create(workspace);
    const bindings = join(workspace, '.uapkg/state/shards');
    const plans = generated ? [await planGeneratedTree(bindings, { 'bindings.json': 'v2' })] : [];
    const rename = fs.rename;
    const deny = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (basename(String(from)).startsWith('manifest-') && String(to).endsWith('.finished'))
        throw Object.assign(Error('retirement denied'), { code: 'EACCES' });
      await rename(from, to);
    });
    const writer = new ManifestInstallWriter();
    await expect(
      tx.publish(() =>
        publishGeneratedTrees(workspace, plans, async (id) => {
          const result = await writer.write(
            workspace,
            [{ name: 'uapkg.lock', contents: after, expected: before }],
            id ?? tx.id,
          );
          if (!result.ok) throw Error(result.diagnostics.map((d) => d.message).join(' '));
        }),
      ),
    ).rejects.toThrow('retirement denied');
    deny.mockRestore();
    const marker = join(transactions, generated ? tx.id.replace('install-', 'shards-') : tx.id, 'committed');
    expect(await fs.readFile(marker, 'utf8')).toBe('');
    expect(await fs.readFile(file, 'utf8')).toBe(after);
    // Simulate the normal error path, which still attempts participant cleanup before the next invocation.
    if (generated) expect(await finishInstall(workspace, tx.directory, [])).toBe(true);
    else await expect(finishInstall(workspace, tx.directory, [])).rejects.toThrow('unfinished');
    expect(await fs.readFile(marker, 'utf8')).toBe('');
    await recoverManifestTransactions(workspace);
    await recoverInstallTransactions(workspace);
    await recoverShardTransactions(workspace);
    expect(await fs.readFile(file, 'utf8')).toBe(after);
    if (generated) expect(await fs.readFile(join(bindings, 'bindings.json'), 'utf8')).toBe('v2');
    expect(await fs.readdir(transactions)).toEqual([]);
  },
);

it('retains the installation journal until a blocked generated rollback succeeds', async () => {
  const bindings = join(workspace, '.uapkg/state/shards');
  const file = join(bindings, 'bindings.json');
  await publishGeneratedTrees(workspace, [await planGeneratedTree(bindings, { 'bindings.json': 'v1' })]);
  const original = await entryIdentity(bindings);
  const tx = await InstallContext.create(workspace);
  const plans = [await planGeneratedTree(bindings, { 'bindings.json': 'v2' })];
  await expect(
    tx.publish(() =>
      publishGeneratedTrees(workspace, plans, async () => {
        await fs.writeFile(file, 'developer edit');
        throw Error('commit failed');
      }),
    ),
  ).rejects.toThrow('bindings.json');
  await expect(finishInstall(workspace, tx.directory, [])).rejects.toThrow('bindings.json');
  await expect(recoverInstallTransactions(workspace)).rejects.toThrow('bindings.json');
  expect((await fs.readdir(transactions)).sort()).toEqual([tx.id, tx.id.replace('install-', 'shards-')]);
  expect(await fs.readFile(file, 'utf8')).toBe('developer edit');

  await fs.rename(file, join(workspace, 'saved.json'));
  await recoverInstallTransactions(workspace);
  expect(await entryIdentity(bindings)).toBe(original);
  expect(await fs.readFile(file, 'utf8')).toBe('v1');
  expect(await fs.readFile(join(workspace, 'saved.json'), 'utf8')).toBe('developer edit');
  expect(await fs.readdir(transactions)).toEqual([]);
});

async function emptyProject() {
  await fs.writeFile(
    join(workspace, 'uapkg.json'),
    JSON.stringify({ kind: 'project', name: 'game', version: '1.0.0' }),
  );
  const contents = JSON.stringify({ lockfileVersion: 1, packages: {} });
  await fs.writeFile(join(workspace, 'uapkg.lock'), contents);
  return contents;
}

it('allows sync after rollback when only retired journal cleanup is blocked', async () => {
  const expected = await emptyProject();
  const tx = await InstallContext.create(workspace);
  const remove = fs.rm;
  const denyCleanup: typeof fs.rm = async (path, options) => {
    if (String(path).endsWith('.finished')) throw Error('cleanup blocked');
    await remove(path, options);
  };
  const deny = vi.spyOn(fs, 'rm').mockImplementation(denyCleanup);
  const result = await new ManifestInstallWriter().writeCapture(
    workspace,
    [{ name: 'uapkg.lock', contents: 'provisional', expected }],
    async () => {
      throw Error('commit failed');
    },
    undefined,
    tx.id,
  );
  deny.mockRestore();
  expect(result.ok).toBe(false);
  await vi.mocked(rm).withImplementation(denyCleanup, async () => {
    expect(await finishInstall(workspace, tx.directory, [])).toBe(false);
  });
  expect((await fs.readdir(transactions)).sort()).toEqual([
    tx.id + '.finished',
    expect.stringMatching(/^manifest-.*\.finished$/),
  ]);
  expect(await fs.readFile(join(workspace, 'uapkg.lock'), 'utf8')).toBe(expected);
  expect(await syncShards(workspace)).toMatchObject({ shards: 0 });
  await recoverManifestTransactions(workspace);
  await recoverInstallTransactions(workspace);
  expect(await fs.readdir(transactions)).toEqual([]);
});

it('only resumes interrupted sync cleanup after the pending installation has recovered', async () => {
  await emptyProject();
  const views = join(workspace, '.uapkg/state/shard-index');
  const plans = [await planGeneratedTree(views, { 'index.json': 'synced' })];
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (String(to).endsWith('.finished')) throw Error('sync cleanup interrupted');
      await fs.rename(from, to);
    },
    async () => {
      await expect(publishGeneratedTrees(workspace, plans)).rejects.toThrow('sync cleanup interrupted');
    },
  );
  const tx = await InstallContext.create(workspace);
  const before = await packageFiles(workspace);
  await expect(syncShards(workspace)).rejects.toThrow('uapkg install');
  expect(await packageFiles(workspace)).toEqual(before);
  expect(await fs.readdir(tx.directory)).toEqual([]);
  await recoverInstallTransactions(workspace);
  expect(await fs.readdir(transactions)).toEqual([expect.stringMatching(/^shards-/)]);
  await syncShards(workspace);
  expect(await fs.readdir(transactions)).toEqual([]);
  expect(await fs.readFile(join(views, 'index.json'), 'utf8')).toBe('synced');
});

async function preparePlugin(tx: InstallContext, name: string) {
  const path = InstallPathSchema.parse('Plugins/uapkg/' + name);
  const target = join(workspace, path),
    source = tx.stage();
  const store = new VerifiedReleaseStore();
  const release = (version: string) =>
    store.release(
      workspace,
      name,
      Object.values(LockfileSchema.parse(JSON.parse(lock(version))).packages)[0]!,
      'b'.repeat(64),
      path,
    );
  for (const [dir, version] of [
    [target, '1.0.0'],
    [source, '2.0.0'],
  ] as const) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, name + '.uplugin'), JSON.stringify({ VersionName: version }));
    await fs.writeFile(join(dir, 'uapkg.json'), JSON.stringify({ kind: 'plugin', name, version }));
    await fs.writeFile(join(dir, 'only-' + version), version);
  }
  const original = await packageFiles(target);
  await store.record(workspace, release('1.0.0'), original);
  const receipt = installedReceiptPath(workspace, name);
  const previous = await fs.readFile(receipt);
  const identity = await entryIdentity(target);
  const next = release('2.0.0');
  tx.defer(name, async () => {
    await changePluginTree(target, original, source, (files) => store.record(workspace, next, files), undefined, {
      workspace,
      packageName: name,
    });
  });
  return { target, receipt, previous, identity, original };
}

it.each([false, true])(
  'rolls back two published plugins and preserves unrelated additions (receipt conflict %s)',
  async (conflict) => {
    const tx = await InstallContext.create(workspace);
    const first = await preparePlugin(tx, 'first'),
      second = await preparePlugin(tx, 'second');
    tx.defer('last', async () => {
      throw Error('late failure');
    });
    await expect(tx.activate()).rejects.toThrow('late failure');
    for (const plugin of [first, second]) {
      expect(await fs.readFile(join(plugin.target, 'only-2.0.0'), 'utf8')).toBe('2.0.0');
      await fs.writeFile(join(plugin.target, 'user.txt'), 'user addition');
    }
    const active = await fs.readFile(first.receipt);
    if (conflict) {
      await fs.writeFile(first.receipt, 'changed');
      await expect(recoverInstallTransactions(workspace)).rejects.toThrow('Installation state changed');
      expect(await fs.readFile(first.receipt, 'utf8')).toBe('changed');
      expect(await fs.readFile(second.receipt)).toEqual(second.previous);
      expect(await fs.readFile(join(second.target, 'only-1.0.0'), 'utf8')).toBe('1.0.0');
      await fs.writeFile(first.receipt, active);
    }
    await recoverInstallTransactions(workspace);
    await recoverInstallTransactions(workspace);
    for (const plugin of [first, second]) {
      expect(await fs.readFile(plugin.receipt)).toEqual(plugin.previous);
      expect(await entryIdentity(plugin.target)).toBe(plugin.identity);
      expect(await fs.readFile(join(plugin.target, 'user.txt'), 'utf8')).toBe('user addition');
      const files = await packageFiles(plugin.target);
      delete files['user.txt'];
      expect(files).toEqual(plugin.original);
    }
    expect(await fs.readdir(transactions)).toEqual([]);
  },
);

async function shard(key: string) {
  const id = key.repeat(64);
  const entry = {
    name: 'counter',
    version: '1.0.0',
    registry: 'default',
    integrity: 'sha256:' + id,
    path: 'Modules/Counter',
  };
  const lock = LockfileSchema.parse({
    lockfileVersion: 4,
    packages: {},
    rootShards: { counter: id },
    shards: { [id]: entry },
  });
  const location = shardLocations(lock.shards).get(id)!;
  const directory = join(workspace, 'source-' + key);
  await fs.mkdir(join(directory, 'include'), { recursive: true });
  await fs.writeFile(
    join(directory, 'uapkg.json'),
    JSON.stringify({ name: entry.name, version: entry.version, kind: 'shard', shardType: 'embedded' }),
  );
  await fs.writeFile(
    join(directory, 'include/shard.h'),
    '#pragma once\nnamespace UAPKG_EMBEDDED { /* ' + key + ' */ }\n',
  );
  return { location, desired: { directory, trackedDigest: await gitSnapshotIntegrity(directory) } };
}

it.each([false, true])('resumes partial deletion of a retired shard tree (committed %s)', async (committed) => {
  const before = await shard('a'),
    after = await shard('b');
  await publishShard(workspace, before.location, undefined, before.desired);
  const tx = await InstallContext.create(workspace);
  await tx.publish(() => publishShard(workspace, after.location, before.desired.trackedDigest, after.desired));
  if (committed) await tx.commit();
  await vi.mocked(rm).withImplementation(
    async (path, options) => {
      if (String(path).endsWith('.retired')) {
        await fs.unlink(join(String(path), 'uapkg.json'));
        throw Error('interrupted cleanup');
      }
      await fs.rm(path, options);
    },
    async () => {
      await expect(recoverInstallTransactions(workspace)).rejects.toThrow('interrupted cleanup');
    },
  );
  const expected = committed ? after : before;
  await recoverInstallTransactions(workspace);
  await recoverInstallTransactions(workspace);
  const target = join(workspace, expected.location.path);
  expect(await verifyShardOwnership(workspace, expected.location)).toBe(expected.desired.trackedDigest);
  expect(await gitSnapshotIntegrity(target)).toBe(expected.desired.trackedDigest);
  expect(await fs.readdir(dirname(target))).toEqual(['Counter']);
  expect(await fs.readdir(transactions)).toEqual([]);
});

it('recovers a partial shard copy without removing the live version', async () => {
  const before = await shard('a'),
    after = await shard('b');
  await publishShard(workspace, before.location, undefined, before.desired);
  const tx = await InstallContext.create(workspace);
  await vi.mocked(cp).withImplementation(
    async (_, dest) => {
      await fs.mkdir(dest);
      await fs.writeFile(join(String(dest), 'partial'), 'incomplete');
      throw Error('copy interrupted');
    },
    async () => {
      await expect(
        tx.publish(() => publishShard(workspace, after.location, before.desired.trackedDigest, after.desired)),
      ).rejects.toThrow('copy interrupted');
    },
  );
  await recoverInstallTransactions(workspace);
  expect(await verifyShardOwnership(workspace, before.location)).toBe(before.desired.trackedDigest);
  expect(await fs.readdir(join(workspace, 'Modules'))).toEqual(['Counter']);
  expect(await fs.readdir(transactions)).toEqual([]);
});

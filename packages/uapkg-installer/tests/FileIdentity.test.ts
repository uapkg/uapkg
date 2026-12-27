import type { PathLike, RmOptions, StatOptions } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { entryIdentityOf, fileIdentityOf, isEntryIdentity, isFileIdentity } from '../src/core/FileIdentity.ts';
import { isolatedMarker, readIsolated, stageIsolated, verifyIsolated } from '../src/core/IsolatedPlugin.ts';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { updatePluginFiles } from '../src/core/PluginTransaction.ts';
import { planGeneratedTree } from '../src/shards/GeneratedShardFiles.ts';
import { reconcileShardIndex } from '../src/shards/ShardIndexStore.ts';
import { publishGeneratedTrees, recoverShardTransactions } from '../src/shards/ShardTransaction.ts';

const ids = [-8350236659098286953n, -(1n << 63n), -1n, 0n, 1n, (1n << 63n) - 1n, 10096507414611264663n];
it.each(ids)('preserves the exact inode %s in both formats', (ino) => {
  const stat = { dev: 3936316450n, ino, birthtimeNs: -9007199254740993n };
  expect(fileIdentityOf(stat)).toBe(`3936316450:${ino}`);
  expect(entryIdentityOf(stat)).toBe(`3936316450:${ino}:-9007199254740993`);
  expect(isFileIdentity(fileIdentityOf(stat))).toBe(true);
  expect(isEntryIdentity(entryIdentityOf(stat))).toBe(true);
  expect(isFileIdentity(entryIdentityOf(stat))).toBe(false);
  expect(isEntryIdentity(fileIdentityOf(stat))).toBe(false);
});

it('rejects malformed fields without coercing them', () => {
  for (const pair of ['1:-', '1:--1', '1:+1', '-1:4', '1:1.0', '1:1e2', '1: 4', '1:2:', ':4', '1:', '1::3', '1:1\n']) {
    expect(isFileIdentity(pair)).toBe(false);
    expect(isEntryIdentity(pair + ':0')).toBe(false);
  }
  for (const value of [null, undefined, 0, {}, ['1:2'], ['1:2:3']]) {
    expect(isEntryIdentity(value)).toBe(false);
    expect(isFileIdentity(value)).toBe(false);
  }
  for (const value of ['1:2:-', '1:2:+3', '1:2:3:4', '1:2:', '1:2:--3']) expect(isEntryIdentity(value)).toBe(false);
});

// Keep real directory entries and renames. Only the bigint representation of
// inode numbers is changed, deterministically, even on a positive-only volume.
let malformed: string | undefined;
let denyCleanup = false;
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(path: PathLike, options?: StatOptions) {
      const info = await fs.lstat(path, options);
      if (typeof info.ino === 'bigint') {
        info.ino = BigInt.asIntN(64, info.ino | (1n << 63n));
        if (path === malformed) Object.assign(info, { ino: '--1' });
      }
      return info;
    },
    async rm(path: PathLike, options?: RmOptions) {
      if (denyCleanup && typeof path === 'string' && path.endsWith('.preparing'))
        throw Object.assign(new Error('staging directory busy'), { code: 'EBUSY' });
      await fs.rm(path, options);
    },
  };
});

describe('signed filesystem ownership', () => {
  let workspace: string, transactions: string, rules: string, descriptor: string;
  beforeEach(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), 'ua-ids-')));
    transactions = await projectTransactionsDirectory(workspace, true);
    rules = join(workspace, 'Plugins/uapkg/UapkgShardRules');
    descriptor = join(rules, 'UapkgShardRules.uplugin');
  });
  afterEach(async () => {
    malformed = undefined;
    denyCleanup = false;
    await rm(workspace, { recursive: true, force: true });
  });

  async function plan(version: string) {
    const bindings = join(workspace, '.uapkg/state/shards');
    const runtime = join(workspace, 'Source/UapkgShardRuntime');
    return Promise.all([
      planGeneratedTree(bindings, version ? { 'bindings.json': version } : {}),
      planGeneratedTree(runtime, version ? { 'Module/file.cpp': version } : {}),
      planGeneratedTree(
        rules,
        version ? { 'UapkgShardRules.uplugin': version, 'Source/Rules.Build.cs': version } : {},
        true,
      ),
    ]);
  }

  async function built() {
    await publishGeneratedTrees(workspace, await plan('v1'));
    await mkdir(join(rules, 'Intermediate'));
    expect(await entryIdentity(descriptor)).toMatch(/^\d+:-\d+:/);
  }

  it('recovers an interrupted update of built rules, runtime and bindings before sync and removal', async () => {
    await built();
    const original = await entryIdentity(descriptor);
    const unit = join(workspace, 'Source/UapkgShardRuntime/Module/file.cpp');
    await expect(
      publishGeneratedTrees(workspace, await plan('v2'), async () => {
        await writeFile(unit, 'manual edit');
        throw new Error('abort');
      }),
    ).rejects.toThrow('file.cpp');
    const [pending] = await readdir(transactions);
    const journal = join(transactions, pending!, 'journal.json');
    expect(await readFile(journal, 'utf8')).toMatch(/"builtRoot":"\d+:-\d+:/);
    await expect(recoverShardTransactions(workspace, 'sync')).rejects.toThrow('install');
    await expect(recoverShardTransactions(workspace)).rejects.toThrow('file.cpp');
    await rename(unit, join(workspace, 'saved'));
    await recoverShardTransactions(workspace);
    expect(await entryIdentity(descriptor)).toBe(original);
    expect(await readFile(unit, 'utf8')).toBe('v1');
    await publishGeneratedTrees(workspace, await plan('v2'));
    expect(await readFile(descriptor, 'utf8')).toBe('v2');
    await publishGeneratedTrees(workspace, await plan(''));
    expect(await entryIdentity(descriptor)).toBeUndefined();
    expect(await readdir(transactions)).toEqual([]);
  });

  it('preserves a replacement with identical bytes but a different signed file ID during rollback', async () => {
    await built();
    const held = join(workspace, 'saved.uplugin');
    await expect(
      publishGeneratedTrees(workspace, await plan('v2'), async () => {
        await rename(descriptor, held);
        await writeFile(descriptor, await readFile(held));
        throw new Error('abort');
      }),
    ).rejects.toThrow('UapkgShardRules.uplugin');
    const replacement = await entryIdentity(descriptor);
    expect(replacement).not.toBe(await entryIdentity(held));
    await expect(recoverShardTransactions(workspace)).rejects.toThrow('UapkgShardRules.uplugin');
    expect(await entryIdentity(descriptor)).toBe(replacement);
    await rename(descriptor, join(workspace, 'replacement'));
    await rename(held, descriptor);
    await recoverShardTransactions(workspace);
    expect(await readFile(descriptor, 'utf8')).toBe('v1');
    expect(await readdir(transactions)).toEqual([]);
  });

  it.each([false, true])(
    'reports the invalid generated identity and independent cleanup failure (%s)',
    async (busy) => {
      await built();
      malformed = descriptor;
      denyCleanup = busy;
      const changes = await plan('v2');
      const errors = [
        {
          code: 'SHARD_INSTALL_FAILED',
          data: {
            phase: 'publish',
            filePath: descriptor,
            reason: expect.stringContaining('rules.before.identities[UapkgShardRules.uplugin]'),
          },
        },
        ...(busy
          ? [
              {
                code: 'INSTALL_CLEANUP_FAILED',
                data: { phase: 'cleanup', fsCode: 'EBUSY', filePath: expect.stringMatching(/\.preparing$/) },
              },
            ]
          : []),
      ];
      const result = publishGeneratedTrees(workspace, changes);
      await expect(result).rejects.toMatchObject({ diagnostics: errors });
      await expect(result).rejects.not.toThrow('Preserve the transaction directory');
      expect(await readFile(descriptor, 'utf8')).toBe('v1');
      expect(await readdir(transactions)).toHaveLength(busy ? 1 : 0);
      denyCleanup = false;
      await recoverShardTransactions(workspace);
      expect(await readdir(transactions)).toEqual([]);
    },
  );

  it('keeps the previous plugin when a commit fails and supports update and removal', async () => {
    const target = join(workspace, 'Plugins/uapkg/mesh');
    const source = join(workspace, 'upstream');
    await mkdir(target, { recursive: true });
    await mkdir(source);
    const file = join(target, 'payload.txt');
    await writeFile(file, 'v1');
    await writeFile(join(source, 'payload.txt'), 'v2');
    const original = { 'payload.txt': sha256('v1') },
      incoming = { 'payload.txt': sha256('v2') };
    const base = { workspace, target, createdDirectories: [], removedDirectories: [], pruneDirectories: [] };
    const update = { ...base, original, incoming, after: incoming, source };
    expect(await entryIdentity(target)).toMatch(/^\d+:-\d+:/);
    await expect(
      updatePluginFiles({
        ...update,
        commit: async () => {
          throw new Error('abort');
        },
      }),
    ).rejects.toThrow('abort');
    expect(await readFile(file, 'utf8')).toBe('v1');
    await updatePluginFiles(update);
    expect(await readFile(file, 'utf8')).toBe('v2');
    await updatePluginFiles({ ...base, original: incoming, incoming: {}, after: {} });
    expect(await entryIdentity(file)).toBeUndefined();
    expect(await readdir(transactions)).toEqual([]);
  });

  it('round trips mount and link ownership and rejects an opposite-sign link', async () => {
    const source = join(workspace, 'checkout');
    const mount = join(workspace, 'mount');
    await mkdir(join(source, 'Source'), { recursive: true });
    await writeFile(join(source, 'Mesh.uplugin'), '{}');
    const meta = await stageIsolated(mount, mount, source, 'mesh', 'local');
    expect(meta.identity).toMatch(/^\d+:-\d+:/);
    expect(meta.links.Source!.identity).toMatch(/^\d+:-\d+:/);
    expect(await readIsolated(mount)).toEqual(meta);
    await verifyIsolated(mount, meta);
    meta.links.Source!.identity = meta.links.Source!.identity.replace(':-', ':');
    await writeFile(join(mount, isolatedMarker), JSON.stringify(meta));
    await expect(verifyIsolated(mount, meta)).rejects.toThrow('Source');
    expect(await entryIdentity(join(mount, 'Source'))).not.toBe(meta.links.Source!.identity);
  });

  it('creates, refreshes and detaches a signed shard index link and preserves replacements', async () => {
    const index = join(workspace, 'Source/UapkgIndex');
    const plan = { modules: { UapkgIndex_a: { 'Index.Build.cs': 'module' } }, aliases: {}, views: new Map() };
    await reconcileShardIndex(workspace, plan);
    const original = await entryIdentity(index);
    expect(original).toMatch(/^\d+:-\d+:/);
    await reconcileShardIndex(workspace, plan);
    expect(await entryIdentity(index)).toBe(original);
    const saved = join(workspace, 'Source/retained');
    await rename(index, saved);
    await mkdir(index);
    const replacement = await entryIdentity(index);
    await expect(reconcileShardIndex(workspace)).rejects.toThrow('Preserved');
    expect(await entryIdentity(index)).toBe(replacement);
    await rename(index, join(workspace, 'replacement'));
    await rename(saved, index);
    await reconcileShardIndex(workspace);
    expect(await entryIdentity(index)).toBeUndefined();
  });
});

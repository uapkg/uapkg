import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { ManifestInstallWriter, recoverManifestTransactions } from '@uapkg/package-manifest';
import { assertInstallationSettled } from '../src/core/InstallTransaction.ts';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { packageFiles } from '../src/core/ManagedPluginTree.ts';
import { generatedTreeFiles, planGeneratedTree } from '../src/shards/GeneratedShardFiles.ts';
import { publishGeneratedTrees, recoverShardTransactions } from '../src/shards/ShardTransaction.ts';
import { syncShards } from '../src/shards/SyncShards.ts';

let workspace: string, bindings: string, runtime: string, rules: string, transactions: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'uapkg-generation-'));
  transactions = await projectTransactionsDirectory(workspace, true);
  bindings = join(workspace, '.uapkg/state/shards');
  runtime = join(workspace, 'Source/UapkgShardRuntime');
  rules = join(workspace, 'Plugins/uapkg/UapkgShardRules');
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function plan(version: string) {
  return Promise.all([
    planGeneratedTree(bindings, { 'bindings.json': version }),
    planGeneratedTree(runtime, { 'Module/module.cpp': version }),
    planGeneratedTree(rules, { 'UapkgShardRules.uplugin': version, 'Source/UapkgShardRules.Build.cs': version }, true),
  ]);
}

it('stages all destinations before switching the first, including late staging failures', async () => {
  await publishGeneratedTrees(workspace, await plan('v1'));
  const previous = await entryIdentity(bindings);
  const updates = await plan('v2');
  await rename(rules, join(workspace, 'saved'));
  await mkdir(rules);
  await expect(publishGeneratedTrees(workspace, updates)).rejects.toThrow(/changed/);
  expect(await entryIdentity(bindings)).toBe(previous);
  expect(await readFile(join(runtime, 'Module/module.cpp'), 'utf8')).toBe('v1');
  expect(await readdir(transactions)).toEqual([]);
});

it('rolls back removals and built rules together when the lock cannot commit', async () => {
  await publishGeneratedTrees(workspace, await plan('v1'));
  const product = join(rules, 'Intermediate');
  await mkdir(product);
  await writeFile(join(product, 'Header.generated.h'), 'unreal');
  const ids = () => Promise.all([bindings, runtime, rules, product, join(rules, 'Source')].map(entryIdentity));
  const before = await ids();
  const lock = join(workspace, 'uapkg.lock');
  await writeFile(lock, 'edited');
  const remove = await Promise.all(
    [bindings, runtime, rules].map((path) => planGeneratedTree(path, {}, path === rules)),
  );
  await expect(
    publishGeneratedTrees(workspace, remove, async (id) => {
      expect(await entryIdentity(runtime)).toBeUndefined();
      expect(await entryIdentity(join(rules, 'Source'))).toBeUndefined();
      const saved = await new ManifestInstallWriter().write(
        workspace,
        [{ name: 'uapkg.lock', contents: 'new', expected: 'old' }],
        id,
      );
      if (!saved.ok) throw new Error('lock conflict');
    }),
  ).rejects.toThrow('lock conflict');
  expect(await ids()).toEqual(before);
  expect(await readFile(join(product, 'Header.generated.h'), 'utf8')).toBe('unreal');
  expect(await readFile(lock, 'utf8')).toBe('edited');
  expect(await readdir(transactions)).toEqual([]);
});

it('keeps conflicting edits, refuses previews and sync, and resumes rollback after the edit is moved aside', async () => {
  await publishGeneratedTrees(workspace, await plan('v1'));
  const unit = join(runtime, 'Module/module.cpp');
  await expect(
    publishGeneratedTrees(workspace, await plan('v2'), async () => {
      await writeFile(unit, 'developer');
      throw new Error('abort');
    }),
  ).rejects.toThrow(/module.cpp/);
  // This generated install has no parent installation journal. Both preflight and sync must still refuse it.
  const pending = await packageFiles(workspace);
  await expect(assertInstallationSettled(workspace)).rejects.toThrow('uapkg install');
  await expect(syncShards(workspace)).rejects.toThrow('uapkg install');
  expect(await packageFiles(workspace)).toEqual(pending);
  await expect(recoverShardTransactions(workspace, 'preview')).rejects.toThrow(/preview/);
  await expect(recoverShardTransactions(workspace, 'sync')).rejects.toThrow(/install/);
  await expect(recoverShardTransactions(workspace)).rejects.toThrow(/module.cpp/);
  expect(await readFile(unit, 'utf8')).toBe('developer');
  await rename(unit, join(workspace, 'saved.cpp'));
  await recoverShardTransactions(workspace);
  await recoverShardTransactions(workspace);
  expect(await readFile(unit, 'utf8')).toBe('v1');
  expect(await readFile(join(bindings, 'bindings.json'), 'utf8')).toBe('v1');
  expect(await readFile(join(workspace, 'saved.cpp'), 'utf8')).toBe('developer');
  expect(await readdir(transactions)).toEqual([]);
});

it('retains both committed generations if interrupted between the decision and cleanup', async () => {
  await publishGeneratedTrees(workspace, await plan('v1'));
  await expect(
    publishGeneratedTrees(workspace, await plan('v2'), async (id) => {
      const saved = await new ManifestInstallWriter().write(workspace, [{ name: 'uapkg.lock', contents: 'v2' }], id);
      expect(saved.ok).toBe(true);
      throw new Error('interrupted after commit');
    }),
  ).rejects.toThrow('interrupted after commit');
  expect(await readdir(transactions)).toHaveLength(1);
  await recoverManifestTransactions(workspace);
  await recoverShardTransactions(workspace);
  expect(await readFile(join(workspace, 'uapkg.lock'), 'utf8')).toBe('v2');
  expect(await readFile(join(bindings, 'bindings.json'), 'utf8')).toBe('v2');
  expect(await readdir(transactions)).toEqual([]);
});

it('rejects an unknown recovery destination before moving anything', async () => {
  const dir = join(transactions, 'shards-' + randomUUID());
  await mkdir(dir);
  await writeFile(
    join(dir, 'journal.json'),
    JSON.stringify({ version: 1, kind: 'sync', trees: [{ slot: '../Source', after: {} }] }),
  );
  const failure = recoverShardTransactions(workspace);
  await expect(failure).rejects.toThrow(/Invalid generated shard transaction.*tree at index 0.*Preserve/);
  await expect(failure).rejects.toMatchObject({
    diagnostics: [{ code: 'SHARD_RECOVERY_FAILED', data: { filePath: join(dir, 'journal.json'), journalPath: dir } }],
  });
  expect(await readdir(dir)).toEqual(['journal.json']);
});

const inventory = Object.fromEntries(
  Object.entries(generatedTreeFiles({ 'bindings.json': 'v1' })).map(([key, value]) => [key, sha256(value)]),
);
it.each([
  ['malformed JSON', '{', 'Invalid JSON'],
  [
    'malformed ID',
    JSON.stringify({
      version: 1,
      kind: 'sync',
      trees: [{ slot: 'bindings', after: { files: inventory, identities: { '': '1:--17:3' } } }],
    }),
    'bindings.after.identities',
  ],
])('identifies and preserves a saved journal with %s', async (_label, contents, reason) => {
  const dir = join(transactions, 'shards-' + randomUUID());
  await mkdir(dir);
  const path = join(dir, 'journal.json');
  await writeFile(path, contents);
  const failure = recoverShardTransactions(workspace);
  await expect(failure).rejects.toMatchObject({
    diagnostics: [{ code: 'SHARD_RECOVERY_FAILED', data: { filePath: path, journalPath: dir, phase: 'rollback' } }],
  });
  await expect(failure).rejects.toThrow(path);
  await expect(failure).rejects.toThrow(reason);
  await expect(failure).rejects.toThrow('Preserve the transaction directory for recovery');
  expect(await readFile(path, 'utf8')).toBe(contents);
});

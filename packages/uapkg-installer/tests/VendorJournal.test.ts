import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { ManifestInstallWriter } from '@uapkg/package-manifest';
import { LockfileSchema, ProjectManifestSchema } from '@uapkg/package-manifest-schema';
import { entryIdentity } from '../src/core/LocalPluginCheckout.ts';
import { projectDigest } from '../src/shards/ShardInputs.ts';
import {
  assertVendorComplete,
  digest,
  finalizeInventory,
  pendingVendor,
  planVendor,
  previousInventory,
  releaseUnchangedInstall,
} from '../src/vendor/VendorJournal.ts';
import { recoverVendor, vendorRuntimePin, vendorSnapshot } from '../src/vendor/VendorSnapshot.ts';

const manifest = ProjectManifestSchema.parse({ kind: 'project', name: 'play', version: '1.0.0', vendor: true });
const lock = LockfileSchema.parse({ lockfileVersion: 1, packages: {} });
const project = projectDigest(manifest);
const writer = new ManifestInstallWriter();
let root: string, inventory: string, base: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ua-inventory-'));
  base = await projectTransactionsDirectory(root, true);
  inventory = join(root, '.uapkg/vendor.json');
  await writeFile(join(root, 'uapkg.json'), JSON.stringify(manifest));
  await writeFile(join(root, 'uapkg.lock'), JSON.stringify(lock));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function arm() {
  const plan = await planVendor(root, true, project);
  const change = plan!(lock);
  const result = await writer.write(root, [change]);
  expect(result.ok).toBe(true);
  return join(root, change.name);
}

it('does not leave an inventory obligation when the lock transaction fails', async () => {
  const plan = await planVendor(root, true, project);
  const result = await writer.write(root, [plan!(lock), { name: 'uapkg.lock', contents: 'different', expected: null }]);
  expect(result.ok).toBe(false);
  expect(await readdir(base)).toEqual([]);
  expect(await readFile(join(root, 'uapkg.lock'), 'utf8')).toBe(JSON.stringify(lock));
});

it('guards unfinished lifecycle work and never grants it to an offline command', async () => {
  const journal = await arm();
  const before = await readFile(journal, 'utf8');
  await expect(assertVendorComplete(root)).rejects.toThrow('uapkg install');
  await expect(recoverVendor(root)).rejects.toThrow('uapkg install');
  for (const mode of ['verify', 'sync'] as const)
    await expect(vendorSnapshot(root, { mode, index: true })).rejects.toThrow('pending');
  await recoverVendor(root, true);
  expect(await readFile(journal, 'utf8')).toBe(before);
  expect(await entryIdentity(inventory)).toBeUndefined();
  await vendorSnapshot(root, { mode: 'publish' });
  const id = await entryIdentity(inventory);
  expect(id).toBeDefined();
  await arm();
  await vendorSnapshot(root, { mode: 'publish' });
  expect(await entryIdentity(inventory)).toBe(id);
  expect(await readdir(base)).toEqual([]);
});

it('refuses direct vendor sync and indexing during a manifest publication claim', async () => {
  await vendorSnapshot(root, { mode: 'publish' });
  const before = await entryIdentity(inventory);
  const claim = join(base, 'manifest-claim-' + process.pid + '-' + randomUUID());
  await writeFile(claim, '');
  await expect(vendorSnapshot(root, { mode: 'sync', indexing: true })).rejects.toThrow('uapkg install');
  await expect(vendorSnapshot(root, { mode: 'verify', index: true })).rejects.toThrow('uapkg install');
  expect(await readFile(claim, 'utf8')).toBe('');
  expect(await entryIdentity(inventory)).toBe(before);
  await rm(claim);
  expect(await vendorSnapshot(root, { mode: 'sync', indexing: true })).toMatchObject({ synced: { shards: 0 } });
});

it('verifies replacement identity as well as bytes and can resume when an edit is moved aside', async () => {
  await vendorSnapshot(root, { mode: 'publish' });
  const bytes = await readFile(inventory, 'utf8');
  await arm();
  await rename(inventory, join(root, 'original'));
  await writeFile(inventory, bytes);
  await expect(recoverVendor(root, true)).rejects.toThrow('changed');
  await expect(vendorSnapshot(root, { mode: 'publish' })).rejects.toThrow('changed');
  expect(await readFile(inventory, 'utf8')).toBe(bytes);
  await rename(inventory, join(root, 'saved'));
  await vendorSnapshot(root, { mode: 'publish' });
  expect(await readFile(inventory, 'utf8')).toBe(bytes);
  expect(await readdir(base)).toEqual([]);
});

it('only resumes a prepared inventory for its recorded graph and lock', async () => {
  const file = await arm();
  const { id, data } = (await pendingVendor(root))!;
  const next = 'expected inventory';
  await writeFile(file, JSON.stringify({ ...data, phase: 'ready', next: sha256(next) }));
  await expect(finalizeInventory(root, project, digest(lock), next + 'modified')).rejects.toThrow('project or lock');
  await expect(finalizeInventory(root, project, sha256('another lock'), next)).rejects.toThrow('project or lock');
  await expect(finalizeInventory(root, project, digest(lock), null)).rejects.toThrow('project or lock');
  expect(await entryIdentity(inventory + '.' + id)).toBeUndefined();
  expect(await entryIdentity(inventory)).toBeUndefined();
});

it('protects redirected inventories and a malformed journal without traversing either', async () => {
  const other = join(root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'source'), 'developer');
  await symlink(other, inventory, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(previousInventory(root)).rejects.toThrow('regular file');
  await writeFile(
    join(base, 'vendor-31374fe3-e670-40de-bdf1-37ab61d0df89.json'),
    '{"version":1,"operation":"remove","path":"other"}',
  );
  await expect(recoverVendor(root, true)).rejects.toThrow('Invalid vendor transaction');
  expect(await readFile(join(other, 'source'), 'utf8')).toBe('developer');
});

it('updates a lifecycle pin under the existing install decision and preserves it through publication', async () => {
  await arm();
  const next = LockfileSchema.parse({ ...lock, lifecycleRuntimes: { node: { '22': '22.14.0' } } });
  const pin = await vendorRuntimePin(root, lock, next);
  expect(pin?.standalone).toBe(false);
  const result = await writer.write(root, [{ name: 'uapkg.lock', contents: JSON.stringify(next) }, pin!.edit]);
  expect(result.ok).toBe(true);
  expect((await pendingVendor(root))?.data.lock).toBe(digest(next));
  await vendorSnapshot(root, { mode: 'publish' });
  expect((await previousInventory(root))?.lock).toBe(digest(next));
  await vendorSnapshot(root, { mode: 'verify' });
  expect(await readdir(base)).toEqual([]);
});

it('recovers a committed runtime-only change and rejects unrelated lock edits', async () => {
  await vendorSnapshot(root, { mode: 'publish' });
  const next = LockfileSchema.parse({ ...lock, lifecycleRuntimes: { node: { '22': '22.14.0' } } });
  const pin = await vendorRuntimePin(root, lock, next);
  expect(pin?.standalone).toBe(true);
  expect((await writer.write(root, [{ name: 'uapkg.lock', contents: JSON.stringify(next) }, pin!.edit])).ok).toBe(true);
  const before = await readFile(inventory, 'utf8');
  await writeFile(join(root, 'uapkg.lock'), JSON.stringify(lock));
  await expect(recoverVendor(root)).rejects.toThrow('project or lock');
  expect(await readFile(inventory, 'utf8')).toBe(before);
  await writeFile(join(root, 'uapkg.lock'), JSON.stringify(next));
  await rename(inventory, join(root, 'saved-inventory'));
  await recoverVendor(root);
  expect((await previousInventory(root))?.lock).toBe(digest(next));
  await vendorSnapshot(root, { mode: 'verify' });
  expect(await readdir(base)).toEqual([]);
});

it('retains an obligation for a changed lock but lets a rejected no-op install be patched', async () => {
  await vendorSnapshot(root, { mode: 'publish' });
  await arm();
  expect(await releaseUnchangedInstall(root, (await pendingVendor(root))!)).toBe(true);
  expect(await pendingVendor(root)).toBeUndefined();
  const next = LockfileSchema.parse({ ...lock, lifecycleRuntimes: { node: { '22': '22.14.0' } } });
  const plan = await planVendor(root, true, project);
  expect((await writer.write(root, [plan!(next)])).ok).toBe(true);
  expect(await releaseUnchangedInstall(root, (await pendingVendor(root))!)).toBe(false);
  await expect(assertVendorComplete(root)).rejects.toThrow('pending');
});

it.each([false, true])('recovers a removal with the inventory already deleted = %s', async (deleted) => {
  await vendorSnapshot(root, { mode: 'publish' });
  const disabled = { ...manifest, vendor: false };
  const plan = await planVendor(root, false, projectDigest(disabled));
  const update = plan!(lock);
  const ready = { ...JSON.parse(update.contents), phase: 'ready', next: null };
  const result = await writer.write(root, [
    { ...update, contents: JSON.stringify(ready) },
    { name: 'uapkg.json', contents: JSON.stringify(disabled) },
  ]);
  expect(result.ok).toBe(true);
  if (deleted) await rm(inventory);
  await recoverVendor(root);
  await recoverVendor(root);
  expect(await readdir(base)).toEqual([]);
  expect(await entryIdentity(inventory)).toBeUndefined();
});

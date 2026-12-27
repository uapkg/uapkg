import type { PathLike, StatOptions } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { projectTransactionsDirectory, sha256 } from '@uapkg/common';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import {
  digest,
  finalizeInventory,
  pendingVendor,
  previousInventory,
  snapshotPath,
} from '../src/vendor/VendorJournal.ts';

let root: string, inventory: string, transactions: string;
let interrupt: boolean;

vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(path: PathLike, options?: StatOptions) {
      const info = await fs.lstat(path, options);
      // Model a Windows file ID with its high bit set. Keep the same ID across the real rename.
      if (typeof info.ino === 'bigint' && typeof path === 'string' && /^vendor\.json(?:\.|$)/.test(basename(path)))
        info.ino = BigInt.asIntN(64, info.ino | (1n << 63n));
      return info;
    },
    async rename(from: PathLike, to: PathLike) {
      if (interrupt && to === inventory) throw new Error('Interrupted inventory rename');
      await fs.rename(from, to);
    },
  };
});

const project = sha256('project');
const lock = sha256('lock');
function contents(version: string) {
  const data = { format: 1, project, lock, files: { 'payload.txt': sha256(version) } };
  return JSON.stringify({ ...data, checksum: digest(data) });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ua-vendor-id-'));
  transactions = await projectTransactionsDirectory(root, true);
  inventory = join(root, snapshotPath);
  await writeFile(inventory, contents('original'));
  interrupt = true;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it.each(['previous', 'staged'])('preserves the signed %s file ID across interrupted publication', async (slot) => {
  const publish = () => finalizeInventory(root, project, lock, contents('updated'));
  await expect(publish()).rejects.toThrow('Interrupted inventory rename');
  interrupt = false;
  const { id, data, text } = (await pendingVendor(root))!;
  const journal = join(transactions, 'vendor-' + id + '.json');
  const staged = inventory + '.' + id;
  expect(data.phase).toBe('ready');
  expect(data.previous!.id).toMatch(/^\d+:-\d+$/);
  expect(data.staged).toMatch(/^\d+:-\d+$/);
  const recorded = slot === 'previous' ? data.previous!.id : data.staged!;
  const replace = async (value: string) => {
    const edit = slot === 'previous' ? { previous: { ...data.previous, id: value } } : { staged: value };
    await writeFile(journal, JSON.stringify({ ...data, ...edit }));
  };
  for (const malformed of ['1:-', '1:--42', '1:-42:7']) {
    await replace(malformed);
    await expect(publish()).rejects.toThrow('Invalid vendor transaction');
  }
  await replace(recorded.replace(':-', ':'));
  await expect(publish()).rejects.toThrow('Vendor file changed');
  expect(await readFile(inventory, 'utf8')).toBe(contents('original'));
  expect(await readFile(staged, 'utf8')).toBe(contents('updated'));

  await writeFile(journal, text);
  await publish();
  expect((await previousInventory(root))?.stamp.id).toBe(data.staged);
  expect(await readFile(inventory, 'utf8')).toBe(contents('updated'));
  expect(await pendingVendor(root)).toBeUndefined();
});

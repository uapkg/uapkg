import { mkdtemp, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { RegistryLock } from '../src/index.ts';

let directory: string;
let file: string;
let lock: RegistryLock;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'uapkg-registry-lock-'));
  file = join(directory, '.lock');
  lock = new RegistryLock(file);
});

afterEach(async () => {
  await lock.release();
  await rm(directory, { recursive: true, force: true });
});

it('waits for a writer even when its newly created lock is still empty', async () => {
  await writeFile(file, '');
  expect(await lock.acquire()).toMatchObject({ ok: false, diagnostics: [{ code: 'LOCK_ACQUISITION_FAILED' }] });
  expect(await readFile(file, 'utf8')).toBe('');
  const pending = lock.acquire(2000);
  await unlink(file);
  expect(await pending).toEqual({ ok: true, value: true, diagnostics: [] });
  expect(JSON.parse(await readFile(file, 'utf8')).pid).toBe(process.pid);
});

it('allows only one contender to acquire an empty cache', async () => {
  const other = new RegistryLock(file);
  try {
    const results = await Promise.all([lock.acquire(), other.acquire()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.diagnostics[0]?.code).toBe('LOCK_ACQUISITION_FAILED');
  } finally {
    await other.release();
  }
});

it('reclaims an abandoned incomplete lock and releases only its own file', async () => {
  await writeFile(file, '');
  await utimes(file, 1, 1);
  expect((await lock.acquire()).ok).toBe(true);
  await rename(file, join(directory, 'previous'));
  await writeFile(file, 'replacement');
  expect((await lock.release()).ok).toBe(true);
  expect(await readFile(file, 'utf8')).toBe('replacement');
});

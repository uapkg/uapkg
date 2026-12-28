import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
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
  vi.restoreAllMocks();
  await lock.release();
  await rm(directory, { recursive: true, force: true });
});

it('does not reclaim a live process with an expired heartbeat', async () => {
  const raw = JSON.stringify({ pid: process.pid, heartbeat: 1 });
  await writeFile(file, raw);
  expect(await lock.acquire(50)).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'LOCK_ACQUISITION_FAILED', data: { ownerPid: process.pid } }],
  });
  expect(await readFile(file, 'utf8')).toBe(raw);
});

it.each(['EPERM', 'EACCES', 'EINVAL'])('preserves stale owners when liveness is uncertain (%s)', async (code) => {
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error(code), { code });
  });
  const raw = JSON.stringify({ pid: 1234, heartbeat: 1 });
  await writeFile(file, raw);
  expect((await lock.acquire()).ok).toBe(false);
  expect(probe).toHaveBeenCalledWith(1234, 0);
  expect(await readFile(file, 'utf8')).toBe(raw);
});

it('allows just one of eight contenders to replace an abandoned owner', async () => {
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === 1234) throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    return true;
  });
  await writeFile(file, JSON.stringify({ pid: 1234, heartbeat: 1 }));
  const contenders = Array.from({ length: 8 }, () => new RegistryLock(file));
  try {
    const results = await Promise.all(contenders.map((candidate) => candidate.acquire(500)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.diagnostics[0]?.code === 'LOCK_ACQUISITION_FAILED')).toHaveLength(7);
    expect(JSON.parse(await readFile(file, 'utf8')).pid).toBe(process.pid);
    expect(await readdir(directory)).toEqual(['.lock']);
  } finally {
    await Promise.all(contenders.map((candidate) => candidate.release()));
  }
  expect(await readdir(directory)).toEqual([]);
});

it('waits for a live reclaimer and recovers when that reclaimer exits', async () => {
  const marker = file + '.reap-1234-12345678-1234-1234-1234-123456789abc';
  await mkdir(marker);
  await writeFile(file, '');
  await utimes(file, 1, 1);
  const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
  expect((await lock.acquire()).ok).toBe(false);
  expect(await readFile(file, 'utf8')).toBe('');
  probe.mockImplementation(() => {
    throw Object.assign(new Error('exited'), { code: 'ESRCH' });
  });
  expect((await lock.acquire()).ok).toBe(true);
  expect(await readdir(directory)).toEqual(['.lock']);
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

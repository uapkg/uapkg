import { lstat, mkdir, mkdtemp, open, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { RegistryLock } from '../src/index.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    mkdir: vi.fn(fs.mkdir),
    open: vi.fn(fs.open),
    lstat: vi.fn(fs.lstat),
    readFile: vi.fn(fs.readFile),
    unlink: vi.fn(fs.unlink),
  };
});
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

let directory: string;
let file: string;
let lock: RegistryLock;
let now: number;

function denied(syscall = 'open', code = 'EPERM'): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${syscall} '${file}'`), { code, syscall, path: file });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'uapkg-lock-retry-'));
  file = join(directory, '.lock');
  lock = new RegistryLock(file);
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.mocked(delay).mockImplementation(async (ms = 0) => {
    now += ms;
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await lock.release();
  vi.resetAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it('restarts exclusive creation after Windows temporarily denies access', async () => {
  vi.mocked(open).mockRejectedValueOnce(denied());
  expect(await lock.acquire(2000)).toEqual({ ok: true, value: true, diagnostics: [] });
  expect(vi.mocked(open).mock.calls).toEqual([
    [file, 'wx'],
    [file, 'wx'],
  ]);
  expect(now).toBe(5);
  expect(JSON.parse(await readFile(file, 'utf8')).pid).toBe(process.pid);
});

it('retries from exclusive creation when the previous owner disappears during inspection', async () => {
  await writeFile(file, '');
  vi.mocked(readFile).mockImplementationOnce(async () => {
    await unlink(file);
    throw denied();
  });
  expect(await lock.acquire(2000)).toEqual({ ok: true, value: true, diagnostics: [] });
  expect(open).toHaveBeenCalledTimes(2);
  expect(now).toBe(5);
  expect(JSON.parse(await readFile(file, 'utf8')).pid).toBe(process.pid);
});

it('caps Windows retries at 50 ms and reports persistent denial with the original cause and path', async () => {
  const error = denied();
  vi.mocked(open).mockRejectedValue(error);
  expect(await lock.acquire(140)).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'IO_ERROR',
        message: expect.stringContaining('140 ms'),
        hint: expect.stringMatching(/retry.*permissions/i),
        data: { path: file, reason: String(error) },
      },
    ],
  });
  expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([5, 10, 20, 40, 50, 15]);
  expect(now).toBe(140);
  expect(unlink).not.toHaveBeenCalled();
});

it('shares the original deadline with normal contention and preserves a confirmed owner', async () => {
  const owner = JSON.stringify({ pid: 1234, heartbeat: Math.floor(Date.now() / 1000) });
  await writeFile(file, owner);
  vi.mocked(lstat).mockRejectedValueOnce(denied('lstat'));
  expect(await lock.acquire(70)).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'LOCK_ACQUISITION_FAILED', data: { ownerPid: 1234 } }],
  });
  expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([5, 50, 15]);
  expect(await readFile(file, 'utf8')).toBe(owner);
  expect(unlink).not.toHaveBeenCalled();
});

it('does not extend the deadline when an I/O operation consumes the remaining time', async () => {
  vi.mocked(open).mockImplementationOnce(async () => {
    now += 25;
    throw denied();
  });
  expect(await lock.acquire(20)).toMatchObject({ ok: false, diagnostics: [{ code: 'IO_ERROR' }] });
  expect(delay).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
});

it.each([
  ['win32', 0, 'EPERM'],
  ['win32', 2000, 'EACCES'],
  ['linux', 2000, 'EPERM'],
] as const)('fails immediately for %s with wait %i and %s', async (platform, wait, code) => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  const error = denied('open', code);
  vi.mocked(open).mockRejectedValueOnce(error);
  expect(await lock.acquire(wait)).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'IO_ERROR', data: { path: file, reason: String(error) } }],
  });
  expect(delay).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
});

it('does not retry failures creating the parent directory or removing a stale lock', async () => {
  vi.mocked(mkdir).mockRejectedValueOnce(denied('mkdir'));
  expect(await lock.acquire(100)).toMatchObject({ ok: false, diagnostics: [{ code: 'IO_ERROR' }] });
  expect(open).not.toHaveBeenCalled();
  await writeFile(file, '');
  await utimes(file, 1, 1);
  vi.mocked(unlink).mockRejectedValueOnce(denied('unlink'));
  expect(await lock.acquire(100)).toMatchObject({ ok: false, diagnostics: [{ code: 'IO_ERROR' }] });
  expect(delay).not.toHaveBeenCalled();
  expect(unlink).toHaveBeenCalledTimes(1);
  expect(await readFile(file, 'utf8')).toBe('');
});

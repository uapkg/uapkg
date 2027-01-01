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

it('preserves a replacement between stale observation and the final identity check', async () => {
  await writeFile(file, '');
  await utimes(file, 1, 1);
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const replacement = JSON.stringify({ pid: process.pid, heartbeat: Math.floor(Date.now() / 1000) });
  vi.mocked(readFile).mockImplementationOnce(async () => {
    await actual.rename(file, join(directory, 'old'));
    await writeFile(file, replacement);
    return '';
  });
  expect((await lock.acquire()).ok).toBe(false);
  expect(unlink).not.toHaveBeenCalled();
  expect(await readFile(file, 'utf8')).toBe(replacement);
});

it('excludes time waiting for the previous file when checking for a delayed first write', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await writeFile(file, JSON.stringify({ pid: process.pid, heartbeat: Math.floor(Date.now() / 1000) }));
  vi.mocked(delay).mockImplementationOnce(async () => {
    now += 31_000;
    // The previous recovery has unlinked its file but has yet to remove its claim.
    await mkdir(file + '.reap-' + process.pid + '-00000000-0000-0000-0000-000000000001');
    await fs.unlink(file);
  });
  expect((await lock.acquire(60_000)).ok).toBe(true);
  expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(process.pid);
});

it('accepts a delayed creator when no reclaimer has claimed its lock', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementationOnce(async () => {
    const handle = await fs.open(file, 'wx');
    now += 31_000;
    return handle;
  });
  expect((await lock.acquire(60_000)).ok).toBe(true);
  expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(process.pid);
});

it('does not admit a delayed creator after a reclaimer commits to unlinking the empty lock', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const opened = barrier();
  const removing = barrier();
  const resume = barrier();
  vi.mocked(open).mockImplementationOnce(async () => {
    const handle = await fs.open(file, 'wx');
    await utimes(file, 1, 1);
    now += 31_000;
    opened.resolve();
    await removing.promise;
    return handle;
  });
  vi.mocked(unlink).mockImplementationOnce(async () => {
    removing.resolve();
    await resume.promise;
    await fs.unlink(file);
  });
  const first = lock.acquire(60_000);
  await opened.promise;
  const contender = new RegistryLock(file);
  const second = contender.acquire(60_000);
  const initialized = await first;
  resume.resolve();
  try {
    expect((await second).ok).toBe(true);
    expect(initialized.ok).toBe(false);
    expect(await lock.release()).toMatchObject({ ok: true });
    expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(process.pid);
  } finally {
    await contender.release();
  }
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
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const owner = JSON.stringify({ pid: 1234, heartbeat: Math.floor(Date.now() / 1000) });
  await writeFile(file, owner);
  vi.mocked(lstat).mockRejectedValueOnce(denied('lstat'));
  expect(await lock.acquire(70)).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'LOCK_ACQUISITION_FAILED', data: { ownerPid: 1234 } }],
  });
  expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([5, 15, 30, 20]);
  expect(await readFile(file, 'utf8')).toBe(owner);
  expect(unlink).not.toHaveBeenCalled();
});

it('limits continuous access denial to ten seconds despite a longer contention budget', async () => {
  vi.mocked(open).mockRejectedValue(denied());
  expect(await lock.acquire(60_000, { accessWaitMs: 10_000 })).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'IO_ERROR', message: expect.stringContaining('10000 ms') }],
  });
  expect(now).toBe(10_000);
  expect(unlink).not.toHaveBeenCalled();
});

it('does not reset the outer deadline when access is denied after contention', async () => {
  await writeFile(file, JSON.stringify({ pid: process.pid, heartbeat: Math.floor(Date.now() / 1000) }));
  vi.mocked(delay).mockImplementation(async () => {
    now = 59_997;
    vi.mocked(open).mockRejectedValue(denied());
    vi.mocked(delay).mockImplementation(async (ms = 0) => {
      now += ms;
    });
  });
  expect(await lock.acquire(60_000, { accessWaitMs: 10_000 })).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'IO_ERROR' }],
  });
  expect(now).toBe(60_000);
  expect(unlink).not.toHaveBeenCalled();
});

it.each([15_000, 45_000])('acquires after a healthy owner releases at %i ms', async (hold) => {
  await writeFile(file, JSON.stringify({ pid: process.pid, heartbeat: Math.floor(Date.now() / 1000) }));
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.mocked(delay).mockImplementation(async (ms = 0) => {
    now += ms;
    if (now >= hold) await unlink(file);
  });
  expect((await lock.acquire(60_000)).ok).toBe(true);
  expect(now).toBeGreaterThanOrEqual(hold);
  expect(now).toBeLessThan(hold + 250);
  const intervals = vi.mocked(delay).mock.calls.map(([ms]) => ms);
  expect(intervals.slice(0, 6)).toEqual([15, 30, 60, 120, 187, 187]);
  expect(unlink).toHaveBeenCalledOnce();
});

it('keeps a fixed deadline by default and reports the last owner and registry', async () => {
  const heartbeat = Math.floor(Date.now() / 1000);
  vi.spyOn(Date, 'now').mockReturnValue((heartbeat + 3) * 1000);
  await writeFile(file, JSON.stringify({ pid: 1234, heartbeat }));
  vi.mocked(delay).mockImplementation(async (ms = 0) => {
    if (now < 30_000 && now + ms >= 30_000) await writeFile(file, JSON.stringify({ pid: 5678, heartbeat }));
    now += ms;
  });
  const result = await lock.acquire(60_000, { registryName: 'studio', accessWaitMs: 10_000 });
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'LOCK_ACQUISITION_FAILED',
        message: expect.stringContaining('registry "studio"'),
        hint: expect.stringMatching(/finish.*retry/i),
        data: {
          registryName: 'studio',
          lockPath: file,
          ownerPid: 5678,
          heartbeatAgeMs: 3000,
          timeoutMs: 60_000,
          waitedMs: 60_000,
        },
      },
    ],
  });
  expect(now).toBe(60_000);
  expect(unlink).not.toHaveBeenCalled();
});

const limits = { maxWaitMs: 120_000, accessWaitMs: 10_000, registryName: 'studio' };
const first = '891ffffa-e529-403d-bc8b-06226583a12f';
const second = '39bb101b-a83f-4efd-ac18-93552c82d492';
const third = '77072424-bf8a-4042-83fa-b323717dc54e';
function record(ownerId: string) {
  const startedAt = Math.floor(Date.now() / 1000);
  return { ownerId, pid: process.pid, startedAt, heartbeat: startedAt };
}

// Model explicit observations, with a monotonic clock independent of the heartbeat.
function advance(at: number, contents: string) {
  vi.mocked(delay).mockImplementationOnce(async () => {
    now = at;
    await writeFile(file, contents);
  });
}

it('writes a distinct identity even when a process acquires twice in the same second', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  expect((await lock.acquire()).ok).toBe(true);
  const a = JSON.parse(await readFile(file, 'utf8'));
  expect(a.ownerId).toMatch(/^[a-f0-9-]{36}$/);
  await lock.release();
  expect((await lock.acquire()).ok).toBe(true);
  const b = JSON.parse(await readFile(file, 'utf8'));
  expect(b).toEqual({ ...a, ownerId: expect.any(String) });
  expect(b.ownerId).not.toBe(a.ownerId);
});

it('allows an exclusive acquisition after a confirmed handoff takes the queue past 60 seconds', async () => {
  const a = record(first);
  await writeFile(file, JSON.stringify(a));
  advance(35_000, JSON.stringify({ ...a, ownerId: second }));
  vi.mocked(delay).mockImplementationOnce(async () => {
    now = 71_000;
    await unlink(file);
  });
  expect((await lock.acquire(60_000, limits)).ok).toBe(true);
  expect(now).toBe(71_000);
  expect(JSON.parse(await readFile(file, 'utf8')).ownerId).not.toBe(second);
});

it('stops a stalled successor after one owner budget even when later heartbeats arrive', async () => {
  const a = record(first);
  const b = record(second);
  await writeFile(file, JSON.stringify(a));
  advance(21_000, JSON.stringify(b));
  advance(73_000, JSON.stringify({ ...b, heartbeat: b.heartbeat + 5 }));
  expect(await lock.acquire(60_000, limits)).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'LOCK_ACQUISITION_FAILED',
        data: {
          waitedMs: 81_000,
          timeoutMs: 81_000,
          ownerTimeoutMs: 60_000,
          maxWaitMs: 120_000,
          ownerChanges: 1,
          ownerObservedMs: 60_000,
          timeoutReason: 'no-progress',
          ownerPid: process.pid,
          registryName: 'studio',
        },
      },
    ],
  });
  expect(unlink).not.toHaveBeenCalled();
});

it('reports the fixed total limit even when a different owner took over', async () => {
  await writeFile(file, JSON.stringify(record(first)));
  advance(7_000, JSON.stringify(record(second)));
  const result = await lock.acquire(10_000);
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'LOCK_ACQUISITION_FAILED',
        message: expect.stringContaining('Total wait limit reached. Owner changes observed: 1.'),
        data: {
          timeoutReason: 'total',
          waitedMs: 10_000,
          timeoutMs: 10_000,
          ownerTimeoutMs: 10_000,
          maxWaitMs: 10_000,
          ownerChanges: 1,
          ownerObservedMs: 3_000,
        },
      },
    ],
  });
  expect(unlink).not.toHaveBeenCalled();
});

it('caps successive verified handoffs at the total deadline', async () => {
  await writeFile(file, JSON.stringify(record(first)));
  advance(40_000, JSON.stringify(record(second)));
  advance(83_000, JSON.stringify(record(third)));
  expect(await lock.acquire(60_000, limits)).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'LOCK_ACQUISITION_FAILED',
        data: {
          waitedMs: 120_000,
          timeoutMs: 120_000,
          ownerTimeoutMs: 60_000,
          maxWaitMs: 120_000,
          ownerChanges: 2,
          ownerObservedMs: 37_000,
          timeoutReason: 'total',
        },
      },
    ],
  });
  expect(unlink).not.toHaveBeenCalled();
});

it('never extends for a first valid record, a heartbeat, partial or malformed replacements, or an unchanged owner returning', async () => {
  const a = record(first);
  const b = record(second);
  await writeFile(file, '');
  advance(9_000, JSON.stringify(a));
  advance(19_000, JSON.stringify({ ...a, heartbeat: a.heartbeat + 1 }));
  advance(24_000, '{');
  advance(29_000, JSON.stringify({ ...b, ownerId: 'invalid' }));
  advance(33_000, JSON.stringify({ ...b, pid: 0 }));
  advance(38_000, JSON.stringify({ ...b, heartbeat: undefined }));
  advance(43_000, JSON.stringify({ ...b, startedAt: undefined }));
  advance(48_000, '');
  advance(53_000, JSON.stringify(a));
  expect(await lock.acquire(60_000, limits)).toMatchObject({
    ok: false,
    diagnostics: [
      {
        code: 'LOCK_ACQUISITION_FAILED',
        data: {
          waitedMs: 60_000,
          timeoutMs: 60_000,
          ownerChanges: 0,
          ownerObservedMs: 51_000,
          timeoutReason: 'no-progress',
        },
      },
    ],
  });
  expect(unlink).not.toHaveBeenCalled();
});

it('does not extend an expired wait when inspecting a new owner crosses the deadline', async () => {
  await writeFile(file, JSON.stringify(record(first)));
  advance(59_999, JSON.stringify(record(second)));
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readFile)
    .mockImplementationOnce(fs.readFile)
    .mockImplementationOnce(async () => {
      now = 60_002;
      return fs.readFile(file, 'utf8');
    });
  expect(await lock.acquire(60_000, limits)).toMatchObject({
    ok: false,
    diagnostics: [{ data: { waitedMs: 60_002, timeoutMs: 60_000, ownerChanges: 0 } }],
  });
});

it('keeps Windows access denial bounded even after the owner deadline moves', async () => {
  await writeFile(file, JSON.stringify(record(first)));
  advance(48_000, JSON.stringify(record(second)));
  let deniedAt = 0;
  vi.mocked(delay).mockImplementationOnce(async () => {
    now += 1;
    deniedAt = now;
    vi.mocked(open).mockRejectedValue(denied());
  });
  expect(await lock.acquire(60_000, limits)).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'IO_ERROR', message: expect.stringContaining('10000 ms') }],
  });
  expect(deniedAt).toBe(48_001);
  expect(now - deniedAt).toBe(10_000);
  expect(unlink).not.toHaveBeenCalled();
});

it('bounds retries even when the path vanishes at every inspection', async () => {
  vi.mocked(open).mockRejectedValue(denied('open', 'EEXIST'));
  vi.mocked(lstat).mockRejectedValue(denied('lstat', 'ENOENT'));
  expect(await lock.acquire(100)).toMatchObject({ ok: false, diagnostics: [{ code: 'LOCK_ACQUISITION_FAILED' }] });
  expect(now).toBe(100);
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

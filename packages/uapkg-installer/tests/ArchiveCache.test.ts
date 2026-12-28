import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { AssetHashSchema } from '@uapkg/common-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { VerifiedRelease } from '../src/contracts/InstallerTypes.ts';
import { VerifiedReleaseStore } from '../src/core/VerifiedReleaseStore.ts';

vi.mock(import('node:fs/promises'), async (load) => {
  const fs = await load();
  return { ...fs, copyFile: vi.fn(fs.copyFile), link: vi.fn(fs.link), rename: vi.fn(fs.rename) };
});

const store = new VerifiedReleaseStore();
const bytes = Buffer.from('the verified package');
const digest = createHash('sha256').update(bytes).digest('hex');
let root: string;
let download: string;
let archive: string;
let release: VerifiedRelease;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uapkg-archive-'));
  download = join(root, 'download');
  await writeFile(download, bytes);
  archive = join(root, 'cache', digest + '.tgz');
  release = {
    registry: 'lab',
    registryId: 'a'.repeat(64),
    activationId: 'test',
    installedPath: join(root, 'project', 'Plugins', 'anchor'),
    packageName: 'anchor',
    version: '1.5.0',
    integrity: AssetHashSchema.parse('sha256:' + digest),
    archivePath: archive,
    dependencies: [],
  };
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function expectOnlyArchive(contents: Buffer) {
  expect(await readdir(dirname(archive))).toEqual([basename(archive)]);
  expect(await readFile(archive)).toEqual(contents);
}

function denied(code: string) {
  return Object.assign(new Error(code), { code });
}

it('keeps an open valid archive unchanged without staging, locking or replacing it', async () => {
  await mkdir(dirname(archive));
  await writeFile(archive, bytes);
  const reader = await open(archive, 'r');
  // No valid-cache reader should need to compete for a writer lock.
  await mkdir(archive + '.lock');
  try {
    await store.keepArchive(release, download);
    expect((await lstat(archive, { bigint: true })).ino).toBe((await reader.stat({ bigint: true })).ino);
    expect(await reader.readFile()).toEqual(bytes);
    expect(copyFile).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  } finally {
    await reader.close();
  }
});

it.each(['missing', 'truncated', 'wrong digest'])(
  'publishes once for concurrent writers with a %s archive',
  async (initial) => {
    if (initial !== 'missing') {
      await mkdir(dirname(archive));
      await writeFile(archive, Buffer.alloc(initial === 'truncated' ? 2 : bytes.length));
    }
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.keepArchive({ ...release, registryId: String(i).repeat(64) }, download),
      ),
    );
    expect(copyFile).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledTimes(initial === 'missing' ? 0 : 1);
    expect(link).toHaveBeenCalledTimes(initial === 'missing' ? 1 : 0);
    await expectOnlyArchive(bytes);
  },
);

it.each(['EEXIST', 'EPERM', 'EBUSY'])('accepts a competing valid publication after %s', async (code) => {
  vi.mocked(link).mockImplementationOnce(async () => {
    await writeFile(archive, bytes, { flag: 'wx' });
    throw denied(code);
  });
  await store.keepArchive(release, download);
  expect(rename).not.toHaveBeenCalled();
  await expectOnlyArchive(bytes);
});

it('does not trust a racing file with the wrong bytes', async () => {
  const other = Buffer.alloc(bytes.length);
  vi.mocked(link).mockImplementationOnce(async () => {
    await writeFile(archive, other, { flag: 'wx' });
    throw denied('EEXIST');
  });
  await expect(store.keepArchive(release, download)).rejects.toMatchObject({
    diagnostic: { data: { packageName: 'anchor', path: archive, reason: 'EEXIST' } },
  });
  expect(rename).not.toHaveBeenCalled();
  await expectOnlyArchive(other);
});

it('uses the locked rename fallback when hard links are unavailable', async () => {
  vi.mocked(link).mockRejectedValueOnce(denied('ENOTSUP'));
  await store.keepArchive(release, download);
  expect(rename).toHaveBeenCalledTimes(1);
  await expectOnlyArchive(bytes);
});

it('reclaims a stale per-archive lock after an interrupted writer', async () => {
  await mkdir(dirname(archive));
  const exited = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  expect(exited.status).toBe(0);
  await writeFile(archive + '.lock', JSON.stringify({ pid: exited.pid, heartbeat: 1 }));
  await store.keepArchive(release, download);
  await expectOnlyArchive(bytes);
});

it('rejects a changed download before publishing its staged copy', async () => {
  await writeFile(download, Buffer.alloc(bytes.length));
  await expect(store.keepArchive(release, download)).rejects.toMatchObject({
    diagnostic: {
      code: 'ARCHIVE_CACHE_PUBLISH_FAILED',
      data: { path: archive, reason: expect.stringContaining('differs') },
    },
  });
  expect(await readdir(dirname(archive))).toEqual([]);
});

it.each(['directory', 'link'])(
  'leaves an unexpected %s untouched during publication and snapshot reads',
  async (kind) => {
    await mkdir(dirname(archive));
    if (kind === 'directory') await mkdir(archive);
    else await symlink(dirname(archive), archive, 'junction');
    const expected = {
      diagnostic: { code: 'ARCHIVE_CACHE_CONFLICT', data: { packageName: 'anchor', version: '1.5.0', path: archive } },
    };
    await expect(store.keepArchive(release, download)).rejects.toMatchObject(expected);
    await expect(store.withSnapshot(release, async () => undefined)).rejects.toMatchObject(expected);
    expect((await lstat(archive)).isSymbolicLink()).toBe(kind === 'link');
    expect(copyFile).not.toHaveBeenCalled();
  },
);

it('rechecks the destination before retrying a transient Windows sharing violation', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  await mkdir(dirname(archive));
  await writeFile(archive, 'bad');
  vi.mocked(rename).mockRejectedValueOnce(denied('EPERM')).mockRejectedValueOnce(denied('EBUSY'));
  await store.keepArchive(release, download);
  expect(rename).toHaveBeenCalledTimes(3);
  await expectOnlyArchive(bytes);
});

it('limits repair retries, preserves the old archive and reports a persistent sharing violation', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const corrupt = Buffer.from('corrupt');
  await mkdir(dirname(archive));
  await writeFile(archive, corrupt);
  vi.mocked(rename).mockRejectedValue(denied('EACCES'));
  await expect(store.keepArchive(release, download)).rejects.toMatchObject({
    diagnostic: {
      code: 'ARCHIVE_CACHE_REPAIR_FAILED',
      data: { packageName: 'anchor', version: '1.5.0', path: archive, reason: 'EACCES' },
    },
  });
  expect(rename).toHaveBeenCalledTimes(6);
  await expectOnlyArchive(corrupt);
});

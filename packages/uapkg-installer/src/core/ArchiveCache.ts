import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, rename, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createDiagnostic, type DiagnosticByCode } from '@uapkg/diagnostics';
import { RegistryLock } from '@uapkg/registry-core';
import type { VerifiedRelease } from '#installer/contracts/InstallerTypes.ts';

type ArchiveDiagnostic = DiagnosticByCode<
  'ARCHIVE_CACHE_CONFLICT' | 'ARCHIVE_CACHE_PUBLISH_FAILED' | 'ARCHIVE_CACHE_REPAIR_FAILED'
>;

export class ArchiveCacheError extends Error {
  readonly diagnostic: ArchiveDiagnostic;

  constructor(release: VerifiedRelease, code: ArchiveDiagnostic['code'], cause: unknown) {
    const { packageName, version, archivePath: path } = release;
    const reason = cause instanceof Error ? cause.message : String(cause);
    const action = {
      ARCHIVE_CACHE_CONFLICT: 'Unexpected cache entry',
      ARCHIVE_CACHE_PUBLISH_FAILED: 'Could not store the verified archive',
      ARCHIVE_CACHE_REPAIR_FAILED: 'Could not repair the cached archive',
    }[code];
    super(`${action} for ${packageName}@${version} at "${path}". ${reason}`, { cause });
    this.diagnostic = createDiagnostic(
      code,
      'error',
      this.message,
      { packageName, version, path, reason },
      code === 'ARCHIVE_CACHE_CONFLICT'
        ? 'Move the conflicting entry out of the archive cache and retry.'
        : 'Check cache permissions and available space, close any programs locking the archive and retry.',
    );
  }
}

export async function archiveDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return 'sha256:' + hash.digest('hex');
}

async function retrySharing<T>(action: () => Promise<T>): Promise<T> {
  for (const ms of [10, 25, 50, 100, 200]) {
    try {
      return await action();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await delay(ms);
    }
  }
  return action();
}

/** Never follow a link, even if it points to the expected bytes. */
export async function cachedArchiveStat(release: VerifiedRelease) {
  const info = await retrySharing(() => lstat(release.archivePath)).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  if (info && !info.isFile())
    throw new ArchiveCacheError(release, 'ARCHIVE_CACHE_CONFLICT', 'Expected a regular file.');
  return info;
}

async function archiveState(release: VerifiedRelease, size?: number) {
  const current = await cachedArchiveStat(release);
  if (!current) return 'absent';
  if (size !== undefined && current.size !== size) return 'corrupt';
  return (await retrySharing(() => archiveDigest(release.archivePath))) === release.integrity ? 'valid' : 'corrupt';
}

export async function cachedArchiveMatches(release: VerifiedRelease) {
  return (await archiveState(release)) === 'valid';
}

async function publishNew(staged: string, release: VerifiedRelease) {
  try {
    // An exclusive link publishes the completed sibling without replacing a competing writer's file.
    await link(staged, release.archivePath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // On filesystems without hard links, the digest lock still serializes cooperating writers.
    if (code !== 'ENOSYS' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EPERM') throw error;
    if (await cachedArchiveStat(release)) throw error;
    await rename(staged, release.archivePath);
  }
}

async function publishLocked(release: VerifiedRelease, downloaded: string, size: number) {
  const path = release.archivePath;
  // Downloads can be on another volume. Verify a private sibling before publishing it.
  const staged = path + '.' + randomUUID();
  await copyFile(downloaded, staged, constants.COPYFILE_EXCL);
  try {
    if ((await lstat(staged)).size !== size || (await archiveDigest(staged)) !== release.integrity)
      throw new Error('The staged archive differs from the verified download.');
    await retrySharing(async () => {
      const state = await archiveState(release, size);
      if (state === 'valid') return;
      try {
        if (state === 'corrupt') await rename(staged, path);
        else await publishNew(staged, release);
      } catch (error) {
        // A competing writer may have won even when Windows reports a sharing error.
        if ((await archiveState(release, size)) !== 'valid') throw error;
      }
    });
  } finally {
    await retrySharing(() => rm(staged, { force: true }));
  }
}

/** Caller has verified the private download against this release's size, integrity and package claims. */
export async function keepVerifiedArchive(release: VerifiedRelease, downloaded: string) {
  let repair = false;
  try {
    const size = (await lstat(downloaded)).size;
    const initial = await archiveState(release, size);
    if (initial === 'valid') return;
    repair = initial === 'corrupt';

    // The heartbeat and stale-lock recovery are shared with registry updates. Only writers of this digest wait.
    const lock = new RegistryLock(release.archivePath + '.lock');
    const acquired = await lock.acquire(35_000);
    if (!acquired.ok) {
      if ((await archiveState(release, size)) === 'valid') return;
      throw new Error(acquired.diagnostics[0].message);
    }
    let released;
    try {
      const state = await archiveState(release, size);
      repair = state === 'corrupt';
      if (state !== 'valid') await publishLocked(release, downloaded, size);
    } finally {
      released = await lock.release();
    }
    if (!released.ok) throw new Error(released.diagnostics[0].message);
  } catch (error) {
    if (error instanceof ArchiveCacheError) throw error;
    throw new ArchiveCacheError(
      release,
      repair ? 'ARCHIVE_CACHE_REPAIR_FAILED' : 'ARCHIVE_CACHE_PUBLISH_FAILED',
      error,
    );
  }
}

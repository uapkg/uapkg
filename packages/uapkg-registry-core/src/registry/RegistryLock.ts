import { type FileHandle, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { UnixTimestamp } from '@uapkg/common-schema';
import {
  createIoErrorDiagnostic,
  createLockAcquisitionFailedDiagnostic,
  fail,
  ok,
  type Result,
} from '@uapkg/diagnostics';
import type { RegistryLockData } from '#registry-core/contracts/RegistryCoreTypes.ts';

const HEARTBEAT_STALE_SECONDS = 30;
const HEARTBEAT_INTERVAL_MS = 5_000;
const LOCK_POLL_MS = 50;
const INITIAL_RETRY_MS = 5;

/** File-based lock for registry updates. Only an exclusive create grants ownership. */
export class RegistryLock {
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private handle?: FileHandle;

  constructor(private readonly lockPath: string) {}

  async acquire(waitMs = 0): Promise<Result<boolean>> {
    try {
      const acquired = await this.acquireHandle(waitMs);
      if (!acquired.ok) return acquired;
      const handle = acquired.value;
      this.handle = handle;
      const startedAt = nowTimestamp();
      // Write via the original handle. A late heartbeat must never recreate
      // a released lock or overwrite another process's owner record.
      const heartbeat = async () => {
        const data: RegistryLockData = { pid: process.pid, startedAt, heartbeat: nowTimestamp() };
        await handle.write(JSON.stringify(data), 0);
      };
      try {
        await heartbeat();
      } catch (error) {
        await this.release();
        throw error;
      }
      this.heartbeatTimer = setInterval(() => void heartbeat().catch(() => {}), HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref();
      return ok(true);
    } catch (error) {
      return fail([createIoErrorDiagnostic(this.lockPath, String(error))]);
    }
  }

  private async acquireHandle(waitMs: number): Promise<Result<FileHandle>> {
    const deadline = performance.now() + waitMs;
    await mkdir(dirname(this.lockPath), { recursive: true });
    let retryMs = INITIAL_RETRY_MS;
    for (;;) {
      let pid: number | undefined;
      try {
        const handle = await this.tryCreate();
        if (handle) return ok(handle);
        pid = await this.owner();
      } catch (error) {
        // Windows can deny both creation and owner inspection during deletion.
        // Always restart with exclusive creation. Never retry a failed stale-lock unlink.
        const { code, syscall } = error as NodeJS.ErrnoException;
        if (process.platform !== 'win32' || code !== 'EPERM' || syscall === 'unlink' || waitMs <= 0) throw error;
        if (!(await waitForRetry(deadline, retryMs))) {
          return fail([
            {
              ...createIoErrorDiagnostic(this.lockPath, String(error)),
              message: `Could not access the registry lock at "${this.lockPath}" within ${waitMs} ms.`,
              hint: 'Another process may be releasing the lock. Retry after other registry operations finish. If the problem persists, check the registry cache permissions.',
            },
          ]);
        }
        retryMs = Math.min(retryMs * 2, LOCK_POLL_MS);
        continue;
      }
      if (pid === undefined) continue;
      if (!(await waitForRetry(deadline, LOCK_POLL_MS))) {
        return fail([createLockAcquisitionFailedDiagnostic(this.lockPath, pid)]);
      }
    }
  }

  private async tryCreate(): Promise<FileHandle | undefined> {
    try {
      return await open(this.lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
      throw error;
    }
  }

  async release(): Promise<Result<void>> {
    clearInterval(this.heartbeatTimer);
    const handle = this.handle;
    if (!handle) return ok(undefined);
    this.handle = undefined;
    try {
      try {
        const owned = await handle.stat({ bigint: true });
        const current = await lstat(this.lockPath, { bigint: true });
        if (owned.dev === current.dev && owned.ino === current.ino) await unlink(this.lockPath);
      } finally {
        await handle.close();
      }
      return ok(undefined);
    } catch (error) {
      return fail([createIoErrorDiagnostic(this.lockPath, String(error))]);
    }
  }

  /** A new lock can be empty until its owner finishes the first write. */
  private async owner(): Promise<number | undefined> {
    try {
      const info = await lstat(this.lockPath);
      if (!info.isFile()) throw new Error('Expected a regular registry lock file.');
      const raw = await readFile(this.lockPath, 'utf8');
      let owner: RegistryLockData | undefined;
      try {
        owner = JSON.parse(raw) as RegistryLockData;
      } catch {
        // Incomplete owner records use the file timestamp until the next poll.
      }
      const heartbeat = owner?.heartbeat;
      const lastSeen = typeof heartbeat === 'number' ? heartbeat : info.mtimeMs / 1000;
      if (nowTimestamp() - lastSeen <= HEARTBEAT_STALE_SECONDS) return owner?.pid ?? -1;
      const current = await lstat(this.lockPath);
      if (info.ino === current.ino && info.mtimeMs === current.mtimeMs) await unlink(this.lockPath);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}

async function waitForRetry(deadline: number, intervalMs: number): Promise<boolean> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;
  await delay(Math.min(intervalMs, remaining));
  return performance.now() < deadline;
}

function nowTimestamp(): UnixTimestamp {
  return Math.floor(Date.now() / 1000) as UnixTimestamp;
}

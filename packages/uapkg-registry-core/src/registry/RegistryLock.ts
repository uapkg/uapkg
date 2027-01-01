import { randomUUID } from 'node:crypto';
import { type FileHandle, lstat, mkdir, open, unlink } from 'node:fs/promises';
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
import {
  hasRecoveryClaim,
  observeOwner,
  type ObservedOwner,
  STALE_MS,
} from '#registry-core/registry/RegistryLockOwner.ts';

interface LockOptions {
  readonly registryName?: string;
  /** Allow a fresh owner wait on handoff, bounded by this total. Defaults to a fixed deadline. */
  readonly maxWaitMs?: number;
  /** Bound persistent Windows access denials separately from normal contention. */
  readonly accessWaitMs?: number;
}

interface LockCreation {
  readonly handle: FileHandle;
  readonly started: number;
  readonly wallStart: number;
}

const HEARTBEAT_INTERVAL_MS = 5_000;
const MAX_ACCESS_RETRY_MS = 50;
const MAX_POLL_MS = 250;
const INITIAL_RETRY_MS = 5;

/** File-based lock for registry updates. Only an exclusive create grants ownership. */
export class RegistryLock {
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private handle?: FileHandle;

  constructor(private readonly lockPath: string) {}

  async acquire(waitMs = 0, options: LockOptions = {}): Promise<Result<boolean>> {
    try {
      const ownerId = randomUUID();
      const acquired = await this.acquireHandle(waitMs, options);
      if (!acquired.ok) return acquired;
      const { handle, started, wallStart } = acquired.value;
      this.handle = handle;
      const startedAt = nowTimestamp();
      // Write via the original handle. A late heartbeat must never recreate
      // a released lock or overwrite another process's owner record.
      const heartbeat = async () => {
        const data: RegistryLockData = { ownerId, pid: process.pid, startedAt, heartbeat: nowTimestamp() };
        await handle.write(JSON.stringify(data), 0);
      };
      // The first write normally finishes well before an empty file can go stale.
      // After a long pause, a reclaimer may already have read the empty record
      // and be about to unlink it. Check its intent after writing, before stat.
      const delayed = () => performance.now() - started >= STALE_MS || Date.now() - wallStart >= STALE_MS;
      try {
        await heartbeat();
        if (delayed() && (await hasRecoveryClaim(this.lockPath)))
          throw new Error('Registry lock recovery overlapped initialization.');
        // A creator suspended before its first write can outlive the grace
        // period for empty files. Never publish through a detached handle.
        if (!(await this.ownsPath(handle))) throw new Error('Registry lock changed during initialization.');
      } catch (error) {
        if (delayed()) {
          // Never unlink by name while a reclaimer could replace this file.
          // Leave any surviving incomplete record eligible for recovery.
          this.handle = undefined;
          try {
            await handle.truncate(0);
          } finally {
            await handle.close();
          }
        } else await this.release();
        throw error;
      }
      this.heartbeatTimer = setInterval(() => void heartbeat().catch(() => {}), HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref();
      return ok(true);
    } catch (error) {
      return fail([createIoErrorDiagnostic(this.lockPath, String(error))]);
    }
  }

  private async acquireHandle(waitMs: number, options: LockOptions): Promise<Result<LockCreation>> {
    const start = performance.now();
    const maxWaitMs = options.maxWaitMs ?? waitMs;
    const totalDeadline = start + maxWaitMs;
    let deadline = Math.min(start + waitMs, totalDeadline);
    let ownerId: string | undefined;
    let observedSince = start;
    let ownerChanges = 0;
    const accessWaitMs = Math.min(options.accessWaitMs ?? waitMs, waitMs);
    await mkdir(dirname(this.lockPath), { recursive: true });
    let accessStart = start;
    let retryMs = INITIAL_RETRY_MS;
    let pollMs = 20;
    let retriedMissing = false;
    for (;;) {
      let owner: ObservedOwner | undefined;
      try {
        const created = await this.tryCreate();
        if (created) return ok(created);
        owner = await observeOwner(this.lockPath);
      } catch (error) {
        // Windows can deny both creation and inspection during deletion.
        // Only retry those operations, never a failed stale-lock removal.
        const { code, syscall } = error as NodeJS.ErrnoException;
        if (
          process.platform !== 'win32' ||
          code !== 'EPERM' ||
          accessWaitMs <= 0 ||
          (syscall !== 'open' && syscall !== 'lstat' && syscall !== 'read')
        )
          throw error;
        const accessDeadline = Math.min(deadline, accessStart + accessWaitMs);
        if (!(await waitForRetry(accessDeadline, retryMs))) {
          const budget = Math.round(accessDeadline - accessStart);
          return fail([
            {
              ...createIoErrorDiagnostic(this.lockPath, String(error)),
              message: `Could not access the registry lock at "${this.lockPath}" within ${budget} ms.`,
              hint: 'Another process may be releasing the lock. Retry after other registry operations finish. If the problem persists, check the registry cache permissions.',
            },
          ]);
        }
        retryMs = Math.min(retryMs * 2, MAX_ACCESS_RETRY_MS);
        continue;
      }
      retryMs = INITIAL_RETRY_MS;
      // The first complete record establishes a baseline. Gaps, partial reads and
      // heartbeats cannot move it or buy more time. Never revive an expired wait.
      const observedAt = performance.now();
      if (owner?.ownerId && owner.ownerId !== ownerId && observedAt < deadline) {
        if (ownerId !== undefined) {
          ownerChanges++;
          deadline = Math.min(observedAt + waitMs, totalDeadline);
        }
        ownerId = owner.ownerId;
        observedSince = observedAt;
      }
      // A vanished owner warrants one immediate exclusive retry, even for
      // nonblocking callers. Repeated handoffs must still respect the deadline.
      if (!owner && !retriedMissing && (waitMs === 0 || performance.now() < deadline)) {
        retriedMissing = true;
        accessStart = performance.now();
        continue;
      }
      retriedMissing = !owner;
      const interval = Math.floor(((1 + Math.random()) * pollMs) / 2);
      if (!(await waitForRetry(deadline, interval))) {
        const now = performance.now();
        return fail([
          createLockAcquisitionFailedDiagnostic({
            lockPath: this.lockPath,
            registryName: options.registryName,
            waitedMs: Math.round(now - start),
            timeoutMs: Math.round(deadline - start),
            ownerTimeoutMs: waitMs,
            maxWaitMs,
            ownerChanges,
            ownerObservedMs:
              ownerId !== undefined && owner?.ownerId === ownerId ? Math.round(now - observedSince) : undefined,
            timeoutReason: deadline === totalDeadline ? 'total' : 'no-progress',
            ownerPid: owner?.ownerPid,
            heartbeatAgeMs:
              owner?.heartbeat === undefined ? undefined : Math.max(0, Date.now() - owner.heartbeat * 1000),
          }),
        ]);
      }
      pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
      accessStart = performance.now();
    }
  }

  private async tryCreate(): Promise<LockCreation | undefined> {
    // Only this open attempt can have left an empty file. Time queued
    // behind another owner counts toward the deadline, not the file age.
    const started = performance.now();
    const wallStart = Date.now();
    try {
      return { handle: await open(this.lockPath, 'wx'), started, wallStart };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
      throw error;
    }
  }

  private async ownsPath(handle: FileHandle): Promise<boolean> {
    const owned = await handle.stat({ bigint: true });
    const current = await lstat(this.lockPath, { bigint: true });
    return owned.dev === current.dev && owned.ino === current.ino;
  }

  async release(): Promise<Result<void>> {
    clearInterval(this.heartbeatTimer);
    const handle = this.handle;
    if (!handle) return ok(undefined);
    this.handle = undefined;
    try {
      try {
        if (await this.ownsPath(handle)) await unlink(this.lockPath);
      } finally {
        await handle.close();
      }
      return ok(undefined);
    } catch (error) {
      return fail([createIoErrorDiagnostic(this.lockPath, String(error))]);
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

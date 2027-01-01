import { randomUUID } from 'node:crypto';
import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { RegistryLockData } from '#registry-core/contracts/RegistryCoreTypes.ts';

export const STALE_MS = 30_000;
const CLAIM = /^([1-9]\d*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OWNER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface ObservedOwner {
  readonly ownerId?: string;
  readonly ownerPid?: number;
  readonly heartbeat?: number;
}

export function isRegistryLockEntry(entry: Dirent): boolean {
  const prefix = '.lock.reap-';
  return (
    entry.name === '.lock' ||
    (entry.isDirectory() && entry.name.startsWith(prefix) && CLAIM.test(entry.name.slice(prefix.length)))
  );
}

function definitelyExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // In particular, EPERM does not establish that a process is dead.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function parseOwner(raw: string): ObservedOwner {
  try {
    const record = JSON.parse(raw) as Partial<RegistryLockData> | null;
    const { pid, heartbeat, startedAt, ownerId } = record ?? {};
    const validPid = pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
    const validHeartbeat = heartbeat !== undefined && Number.isSafeInteger(heartbeat) && heartbeat >= 0;
    // Partial records still inform stale-lock recovery. Only a complete record
    // identifies an acquisition for the purpose of extending a caller's wait.
    const complete =
      validPid &&
      validHeartbeat &&
      startedAt !== undefined &&
      Number.isSafeInteger(startedAt) &&
      startedAt >= 0 &&
      startedAt <= heartbeat &&
      typeof ownerId === 'string' &&
      OWNER_ID.test(ownerId);
    return {
      ...(complete ? { ownerId } : {}),
      ...(validPid ? { ownerPid: pid } : {}),
      ...(validHeartbeat ? { heartbeat } : {}),
    };
  } catch {
    // A new file can be empty while its creator writes the first heartbeat.
    return {};
  }
}

export async function hasRecoveryClaim(path: string, own?: string): Promise<boolean> {
  const directory = dirname(path);
  const prefix = basename(path) + '.reap-';
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === own || !entry.name.startsWith(prefix)) continue;
    const peer = CLAIM.exec(entry.name.slice(prefix.length));
    if (!peer) continue;
    if (!definitelyExited(Number(peer[1]))) return true;
    // Only reclaimers clean up abandoned claims. These directories are unique and empty.
    if (own) await rmdir(join(directory, entry.name));
  }
  return false;
}

// A second stat alone leaves a race between two reclaimers. Publish a unique
// intent before checking for peers so only one can enter the final check and
// unlink. A crash cannot leave an exclusive recovery mutex behind.
async function reclaim(path: string, before: BigIntStats, raw: string): Promise<void> {
  const directory = dirname(path);
  const prefix = basename(path) + '.reap-';
  const claim = prefix + process.pid + '-' + randomUUID();
  const own = join(directory, claim);
  await mkdir(own);
  try {
    if (await hasRecoveryClaim(path, claim)) return;
    const current = await lstat(path, { bigint: true });
    if (
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.birthtimeNs !== before.birthtimeNs ||
      current.mtimeNs !== before.mtimeNs ||
      current.ctimeNs !== before.ctimeNs ||
      (await readFile(path, 'utf8')) !== raw
    )
      return;
    await unlink(path);
  } finally {
    await rmdir(own);
  }
}

/** An absent result means the path changed or was reclaimed. Retry exclusive creation. */
export async function observeOwner(path: string): Promise<ObservedOwner | undefined> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw new Error('Expected a regular registry lock file.');
    const raw = await readFile(path, 'utf8');
    const owner = parseOwner(raw);
    const lastSeen = owner.heartbeat === undefined ? Number(info.mtimeMs) : owner.heartbeat * 1000;
    if (Date.now() - lastSeen <= STALE_MS) return owner;
    if (owner.ownerPid !== undefined && !definitelyExited(owner.ownerPid)) return owner;
    await reclaim(path, info, raw);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

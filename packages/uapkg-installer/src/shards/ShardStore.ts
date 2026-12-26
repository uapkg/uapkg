import { randomUUID } from 'node:crypto';
import { cp, link, lstat, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createTemporaryDirectory, projectStateDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import { gitSnapshotIntegrity } from '@uapkg/package-manifest';
import { readManagedShard } from '#installer/shards/ManagedShard.ts';
import type { ShardLocation } from '#installer/shards/ShardLocation.ts';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import { protectRecordedSources } from '#installer/core/LocalSources.ts';
import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';

/** A receipt is bound to the destination as well as the upstream, including across path changes. */
interface Receipt {
  name: string;
  id: string;
  integrity: string;
  patch?: string;
  identity: string;
  digest: string;
}

export function shardPathKey({ path }: ShardLocation) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export async function shardDestination(workspace: string, { path, entry }: ShardLocation, create = false) {
  if (entry.local) throw new Error('A local shard is never managed: ' + path);
  if (entry.path) {
    await workspaceInstallPath(workspace, entry.path);
    (await protectRecordedSources(workspace)).check(path);
  }
  let parent = workspace;
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part);
    if (!(await stateDirectoryExists(parent, create))) break;
  }
  if (entry.path && create) await workspaceInstallPath(workspace, entry.path);
  return resolve(workspace, path);
}

async function receiptPath(workspace: string, location: ShardLocation, create: boolean) {
  const receipts = join(await projectStateDirectory(workspace, create ? 'write' : 'read'), 'shard-receipts');
  await stateDirectoryExists(receipts, create);
  return join(receipts, sha256(shardPathKey(location)) + '.json');
}

export async function ownedShard(
  workspace: string,
  location: ShardLocation,
  onMissing?: (identity: string) => void,
): Promise<Receipt | undefined> {
  const { entry } = location;
  const directory = await shardDestination(workspace, location);
  if (!(await stateDirectoryExists(directory, false))) return;
  const receipt = await receiptPath(workspace, location, false);
  const info = await lstat(receipt).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info && onMissing) {
    const identity = await entryIdentity(directory);
    if (!identity) throw new Error('Shard directory disappeared: ' + directory);
    onMissing(identity);
    return;
  }
  if (!info?.isFile())
    throw new Error(
      'Unowned shard directory. If installation records were lost, restore the previous dependency declarations and run "uapkg install --frozen" before changing dependencies. Otherwise move the directory aside and reinstall: ' +
        directory,
    );
  const data: Receipt = JSON.parse(await readFile(receipt, 'utf8'));
  if (
    !data.identity ||
    data.identity !== (await entryIdentity(directory)) ||
    data.name !== entry.name ||
    typeof data.digest !== 'string'
  )
    throw new Error('The installed shard has been replaced. Its contents were preserved: ' + directory);
  return data;
}

/** Explicit patch operations can retain working edits. They must still target the installed source. */
export async function verifyShardOwnership(workspace: string, location: ShardLocation): Promise<string> {
  const { id, entry } = location;
  const saved = await ownedShard(workspace, location);
  if (!saved || saved.id !== id || saved.integrity !== entry.integrity)
    throw new Error(
      'Expected a managed installation of ' + entry.name + '@' + entry.version + '. Run "uapkg install".',
    );
  return saved.digest;
}

async function record(
  workspace: string,
  location: ShardLocation,
  digest: string,
  identity: string,
  recovering = false,
) {
  const { id, entry } = location;
  const receipt = await receiptPath(workspace, location, true);
  const temp = receipt + '.' + randomUUID();
  const data: Receipt = {
    name: entry.name,
    id,
    integrity: entry.integrity,
    patch: entry.patch?.digest,
    identity,
    digest,
  };
  try {
    await writeFile(temp, JSON.stringify(data), { flag: 'wx' });
    if (recovering) await link(temp, receipt);
    else await rename(temp, receipt);
  } finally {
    await rm(temp, { force: true });
  }
}

/** No replacement or cleanup is authorized when an existing directory has lost its receipt. */
export async function recoverShard(workspace: string, location: ShardLocation, staged: string, identity: string) {
  const directory = await shardDestination(workspace, location);
  const check = async () => {
    if (!(await stateDirectoryExists(directory, false)) || (await entryIdentity(directory)) !== identity)
      throw new Error('Shard directory changed during recovery: ' + directory);
  };
  await check();
  // Patches are applied after fetching the verified upstream, including during receipt recovery.
  const source = await readManagedShard(staged, location.entry);
  const expected = await gitSnapshotIntegrity(staged);
  if ((await gitSnapshotIntegrity(directory)) !== expected) throw new Error('Files differ from the locked shard.');
  await shardDestination(workspace, location);
  await check();
  await record(workspace, location, expected, identity, true);
  return source;
}

export async function recordShardPatch(workspace: string, location: ShardLocation, staged: string) {
  const { id, entry } = location;
  await readManagedShard(staged, entry);
  const tracked = await gitSnapshotIntegrity(staged);
  const saved = await ownedShard(workspace, location);
  if (!saved || saved.id !== id || saved.integrity !== entry.integrity)
    throw new Error('Shard changed during patch capture: ' + entry.name);
  await record(workspace, location, tracked, saved.identity);
}

/** Move only a verified tree aside. Restore it if staging, publication or receipt updates fail. */
export async function publishShard(
  workspace: string,
  location: ShardLocation,
  expectedDigest: string | undefined,
  desired?: { directory: string; trackedDigest: string },
) {
  const directory = await shardDestination(workspace, location, !!desired);
  const temp = await createTemporaryDirectory(join(dirname(directory), '.uapkg-shard-'));
  const backup = join(temp, 'old');
  const staged = join(temp, 'new');
  try {
    let source;
    if (desired) {
      await cp(desired.directory, staged, { recursive: true, force: false });
      source = await readManagedShard(staged, location.entry);
    }
    const before = await ownedShard(workspace, location);
    if (!!before !== (expectedDigest !== undefined)) throw new Error('Shard destination changed: ' + directory);
    if (before) await rename(directory, backup);
    try {
      if (
        before &&
        ((await entryIdentity(backup)) !== before.identity || (await gitSnapshotIntegrity(backup)) !== expectedDigest)
      )
        throw new Error('Shard changed during installation: ' + directory);
      if (desired) {
        const identity = await entryIdentity(staged);
        if (!identity || (await entryIdentity(directory))) throw new Error('Shard destination changed: ' + directory);
        await rename(staged, directory);
        try {
          await record(workspace, location, desired.trackedDigest, identity);
        } catch (error) {
          if ((await entryIdentity(directory)) === identity) await rename(directory, staged);
          throw error;
        }
      } else await unlink(await receiptPath(workspace, location, false));
    } catch (error) {
      if (before && !(await entryIdentity(directory))) await rename(backup, directory);
      throw error;
    }
    if (before) await rm(backup, { recursive: true });
    if (desired) return source;
  } finally {
    await rm(staged, { recursive: true, force: true });
    // If restoration failed the backup stays available.
    await rmdir(temp).catch(() => {});
  }

  // Remove empty package and scope folders only in the reserved cache. Other versions,
  // user files and custom installation parents must survive removal.
  if (!desired && !location.entry.path) {
    await shardDestination(workspace, location);
    let parent = dirname(directory);
    for (const _segment of location.entry.name.split('/')) {
      const removed = await rmdir(parent).then(
        () => true,
        () => false,
      );
      if (!removed) break;
      parent = dirname(parent);
    }
  }
}

export async function replaceShard(
  workspace: string,
  location: ShardLocation,
  desired: string,
  expectedDigest: string,
  trackedDigest: string,
) {
  await verifyShardOwnership(workspace, location);
  await publishShard(workspace, location, expectedDigest, { directory: desired, trackedDigest });
}

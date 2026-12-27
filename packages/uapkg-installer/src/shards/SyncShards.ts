import type { Diagnostic } from '@uapkg/diagnostics';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { projectStateDirectory, stateDirectoryExists } from '@uapkg/common';
import { assertProjectPatchLocation, prepareWorkspace, readProjectPatch } from '@uapkg/package-manifest';
import { validateLockedExperiments, LockfileSchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import { DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
import { assertInstallationSettled } from '#installer/core/InstallTransaction.ts';
import { localMounts, recoverMountRefreshes } from '#installer/core/LocalPluginMounts.ts';
import { withManagedPluginEntry, withPluginLock } from '#installer/core/LocalPluginLinks.ts';
import {
  PluginMountRecoveryConflict,
  hasPendingMountRefresh,
  readIsolated,
  reconcileIsolated,
} from '#installer/core/IsolatedPlugin.ts';
import { workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';
import { protectLocalSources } from '#installer/core/LocalSources.ts';
import { VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import { collectShardBindings, inspectShardDestinations } from '#installer/shards/InstallShards.ts';
import { readManagedShard, shardSettings } from '#installer/shards/ManagedShard.ts';
import { writeShardBindings } from '#installer/shards/ShardBindings.ts';
import { recoverShardTransactions } from '#installer/shards/ShardTransaction.ts';
import { shardInputs } from '#installer/shards/ShardInputs.ts';
import { ownedShard, shardDestination } from '#installer/shards/ShardStore.ts';
import { assertVendorComplete } from '#installer/vendor/VendorJournal.ts';
import { vendorSnapshot } from '#installer/vendor/VendorSnapshot.ts';

async function regular(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file at ' + path);
  return readFile(path, 'utf8');
}

export class PluginMountSyncError extends Error {
  constructor(
    message: string,
    readonly diagnostics?: readonly Diagnostic[],
  ) {
    super(message);
  }
}

/** Refresh generated outputs and isolated plugins without a registry, resolver or lifecycle context. */
export async function syncShards(
  workspace: string,
  options: { diagnostic?: (item: Diagnostic) => void; indexing?: boolean; warn?: (message: string) => void } = {},
): Promise<{ shards: number; runtimes: number; consumers: number; mounts?: number }> {
  const root = resolve(workspace);
  await assertVendorComplete(root);
  await assertInstallationSettled(root);
  await recoverShardTransactions(root, 'sync');
  const original = ManifestSchema.parse(JSON.parse(await regular(join(root, 'uapkg.json'))));
  if (original.vendor) {
    const result = await vendorSnapshot(root, { ...options, mode: 'sync' });
    return result.synced!;
  }

  let updatedMounts = 0;
  const setup = async () => {
    const lock = LockfileSchema.parse(JSON.parse(await regular(join(root, 'uapkg.lock'))));
    const workspaces = await prepareWorkspace(root, original, lock);
    const manifest = workspaces.manifest;
    for (const diagnostic of validateLockedExperiments(manifest, lock)) options.diagnostic?.(diagnostic);
    const install = { manifestRoot: root, manifest, workspaces };
    const inputs = shardInputs(lock, install);
    const state = await projectStateDirectory(root, 'read');
    const directory = join(state, 'shards');
    const hasBindings = await stateDirectoryExists(directory, false);
    let pluginsOnly = false;
    if (!hasBindings && !lock.rootShards && !Object.values(lock.packages).some((p) => p.shards) && !lock.shards) {
      // With no shard graph, a new declaration could be the first shard.
      // Sync is offline and cannot classify an unknown package.
      const owners = [manifest, ...workspaces.members.map((member) => member.manifest)];
      const unresolved = owners.some((owner) =>
        Object.keys(owner.dependencies ?? {}).some((name) => !Object.hasOwn(lock.packages, name)),
      );
      if (!unresolved) pluginsOnly = true;
    }
    if (!pluginsOnly && (!hasBindings || (await regular(join(directory, 'inputs.sha256'))).trim() !== inputs))
      throw new Error('Shard bindings are missing or your dependency declarations or lockfile have changed.');

    for (const entry of [...Object.values(lock.packages), ...Object.values(lock.shards ?? {})]) {
      if (!entry.patch) continue;
      const { path, digest } = entry.patch;
      assertProjectPatchLocation(root, path, manifest, lock);
      if ((await readProjectPatch(root, path)).digest !== digest)
        throw new Error('Patch differs from uapkg.lock at ' + path);
    }
    const sources = await protectLocalSources(root, manifest, lock);
    await recoverMountRefreshes(root, sources.check);
    const mounts = await localMounts(root);
    const plugins = await new DiskStateInspector().inspect(root, lock, manifest, false, undefined, mounts, workspaces);
    if (!plugins.ok)
      throw new PluginMountSyncError(
        plugins.diagnostics.map((item) => item.message).join('\n'),
        plugins.diagnostics.some((item) => item.code === 'PLUGIN_LINK_DUPLICATE_VISIBLE')
          ? plugins.diagnostics
          : undefined,
      );
    for (const diagnostic of plugins.diagnostics) options.diagnostic?.(diagnostic);
    const refresh: (() => Promise<void>)[] = [];
    const installed = [];
    const destinations = [];
    const releases = new VerifiedReleaseStore();
    for (const [name, state] of plugins.value) {
      destinations.push(state.path);
      const entry = lock.packages[name];
      if (state.checkout && !state.checkout.linked)
        throw new Error('The declared plugin link is not active for ' + name + '.');
      if (state.local?.mount || state.checkout) {
        if (!state.exists || state.local?.recoverIdentity || (state.checkout && !state.checkout.tracked))
          throw new Error('Missing installed plugin or receipt for ' + name + '.');
        sources.check(state.path);
        const local = state.local;
        if (local?.needsSync || state.checkout?.needsSync || (await hasPendingMountRefresh(root, name))) {
          const source = local?.source ?? resolve(await realpath(root), state.checkout!.local);
          const lockPlugin = local ? withManagedPluginEntry : withPluginLock;
          refresh.push(() =>
            lockPlugin(root, name, async () => {
              const path = await workspaceInstallEntry(root, state.path);
              const mount = await readIsolated(path);
              if (
                !mount ||
                mount.name !== name ||
                mount.kind !== (local ? 'local' : 'link') ||
                relative(mount.source, source) ||
                (local && mount.identity !== mounts.get(name)?.identity)
              )
                throw new Error('Plugin mount changed: ' + path);
              try {
                if (await reconcileIsolated(root, path, mount)) updatedMounts++;
              } catch (error) {
                throw new PluginMountSyncError(error instanceof Error ? error.message : String(error));
              }
            }),
          );
        }
      }
      if (!entry.shards) continue;
      const active = state.local ?? state.checkout;
      if (!state.exists || (!active && !Object.keys(await releases.ownedFiles(root, name, state.path, entry)).length))
        throw new Error(`Missing installed consumer ${name} at ${state.path}.`);
      installed.push({ packageName: name, installedPath: active?.installedPath ?? state.path });
    }
    if (pluginsOnly) {
      for (const apply of refresh) await apply();
      return;
    }
    const plan = await inspectShardDestinations(lock, lock, install, destinations, sources.check);
    const graph = await collectShardBindings(
      lock,
      install,
      installed,
      plan,
      async (location) => {
        const { entry, id, path } = location;
        const saved = await ownedShard(root, location);
        if (!saved || saved.id !== id || saved.integrity !== entry.integrity || saved.patch !== entry.patch?.digest)
          throw new Error(`Installed shard ${entry.name}@${entry.version} at ${path} differs from uapkg.lock.`);
        const directory = await shardDestination(root, location);
        return { directory, settings: shardSettings(await readManagedShard(directory, entry)) };
      },
      (items) => items.forEach((item) => options.diagnostic?.(item)),
    );
    for (const apply of refresh) await apply();
    return { ...graph, inputs, project: manifest.kind === 'project' };
  };

  const ready = await setup().catch((error: unknown) => {
    if (error instanceof PluginMountRecoveryConflict) throw new PluginMountSyncError(error.message, [error.diagnostic]);
    if (error instanceof PluginMountSyncError || (error instanceof Error && /Run "?uapkg install/.test(error.message)))
      throw error;
    throw new Error((error instanceof Error ? error.message : String(error)) + ' Run "uapkg install" before syncing.');
  });
  const summary = !ready
    ? { shards: 0, runtimes: 0, consumers: 0 }
    : await writeShardBindings(
        root,
        ready.consumers,
        ready.nodes,
        ready.project && options.indexing !== false,
        options.warn,
        ready.project ? 'project' : 'standalone',
        ready.inputs,
      );
  return { ...summary, ...(updatedMounts && { mounts: updatedMounts }) };
}

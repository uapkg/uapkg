import { createTemporaryDirectory } from '@uapkg/common';
import { cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPatchBase, gitSnapshotIntegrity, patchBase, readProjectPatch } from '@uapkg/package-manifest';
import type { ShardLocation } from '#installer/shards/ShardLocation.ts';
import { readManagedShard } from '#installer/shards/ManagedShard.ts';
import type { RegistryCore } from '@uapkg/registry-core';
import type { Installer } from '#installer/core/Installer.ts';
import { changePluginTree, packageFiles, PluginTreeConflict } from '#installer/core/ManagedPluginTree.ts';
import { applyPluginPatch } from '#installer/patch/ApplyPluginPatch.ts';
import { withShardUpstream } from '#installer/shards/InstallShards.ts';
import { ownedShard, replaceShard, shardDestination, verifyShardOwnership } from '#installer/shards/ShardStore.ts';

/** Reconstruct the installed patch privately and preserve working edits outside the removal. */
export async function removeShardPatch(
  core: RegistryCore,
  workspace: string,
  location: ShardLocation,
  options: Parameters<Installer['removeInstalledPatch']>[4],
  commit: (record: () => Promise<void>) => Promise<void>,
) {
  const { entry } = location;
  if (!entry.patch || entry.local) throw new Error('Expected a patched, managed shard.');
  if (!(await ownedShard(workspace, location))) {
    if (!options.dryRun) await commit(async () => {});
    return false;
  }
  const destination = await shardDestination(workspace, location);
  const tracked = await verifyShardOwnership(workspace, location);
  const expected = await gitSnapshotIntegrity(destination);
  const saved = await readProjectPatch(workspace, entry.patch.path);
  const registry = entry.git ? undefined : core.getOrCreateRegistry(entry.registry);
  if (registry && !registry.ok) throw new Error(registry.diagnostics.map((d) => d.message).join('\n'));
  const base = patchBase(entry.name, entry, registry?.value.id);
  assertPatchBase(patchBase(entry.name, entry, entry.patch.registryId), base);
  assertPatchBase(saved.base, base);
  if (saved.digest !== entry.patch.digest)
    throw new Error('The shard patch changed. Run "uapkg install" before removing it.');
  await withShardUpstream(core, workspace, entry, async (upstream) => {
    const staging = await createTemporaryDirectory(join(tmpdir(), 'uapkg-shard-patch-'));
    const before = join(staging, 'before');
    const working = join(staging, 'working');
    try {
      await cp(upstream, before, { recursive: true });
      await applyPluginPatch(before, saved.text, base);
      if ((await gitSnapshotIntegrity(before)) !== tracked)
        throw new Error('The installed shard patch does not match its receipt. Run "uapkg install" first.');
      if (options.remainingPatch) await applyPluginPatch(upstream, options.remainingPatch.text, base);
      await readManagedShard(upstream, entry);
      const trackedDigest = await gitSnapshotIntegrity(upstream);
      await cp(destination, working, { recursive: true });
      if ((await gitSnapshotIntegrity(working)) !== expected) throw new Error('Shard changed during patch removal.');
      try {
        await changePluginTree(working, await packageFiles(before), upstream, undefined, {
          dryRun: options.dryRun,
          discardConflictingEdits: options.force,
          onDiscardEdit: options.onDiscardEdit,
          onChange: options.onChange,
          checkChangedPath(path) {
            if (options.selectedPaths && !options.selectedPaths.has(path))
              throw new Error('Removing the patch would change an unselected file: ' + path);
          },
        });
      } catch (error) {
        if (error instanceof PluginTreeConflict)
          throw new PluginTreeConflict(destination, error.paths, error.canDiscard);
        throw error;
      }
      if (options.dryRun) return;
      const next = { ...entry, patch: options.remainingPatch?.lock };
      await commit(() => replaceShard(workspace, { ...location, entry: next }, working, expected, trackedDigest));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });
  return true;
}

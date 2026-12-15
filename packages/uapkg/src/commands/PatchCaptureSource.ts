import { join } from 'node:path';
import type { PackageName } from '@uapkg/common-schema';
import {
  applyPluginPatch,
  packageFiles,
  recordShardPatch,
  shardLocations,
  verifyShardOwnership,
  withShardUpstream,
} from '@uapkg/installer';
import { gitSnapshotIntegrity, patchBase, type PatchTarget } from '@uapkg/package-manifest';
import type { LockDependency, Lockfile, ProjectManifest } from '@uapkg/package-manifest-schema';
import { projectFileReadError } from '#cli/commands/ProjectFileReadError.ts';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';

/** Patch capture compares a project copy with an independently verified upstream snapshot. */
export async function patchCaptureSource(
  root: CompositionRoot,
  name: PackageName,
  manifest: ProjectManifest,
  lock: Lockfile,
  target: PatchTarget,
) {
  const { cwd, installer } = root;
  if (target.kind === 'plugin') {
    const release = await installer.getVerifiedRelease(lock, cwd, name, manifest);
    const base = patchBase(name, target.entry, release.registryId);
    return {
      installedPath: release.installedPath,
      base,
      withSnapshot: <T>(use: (directory: string) => Promise<T>) => installer.withVerifiedSnapshot(release, use),
      async conflictingEdits(paths: string[], saved?: string) {
        const installed = await installer.getInstalledFiles(cwd, release);
        const expected = await installer.withVerifiedSnapshot(release, async (snapshot) => {
          if (saved) await applyPluginPatch(snapshot, saved, base);
          return packageFiles(snapshot);
        });
        return paths.filter((file) => installed[file] !== expected[file]);
      },
      async record(next: LockDependency, snapshot: string) {
        await installer.recordCapturedPatch(cwd, release, next, await packageFiles(snapshot));
      },
    };
  }

  const location = shardLocations(lock.shards).get(target.id)!;
  const { entry } = location;
  const tracked = await verifyShardOwnership(cwd, location);
  const registry = entry.git ? undefined : root.registryCore.getOrCreateRegistry(entry.registry);
  if (registry && !registry.ok) throw projectFileReadError(registry.diagnostics);
  const base = patchBase(name, entry, registry?.value.id);
  const withSnapshot = <T>(use: (directory: string) => Promise<T>) =>
    withShardUpstream(root.registryCore, cwd, entry, use);
  return {
    installedPath: join(cwd, location.path),
    base,
    withSnapshot,
    async conflictingEdits(paths: string[], saved?: string) {
      // Shard receipts cover the complete tree, so an unknown base cannot authorize a partial overwrite.
      const expected = await withSnapshot(async (snapshot) => {
        if (saved) await applyPluginPatch(snapshot, saved, base);
        return gitSnapshotIntegrity(snapshot);
      });
      return expected === tracked ? [] : paths;
    },
    async record(next: LockDependency, snapshot: string) {
      await recordShardPatch(cwd, { ...location, entry: { ...entry, patch: next.patch } }, snapshot);
    },
  };
}

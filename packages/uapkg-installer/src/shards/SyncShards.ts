import type { Diagnostic } from '@uapkg/diagnostics';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { projectStateDirectory, stateDirectoryExists } from '@uapkg/common';
import { assertProjectPatchLocation, prepareWorkspace, readProjectPatch } from '@uapkg/package-manifest';
import { validateLockedExperiments, LockfileSchema, ManifestSchema } from '@uapkg/package-manifest-schema';
import { DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
import { protectLocalSources } from '#installer/core/LocalSources.ts';
import { VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import { collectShardBindings, inspectShardDestinations } from '#installer/shards/InstallShards.ts';
import { readManagedShard, shardSettings } from '#installer/shards/ManagedShard.ts';
import { writeShardBindings } from '#installer/shards/ShardBindings.ts';
import { shardInputs } from '#installer/shards/ShardInputs.ts';
import { ownedShard, shardDestination } from '#installer/shards/ShardStore.ts';
import { vendorSnapshot } from '#installer/vendor/VendorSnapshot.ts';

async function regular(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file at ' + path);
  return readFile(path, 'utf8');
}

/** Refresh only generated outputs. No registry, resolver, installer or lifecycle context is needed. */
export async function syncShards(
  workspace: string,
  options: { diagnostic?: (item: Diagnostic) => void; indexing?: boolean; warn?: (message: string) => void } = {},
) {
  const root = resolve(workspace);
  const original = ManifestSchema.parse(JSON.parse(await regular(join(root, 'uapkg.json'))));
  if (original.vendor) {
    const result = await vendorSnapshot(root, { ...options, mode: 'sync' });
    return result.synced!;
  }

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
    if (!hasBindings && !lock.rootShards && !Object.values(lock.packages).some((p) => p.shards) && !lock.shards) {
      // With no shard graph, a new declaration could be the first shard.
      // Sync is offline and cannot classify an unknown package.
      const owners = [manifest, ...workspaces.members.map((member) => member.manifest)];
      const unresolved = owners.some((owner) =>
        Object.keys(owner.dependencies ?? {}).some((name) => !Object.hasOwn(lock.packages, name)),
      );
      if (!unresolved) return;
    }
    if (!hasBindings || (await regular(join(directory, 'inputs.sha256'))).trim() !== inputs)
      throw new Error('Shard bindings are missing or your dependency declarations or lockfile have changed.');

    for (const entry of [...Object.values(lock.packages), ...Object.values(lock.shards ?? {})]) {
      if (!entry.patch) continue;
      const { path, digest } = entry.patch;
      assertProjectPatchLocation(root, path, manifest, lock);
      if ((await readProjectPatch(root, path)).digest !== digest)
        throw new Error('Patch differs from uapkg.lock at ' + path);
    }
    const sources = await protectLocalSources(root, manifest, lock);
    const plugins = await new DiskStateInspector().inspect(
      root,
      lock,
      manifest,
      false,
      undefined,
      undefined,
      workspaces,
    );
    if (!plugins.ok) throw new Error(plugins.diagnostics.map((item) => item.message).join('\n'));
    const installed = [];
    const destinations = [];
    const releases = new VerifiedReleaseStore();
    for (const [name, state] of plugins.value) {
      destinations.push(state.path);
      const entry = lock.packages[name];
      if (state.checkout && !state.checkout.linked)
        throw new Error('The declared plugin link is not active for ' + name + '.');
      if (!entry.shards) continue;
      const active = state.local ?? state.checkout;
      if (!state.exists || (!active && !Object.keys(await releases.ownedFiles(root, name, state.path, entry)).length))
        throw new Error(`Missing installed consumer ${name} at ${state.path}.`);
      installed.push({ packageName: name, installedPath: active?.installedPath ?? state.path });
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
    return { ...graph, inputs, project: manifest.kind === 'project' };
  };

  const ready = await setup().catch((error: unknown) => {
    if (error instanceof Error && error.message.includes('Run uapkg install')) throw error;
    throw new Error((error instanceof Error ? error.message : String(error)) + ' Run "uapkg install" before syncing.');
  });
  if (!ready) return { shards: 0, runtimes: 0, consumers: 0 };
  return writeShardBindings(
    root,
    ready.consumers,
    ready.nodes,
    ready.project && options.indexing !== false,
    options.warn,
    ready.project ? 'project' : 'standalone',
    ready.inputs,
  );
}

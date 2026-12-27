import { currentInstall } from '#installer/core/InstallContext.ts';
import { createTemporaryDirectory } from '@uapkg/common';
import { cp, realpath, rm, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { activeOverride, checkPluginShards, entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import { recoveryError, sameLockedSource } from '#installer/core/ReceiptRecovery.ts';
import { applyLockedPatch, handlePatchConflict } from '#installer/patch/ApplyPluginPatch.ts';
import { shardLocations, type ShardLocation } from '#installer/shards/ShardLocation.ts';
import {
  ownedShard,
  publishShard,
  recoverShard,
  shardDestination,
  shardPathKey,
} from '#installer/shards/ShardStore.ts';
import { claimsFromRegistryVersion, compareClaims, normalizePackageClaims } from '@uapkg/package-claims';
import { DiagnosticBag, TransactionFailure, type Diagnostic, type Result } from '@uapkg/diagnostics';
import { acquireGitSource, gitSnapshotIntegrity, readLocalPackage, shardAliases } from '@uapkg/package-manifest';
import { effectiveShardBuild, type Lockfile, type LockShard } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { extract } from 'tar';
import type { InstallerOptions } from '#installer/contracts/InstallerTypes.ts';
import { InstallPlanner } from '#installer/core/InstallPlanner.ts';
import { ClaimsVerifier } from '#installer/core/ClaimsVerifier.ts';
import { IntegrityVerifier } from '#installer/core/IntegrityVerifier.ts';
import { DownloadFailure, PackageDownloader } from '#installer/core/PackageDownloader.ts';
import { writeShardBindings, type ShardConsumer, type ShardBindingNode } from '#installer/shards/ShardBindings.ts';
import { validateRuntimeDependencies } from '#installer/shards/ShardGraph.ts';
import { shardInputs } from '#installer/shards/ShardInputs.ts';
import { hasGeneratedRuntime } from '#installer/shards/ShardRuntime.ts';
import {
  readManagedShard,
  shardSettings,
  pluginShardConsumer,
  type ShardSettings,
} from '#installer/shards/ManagedShard.ts';

type Network = { retries: number; timeoutMs: number };
function value<T>(result: Result<T>) {
  if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join('\n'));
  return result.value;
}

async function metadata(core: RegistryCore, entry: LockShard) {
  const meta = value(await new InstallPlanner(core).fetchAssetMeta(entry, entry.name, 'shard'));
  if (
    meta.registryEntry.releaseFiles.package.integrity.hash !== entry.integrity ||
    meta.registryEntry.gitTree !== entry.gitTree
  )
    throw new Error('Registry shard metadata changed for ' + entry.name + '.');
  return meta;
}

async function verifyCachedShard(core: RegistryCore, entry: LockShard, directory: string) {
  const source = await readManagedShard(directory, entry);
  if (entry.git) return source;
  // An unchanged archive hash alone cannot authorize newly declared children.
  const meta = await metadata(core, entry);
  const packaged = value(normalizePackageClaims(source.raw));
  const claimed = claimsFromRegistryVersion(entry.name, entry.version, meta.registryEntry, meta.packageKind);
  if ((meta.registryType === 'public' && packaged.private) || !compareClaims(packaged, claimed).equal)
    throw new Error('Cached shard manifest disagrees with the registry for ' + entry.name + '.');
  return source;
}

async function acquire(core: RegistryCore, entry: LockShard, stage: string, network: Network) {
  if (entry.git) {
    const snapshot = await acquireGitSource(entry.git, { kind: 'shard', expectedIntegrity: entry.integrity });
    await cp(snapshot.snapshotDir, stage, { recursive: true, force: false });
    if ((await gitSnapshotIntegrity(stage)) !== entry.integrity)
      throw new Error('Git shard integrity changed during installation.');
  } else {
    const meta = await metadata(core, entry);
    const { tempPath } = await new PackageDownloader().downloadOrThrow(entry.name, meta.downloadUrl, network);
    try {
      if ((await stat(tempPath)).size !== meta.sizeBytes)
        throw new Error('Incorrect archive size for shard ' + entry.name + '.');
      value(await new IntegrityVerifier().verify(entry.name, tempPath, entry.integrity));
      value(
        await new ClaimsVerifier().verify({
          packageName: entry.name,
          version: entry.version,
          archivePath: tempPath,
          registryEntry: meta.registryEntry,
          packageKind: meta.packageKind,
          registryType: meta.registryType,
        }),
      );
      await extract({
        file: tempPath,
        cwd: stage,
        strip: 1,
        strict: true,
        filter: (_path, item) => 'type' in item && (item.type === 'File' || item.type === 'Directory'),
      });
    } finally {
      await unlink(tempPath);
    }
  }
  await readManagedShard(stage, entry);
}

/** Isolated verified sources are also used as the patch CLI's comparison base. */
export async function withShardUpstream<T>(
  core: RegistryCore,
  _workspace: string,
  entry: LockShard,
  use: (directory: string) => Promise<T>,
  network: Network = { retries: 2, timeoutMs: 300000 },
): Promise<T> {
  if (entry.local) throw new Error('Local shards cannot be patched.');
  const stage = await createTemporaryDirectory(join(tmpdir(), 'uapkg-shard-'));
  try {
    await acquire(core, entry, stage, network);
    return await use(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

interface LinkedShard {
  directory: string;
  local: string;
  version: string;
  shards: Record<string, string>;
  settings: ShardSettings;
}

function reachableShards(lock: Lockfile, linked?: ReadonlyMap<string, LinkedShard>) {
  const ids = new Set<string>();
  const pending: Record<string, string>[] = [];
  if (lock.rootShards) pending.push(lock.rootShards);
  for (const [name, member] of Object.entries(lock.workspaces?.members ?? {})) {
    if (member.shardId) pending.push({ [name]: member.shardId });
  }
  for (const plugin of Object.values(lock.packages)) if (plugin.shards) pending.push(plugin.shards);
  for (const edges of pending) {
    for (const [name, id] of Object.entries(edges)) {
      const entry = lock.shards?.[id];
      if (!entry || entry.name !== name) throw new Error('Missing shard ' + name);
      if (ids.has(id)) continue;
      ids.add(id);
      const children = linked?.get(id)?.shards ?? entry.shards;
      if (children) pending.push(children);
    }
  }
  return ids;
}

/** Two upstream pins can be linked to a single checkout. Compile that physical source only once
 * per module, even when a third consumer has declared the same checkout using local:. */
function planBindings(lock: Lockfile, linked: ReadonlyMap<string, LinkedShard>) {
  const all = reachableShards(lock);
  if (all.size !== Object.keys(lock.shards ?? {}).length) throw new Error('Unreachable shard in lockfile.');
  // Links can omit a locked child. Retain its upstream pin but do not fetch or compile it through the link.
  const active = linked.size ? reachableShards(lock, linked) : all;
  const paths = new Map<string, string>();
  const aliases = new Map<string, string>();
  const edges = (id: string) => linked.get(id)?.shards ?? lock.shards?.[id]?.shards ?? {};
  if (linked.size) {
    for (const id of [...active].sort()) {
      const folder = linked.get(id)?.local ?? lock.shards![id]!.local;
      if (!folder) continue;
      const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
      const existing = paths.get(key);
      if (existing) aliases.set(id, existing);
      else paths.set(key, id);
    }
  }
  const remap = (children: Record<string, string>) =>
    aliases.size
      ? Object.fromEntries(Object.entries(children).map(([name, id]) => [name, aliases.get(id) ?? id]))
      : children;
  for (const [id, canonical] of aliases) {
    if (!isDeepStrictEqual(remap(edges(id)), remap(edges(canonical))))
      throw new Error(
        'The same shard checkout resolves different children. Align the dependency versions or use separate checkouts for ' +
          lock.shards![id]!.name +
          '.',
      );
  }
  return { linked, remap, edges, active, aliases };
}

/** Check links and every custom destination before any plugin writes, including during previews. */
export async function inspectShardDestinations(
  lock: Lockfile,
  previous: Lockfile | null,
  options: InstallerOptions,
  pluginPaths: string[],
  assertManaged: (path: string) => void,
  recoveryDiagnostics?: DiagnosticBag,
) {
  const { manifestRoot: workspace, manifest } = options;
  const destinations = new Set<string>(pluginPaths.map((path) => resolve(workspace, path).toLowerCase()));
  const linked = new Map<string, LinkedShard>();
  const current = new Set<string>();
  const locations = shardLocations(lock.shards);
  const previousLocations = previous === lock ? locations : shardLocations(previous?.shards);
  for (const graph of [locations, previousLocations]) {
    for (const location of graph.values()) {
      const { id, entry } = location;
      if (graph === locations) {
        const override = activeOverride(manifest, entry.name, entry);
        if (entry.path !== override?.path)
          throw new Error('Shard install path differs from project override: ' + entry.name);
        if (override?.link) {
          if (options.frozen) throw new Error('Frozen installs cannot use temporary shard links.');
          if (entry.local) throw new Error('Cannot link a local shard: ' + entry.name);
          const checkout = await readLocalPackage(workspace, override.link, entry.name, 'shard', options.workspaces);
          const root = await realpath(workspace);
          const directory = resolve(root, checkout.local);
          await checkPluginShards(root, directory, checkout.manifest, entry, lock, manifest);
          const requirements = checkout.manifest.dependencies ?? {};
          const shards = Object.fromEntries(
            Object.entries(entry.shards ?? {}).filter(([name]) => Object.hasOwn(requirements, name)),
          );
          linked.set(id, {
            directory,
            local: checkout.local,
            version: checkout.manifest.version,
            shards,
            settings: shardSettings(checkout),
          });
        }
      }
      if (!entry.path) continue;
      assertManaged(entry.path);
      const directory = await shardDestination(workspace, location);
      const key = directory.toLowerCase();
      if (graph !== locations && current.has(key)) continue;
      if ([...destinations].some((owned) => containsPath(owned, key) || containsPath(key, owned)))
        throw new Error('Duplicate or overlapping shard installation path: ' + entry.path);
      destinations.add(key);
      if (graph === locations) current.add(key);
    }
    if (previous === lock) break;
  }
  const plan = planBindings(lock, linked);
  // Check moves and removals before publishing any plugin or generated module.
  // Only a retained, locked source can recover its missing receipt.
  for (const prior of previousLocations.values()) {
    if (prior.entry.local || locations.get(prior.id)?.path === prior.path) continue;
    const saved = await ownedShard(workspace, prior);
    if (
      saved &&
      manifest?.kind === 'project' &&
      manifest.vendor &&
      saved.digest !== (await gitSnapshotIntegrity(await shardDestination(workspace, prior)))
    ) {
      throw new Error(
        'Modified vendored shard at ' +
          prior.path +
          '. Save changes with uapkg patch update before updating or removing ' +
          prior.entry.name +
          '.',
      );
    }
  }
  const recoveries = new Map<string, string>();
  for (const location of locations.values()) {
    const { id, entry, path } = location;
    if (entry.local) continue;
    const prior = previousLocations.get(id);
    const recoverable =
      recoveryDiagnostics &&
      plan.active.has(id) &&
      !linked.has(id) &&
      prior?.path === path &&
      prior.entry.name === entry.name &&
      sameLockedSource(prior.entry, entry);
    if (recoverable) {
      await ownedShard(workspace, location, (identity) => {
        recoveries.set(id, identity);
        if (options.dryRun)
          recoveryDiagnostics.addInfo(
            'SHARD_RECEIPT_RECOVERY',
            `Would verify ${entry.name}@${entry.version} at "${path}" and recover its installation receipt.`,
            { packageName: entry.name, path },
          );
      });
    } else if (entry.path) await ownedShard(workspace, location);
  }
  return { ...plan, locations, previousLocations, recoveries };
}

interface PatchFailures {
  ignored: string[];
  bag: DiagnosticBag;
}

/** Replace a managed copy only when pristine. A dirty fixed path cannot be reused for a different release. */
async function materialize(
  core: RegistryCore,
  location: ShardLocation,
  options: InstallerOptions,
  network: Network,
  warnings: string[],
  failures?: PatchFailures,
  recovery?: string,
) {
  const { id, entry } = location;
  const workspace = options.manifestRoot;
  const directory = await shardDestination(workspace, location);
  if (recovery) {
    try {
      const source = await withShardUpstream(
        core,
        workspace,
        entry,
        async (stage) => {
          if (entry.patch) {
            const registryId = entry.git ? undefined : value(core.getOrCreateRegistry(entry.registry)).id;
            await applyLockedPatch(workspace, stage, { packageName: entry.name, registryId }, entry);
          }
          return recoverShard(workspace, location, stage, recovery);
        },
        network,
      );
      failures?.bag.addInfo(
        'SHARD_RECEIPT_RECOVERED',
        `Recovered the installation receipt for ${entry.name}@${entry.version} at "${location.path}".`,
        { packageName: entry.name, path: location.path },
      );
      return { directory, settings: shardSettings(source) };
    } catch (error) {
      if (error instanceof DownloadFailure) throw error;
      throw recoveryError(directory, error);
    }
  }
  const saved = await ownedShard(workspace, location);
  if (saved) {
    const reusable = saved.id === id && saved.integrity === entry.integrity && saved.patch === entry.patch?.digest;
    if (saved.digest !== (await gitSnapshotIntegrity(directory))) {
      const message = 'Preserved modified shard ' + entry.name + '@' + entry.version + ' in ' + directory + '.';
      if (options.frozen) throw new Error(message + ' Frozen installation requires a pristine copy.');
      // In vendor mode these files determine committed module rules. Reject
      // unsaved layout changes before publishing bindings or a new inventory.
      if (options.manifest?.kind === 'project' && options.manifest.vendor)
        throw new Error(message + ' Save the changes with "uapkg patch update" before vendoring.');
      if (!reusable)
        throw new Error(message + ' Move your changes aside before replacing the installed version or patch.');
      warnings.push(message);
    }
    if (reusable) {
      return { directory, settings: shardSettings(await verifyCachedShard(core, entry, directory)) };
    }
  }
  let settings: ShardSettings | undefined;
  const publish = async (stage: string, selected: LockShard) => {
    const tx = currentInstall(workspace);
    if (tx) {
      const source = tx.stage();
      await cp(stage, source, { recursive: true });
      const trackedDigest = await gitSnapshotIntegrity(source);
      settings = shardSettings(await readManagedShard(source, selected));
      tx.defer(entry.name, async () => {
        await publishShard(workspace, { ...location, entry: selected }, saved?.digest, {
          directory: source,
          trackedDigest,
        });
      });
      return;
    }
    const source = await publishShard(workspace, { ...location, entry: selected }, saved?.digest, {
      directory: stage,
      trackedDigest: await gitSnapshotIntegrity(stage),
    });
    settings = shardSettings(source!);
  };
  await withShardUpstream(
    core,
    workspace,
    entry,
    async (stage) => {
      if (entry.patch) {
        const registryId = entry.git ? undefined : value(core.getOrCreateRegistry(entry.registry)).id;
        try {
          await applyLockedPatch(
            workspace,
            stage,
            { packageName: entry.name, registryId },
            entry,
            options.ignorePatchFailures || options.suggestIgnorePatchFailures,
          );
        } catch (error) {
          if (!failures || options.frozen) throw error;
          const conflict = new DiagnosticBag();
          const restored = await handlePatchConflict(error, conflict, entry.name, entry, options, async () => {
            // Discard even partially patched staging and reacquire pristine bytes before falling back.
            await withShardUpstream(
              core,
              workspace,
              entry,
              (clean) => publish(clean, { ...entry, patch: undefined }),
              network,
            );
          });
          if (!restored) throw new TransactionFailure(conflict.all(), error);
          failures.bag.merge(conflict);
          failures.ignored.push('shard:' + id);
          return;
        }
      }
      await publish(stage, entry);
    },
    network,
  );
  if (!settings) throw new Error('Missing installed shard metadata for ' + entry.name);
  return { directory, settings };
}

/** Verified graph edges control the order in which children may be fetched. */
export async function installShards(
  core: RegistryCore,
  lock: Lockfile,
  previous: Lockfile | null,
  options: InstallerOptions,
  installed: readonly { packageName: string; installedPath: string }[],
  network: Network,
  bindings: Awaited<ReturnType<typeof inspectShardDestinations>>,
  indexing: { enabled: boolean; diagnostics?: DiagnosticBag },
  failures?: PatchFailures,
): Promise<string[]> {
  const warnings: string[] = [];
  if (options.dryRun) return warnings;
  const workspace = options.manifestRoot;
  const tx = currentInstall(workspace);
  const commit = async (transaction?: string) => {
    const saved = await options.commitFiles?.(failures?.ignored, transaction ?? tx?.id);
    if (saved && !saved.ok) throw new TransactionFailure(saved.diagnostics);
  };
  // A branch switch can remove all shards from both lockfiles while leaving a live project link.
  if (
    !lock.shards &&
    !previous?.shards &&
    !(await entryIdentity(join(workspace, '.uapkg/bindings/shards/.uapkg-generated'))) &&
    !(await entryIdentity(join(workspace, '.uapkg/state/shard-index-link.json'))) &&
    !(await hasGeneratedRuntime(workspace))
  ) {
    await tx?.activate();
    await commit();
    return warnings;
  }
  const retained = new Set<string>();
  for (const location of bindings.locations.values()) {
    if (!location.entry.local) retained.add(shardPathKey(location));
  }
  const { nodes, consumers } = await collectShardBindings(
    lock,
    options,
    installed,
    bindings,
    (location) =>
      materialize(core, location, options, network, warnings, failures, bindings.recoveries.get(location.id)),
    (items, alreadyReported) => {
      if (!alreadyReported) indexing.diagnostics?.mergeArray(items);
    },
  );
  // A standalone plugin or shard can install dependencies for development.
  // Only the host project owns shared modules across all of its consumers.
  const standalone = options.manifest && options.manifest.kind !== 'project';
  if (standalone && Object.values(nodes).some((node) => node.shardType === 'runtime'))
    indexing.diagnostics?.addInfo(
      'SHARD_RUNTIME_HOST',
      'Runtime shards installed. Run "uapkg install" from the host project to generate Unreal modules.',
      { workspace },
    );
  await tx?.activate();
  await writeShardBindings(
    workspace,
    consumers,
    nodes,
    indexing.enabled && (!options.manifest || options.manifest.kind === 'project'),
    (message) => {
      if (indexing.diagnostics) indexing.diagnostics.addWarning('SHARD_INDEX_UNAVAILABLE', message, { workspace });
      else warnings.push(message);
    },
    standalone ? 'standalone' : options.manifest?.vendor ? 'vendor' : 'project',
    shardInputs(lock, options),
    async (transaction) => {
      for (const location of bindings.previousLocations.values()) {
        const { id, entry } = location;
        if (entry.local || retained.has(shardPathKey(location))) continue;
        const saved = await ownedShard(workspace, location);
        if (!saved) continue;
        const directory = await shardDestination(workspace, location);
        if (
          saved.id !== id ||
          saved.integrity !== entry.integrity ||
          saved.digest !== (await gitSnapshotIntegrity(directory))
        ) {
          if (options.manifest?.kind === 'project' && options.manifest.vendor)
            throw new Error(
              'Preserved modified shard at ' +
                directory +
                '. Review its changes before refreshing the vendor inventory.',
            );
          warnings.push('Preserved modified shard ' + entry.name + '@' + entry.version + ' in ' + directory + '.');
          continue;
        }
        await publishShard(workspace, location, saved.digest);
      }
      await commit(transaction);
    },
  );
  return warnings;
}

/** Installation and offline synchronization use the same graph, including temporary aliases. */
export async function collectShardBindings(
  lock: Lockfile,
  options: InstallerOptions,
  installed: readonly { packageName: string; installedPath: string }[],
  bindings: Awaited<ReturnType<typeof inspectShardDestinations>>,
  load: (location: ShardLocation) => Promise<{ directory: string; settings: ShardSettings }>,
  reportSettings?: (items: Diagnostic[], resolvedFromSource: boolean) => void,
) {
  const workspace = options.manifestRoot;
  const nodes: Record<string, ShardBindingNode> = Object.create(null);
  const consumers: ShardConsumer[] = [];
  if (lock.rootShards)
    consumers.push({
      directory: workspace,
      shards: lock.rootShards,
      cppAliases: shardAliases(options.manifest?.dependencies),
    });
  const plugins = new Map(installed.map((item) => [item.packageName, item.installedPath]));
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!entry.shards) continue;
    const directory = plugins.get(name);
    if (!directory) throw new Error('Cannot bind shards for an unverified plugin: ' + name);
    const consumer = resolve(workspace, directory);
    const source = currentInstall(workspace)?.sources.get(name) ?? consumer;
    consumers.push({ ...(await pluginShardConsumer(source, entry.shards, entry)), directory: consumer });
  }
  for (const id of bindings.active) {
    const location = bindings.locations.get(id)!;
    const { entry } = location;
    let source;
    if (entry.local) {
      const checked = await readLocalPackage(workspace, entry.local, entry.name, 'shard', options.workspaces);
      if (checked.integrity !== entry.integrity || checked.local !== entry.local)
        throw new Error('Local shard metadata differs from the lockfile: ' + entry.name);
      source = { directory: resolve(workspace, checked.local), settings: shardSettings(checked) };
    } else {
      // A development link changes bindings only. Keep the installed upstream and suspend patch application.
      source = bindings.linked.get(id) ?? (await load(location));
    }
    const { ignoredSettings, ...settings } = source.settings;
    if (ignoredSettings.length)
      reportSettings?.(ignoredSettings, !!(entry.local || entry.git) && !bindings.linked.has(id));
    nodes[id] = {
      name: entry.name,
      version: bindings.linked.get(id)?.version ?? entry.version,
      canonical: bindings.aliases.get(id),
      directory: source.directory,
      shards: bindings.remap(bindings.edges(id)),
      ...settings,
    };
  }
  if (options.manifest?.kind === 'shard')
    validateRuntimeDependencies(
      { ...options.manifest, build: effectiveShardBuild(options.manifest) },
      lock.rootShards ?? {},
      nodes,
    );
  return { nodes, consumers: consumers.map((consumer) => ({ ...consumer, shards: bindings.remap(consumer.shards) })) };
}

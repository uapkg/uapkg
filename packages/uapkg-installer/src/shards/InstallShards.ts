import { cp, mkdtemp, readFile, realpath, rm, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { activeOverride, checkPluginShards } from '#installer/core/LocalPluginCheckout.ts';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import { applyLockedPatch, handlePatchConflict } from '#installer/patch/ApplyPluginPatch.ts';
import { shardLocations, type ShardLocation } from '#installer/shards/ShardLocation.ts';
import { ownedShard, publishShard, shardDestination, shardPathKey } from '#installer/shards/ShardStore.ts';
import { claimsFromRegistryVersion, compareClaims, normalizePackageClaims } from '@uapkg/package-claims';
import type { DiagnosticBag, Result } from '@uapkg/diagnostics';
import { acquireGitSource, gitSnapshotIntegrity, readLocalPackage, validateShardSource } from '@uapkg/package-manifest';
import { PublishedShardManifestSchema, type Lockfile, type LockShard } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { extract } from 'tar';
import type { InstallerOptions } from '#installer/contracts/InstallerTypes.ts';
import { InstallPlanner } from '#installer/core/InstallPlanner.ts';
import { ClaimsVerifier } from '#installer/core/ClaimsVerifier.ts';
import { IntegrityVerifier } from '#installer/core/IntegrityVerifier.ts';
import { PackageDownloader } from '#installer/core/PackageDownloader.ts';
import { writeShardBindings, type ShardConsumer, type ShardBindingNode } from '#installer/shards/ShardBindings.ts';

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
  await validateShardSource(directory);
  if (entry.git) return;
  // An unchanged archive hash alone cannot authorize newly declared children.
  const meta = await metadata(core, entry);
  const packaged = value(normalizePackageClaims(JSON.parse(await readFile(join(directory, 'uapkg.json'), 'utf8'))));
  const claimed = claimsFromRegistryVersion(entry.name, entry.version, meta.registryEntry, meta.packageKind);
  if ((meta.registryType === 'public' && packaged.private) || !compareClaims(packaged, claimed).equal)
    throw new Error('Cached shard manifest disagrees with the registry for ' + entry.name + '.');
}

async function acquire(core: RegistryCore, entry: LockShard, stage: string, network: Network) {
  if (entry.git) {
    const snapshot = await acquireGitSource(entry.git, { kind: 'shard', expectedIntegrity: entry.integrity });
    await cp(snapshot.snapshotDir, stage, { recursive: true, force: false });
    if ((await gitSnapshotIntegrity(stage)) !== entry.integrity)
      throw new Error('Git shard integrity changed during installation.');
  } else {
    const meta = await metadata(core, entry);
    const { tempPath } = value(await new PackageDownloader().download(entry.name, meta.downloadUrl, network));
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
  await validateShardSource(stage);
  const manifest = PublishedShardManifestSchema.parse(JSON.parse(await readFile(join(stage, 'uapkg.json'), 'utf8')));
  if (manifest.name !== entry.name || manifest.version !== entry.version)
    throw new Error('Invalid shard package identity for ' + entry.name + '.');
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
  const stage = await mkdtemp(join(tmpdir(), 'uapkg-shard-'));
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
  shards: Record<string, string>;
}

function reachableShards(lock: Lockfile, linked?: ReadonlyMap<string, LinkedShard>) {
  const ids = new Set<string>();
  const visit = (edges?: Record<string, string>) => {
    for (const [name, id] of Object.entries(edges ?? {})) {
      const entry = lock.shards?.[id];
      if (!entry || entry.name !== name) throw new Error('Missing shard ' + name);
      if (ids.has(id)) continue;
      ids.add(id);
      visit(linked?.get(id)?.shards ?? entry.shards);
    }
  };
  visit(lock.rootShards);
  for (const [name, member] of Object.entries(lock.workspaces?.members ?? {})) {
    if (member.shardId) visit({ [name]: member.shardId });
  }
  for (const plugin of Object.values(lock.packages)) visit(plugin.shards);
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
  return { linked, remap, edges, active };
}

/** Check links and every custom destination before any plugin writes, including during previews. */
export async function inspectShardDestinations(
  lock: Lockfile,
  previous: Lockfile | null,
  options: InstallerOptions,
  pluginPaths: string[],
  assertManaged: (path: string) => void,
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
          const checkout = await readLocalPackage(workspace, override.link, entry.name, 'shard');
          const root = await realpath(workspace);
          const directory = resolve(root, checkout.local);
          await checkPluginShards(root, directory, checkout.manifest, entry, lock, manifest);
          const requirements = checkout.manifest.shards ?? {};
          const shards = Object.fromEntries(
            Object.entries(entry.shards ?? {}).filter(([name]) => Object.hasOwn(requirements, name)),
          );
          linked.set(id, { directory, local: checkout.local, shards });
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
      await ownedShard(workspace, location);
    }
    if (previous === lock) break;
  }
  return { ...planBindings(lock, linked), locations, previousLocations };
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
) {
  const { id, entry } = location;
  const workspace = options.manifestRoot;
  const directory = await shardDestination(workspace, location);
  const saved = await ownedShard(workspace, location);
  if (saved) {
    const reusable = saved.id === id && saved.integrity === entry.integrity && saved.patch === entry.patch?.digest;
    if (saved.digest !== (await gitSnapshotIntegrity(directory))) {
      const message = 'Preserved modified shard ' + entry.name + '@' + entry.version + ' in ' + directory + '.';
      if (options.frozen) throw new Error(message + ' Frozen installation requires a pristine copy.');
      if (!reusable)
        throw new Error(message + ' Move your changes aside before replacing the installed version or patch.');
      warnings.push(message);
    }
    if (reusable) {
      await verifyCachedShard(core, entry, directory);
      return directory;
    }
  }
  const publish = async (stage: string, selected: LockShard) =>
    publishShard(workspace, { ...location, entry: selected }, saved?.digest, {
      directory: stage,
      trackedDigest: await gitSnapshotIntegrity(stage),
    });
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
          const restored = await handlePatchConflict(error, failures.bag, entry.name, entry, options, async () => {
            // Discard even partially patched staging and reacquire pristine bytes before falling back.
            await withShardUpstream(
              core,
              workspace,
              entry,
              (clean) => publish(clean, { ...entry, patch: undefined }),
              network,
            );
          });
          if (!restored) throw error;
          failures.ignored.push('shard:' + id);
          return;
        }
      }
      await publish(stage, entry);
    },
    network,
  );
  return directory;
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
  failures?: PatchFailures,
): Promise<string[]> {
  const warnings: string[] = [];
  if (options.dryRun || (!lock.shards && !previous?.shards)) return warnings;
  const workspace = options.manifestRoot;
  const nodes: Record<string, ShardBindingNode> = Object.create(null);
  const consumers: ShardConsumer[] = [];
  if (lock.rootShards) consumers.push({ directory: workspace, shards: lock.rootShards });
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!entry.shards) continue;
    const directory = installed.find((item) => item.packageName === name)?.installedPath;
    if (!directory) throw new Error('Cannot bind shards for an unverified plugin: ' + name);
    consumers.push({ directory: resolve(workspace, directory), shards: entry.shards });
  }
  const retained = new Set<string>();
  for (const location of bindings.locations.values()) {
    if (!location.entry.local) retained.add(shardPathKey(location));
  }
  for (const id of bindings.active) {
    const location = bindings.locations.get(id)!;
    const { entry } = location;
    let directory = bindings.linked.get(id)?.directory;
    if (entry.local) {
      const checked = await readLocalPackage(workspace, entry.local, entry.name, 'shard', options.workspaces);
      if (checked.integrity !== entry.integrity || checked.local !== entry.local)
        throw new Error('Local shard changed during installation: ' + entry.name);
      directory = resolve(workspace, checked.local);
    } else {
      // A development link changes bindings only. Keep the installed upstream and suspend patch application.
      directory ??= await materialize(core, location, options, network, warnings, failures);
    }
    nodes[id] = { name: entry.name, directory, shards: bindings.remap(bindings.edges(id)) };
  }
  await writeShardBindings(
    workspace,
    consumers.map(({ directory, shards }) => ({ directory, shards: bindings.remap(shards) })),
    nodes,
  );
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
      warnings.push('Preserved modified shard ' + entry.name + '@' + entry.version + ' in ' + directory + '.');
      continue;
    }
    await publishShard(workspace, location, saved.digest);
  }
  return warnings;
}

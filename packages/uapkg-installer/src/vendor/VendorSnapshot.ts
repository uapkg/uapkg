import type { Diagnostic } from '@uapkg/diagnostics';
import {
  assertVendorComplete,
  digest,
  finalizeInventory,
  pendingVendor,
  planVendor,
  previousInventory,
  regularFile,
  releaseUnchangedInstall,
  snapshotPath,
  updateVendorPin,
} from '#installer/vendor/VendorJournal.ts';
import { join, posix, resolve } from 'node:path';
import { stableStringify, stateDirectoryExists } from '@uapkg/common';
import type { PackageName } from '@uapkg/common-schema';
import {
  assertProjectPatchLocation,
  gitSnapshotIntegrity,
  lockedPatchTargets,
  type PatchTarget,
  prepareWorkspace,
  type WorkspaceContext,
  readLocalPackage,
  readProjectPatch,
  shardAliases,
} from '@uapkg/package-manifest';
import {
  validateLockedExperiments,
  patchSelector,
  LockfileSchema,
  ProjectManifestSchema,
  type Lockfile,
  type ProjectManifest,
  type LockDependency,
} from '@uapkg/package-manifest-schema';
import { projectDigest } from '#installer/shards/ShardInputs.ts';
import { DiskStateInspector, type DiskStateEntry } from '#installer/core/DiskStateInspector.ts';
import { assertInstallationSettled } from '#installer/core/InstallTransaction.ts';
import { packageFiles, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { hasPluginReceipt, VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import { isNewGeneratedFile } from '#installer/patch/CapturePluginPatch.ts';
import {
  verifyVendorShardBindings,
  writeShardBindings,
  type ShardBindingNode,
  type ShardConsumer,
} from '#installer/shards/ShardBindings.ts';
import { readManagedShard, shardSettings, pluginShardConsumer } from '#installer/shards/ManagedShard.ts';
import { shardLocations } from '#installer/shards/ShardLocation.ts';
import { ownedShard, shardDestination } from '#installer/shards/ShardStore.ts';
import { assertVendorMounts, assertVendorSources } from '#installer/vendor/VendorSources.ts';

export async function hasVendorState(root: string) {
  return !!(await previousInventory(root)) || !!(await pendingVendor(root));
}

export function planVendorInstall(root: string, manifest: ProjectManifest, workspaces?: WorkspaceContext) {
  return planVendor(root, !!manifest.vendor, projectDigest(workspaces?.original ?? manifest, workspaces));
}

export async function removeVendorInventory(root: string) {
  if (!(await hasVendorState(root))) return;
  const original = ProjectManifestSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.json'))));
  if (original.vendor) throw new Error('Vendoring was enabled during inventory removal.');
  const lock = LockfileSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.lock'))));
  const context = await prepareWorkspace(root, original, lock);
  await finalizeInventory(root, projectDigest(original, context), digest(lock), null);
}

/** An unfinished install still needs normal lifecycle processing. The other
 * phases can be completed locally under the workspace lock, without hooks. */
export async function recoverVendor(root: string, install = false) {
  const pending = await pendingVendor(root);
  if (!pending) return;
  if (pending.data.phase === 'install') {
    if (!install) await assertVendorComplete(root);
    else await planVendor(root, pending.data.operation === 'publish', pending.data.project);
    return;
  }
  if (pending.data.operation === 'remove') await removeVendorInventory(root);
  else await vendorSnapshot(root, { mode: pending.data.phase === 'patch' ? 'patch' : 'publish' });
}

export async function vendorPatchEdit(root: string, edits: readonly { name: string; contents: string | null }[]) {
  const load = async (name: string) =>
    JSON.parse(edits.find((edit) => edit.name === name)?.contents ?? (await regularFile(join(root, name))));
  const manifest = ProjectManifestSchema.parse(await load('uapkg.json'));
  const lock = LockfileSchema.parse(await load('uapkg.lock'));
  const context = await prepareWorkspace(root, manifest, lock);
  const plan = await planVendor(root, true, projectDigest(manifest, context), 'patch');
  return plan!(lock);
}

/** A runtime pin during install advances its pending lock. Independent
 * approval or prepack operations have to finish their own inventory. */
export async function vendorRuntimePin(root: string, before: Lockfile, after: Lockfile) {
  if (digest({ ...before, lifecycleRuntimes: after.lifecycleRuntimes }) !== digest(after))
    throw new Error('Only runtime pins may change during runtime selection.');
  const pending = await pendingVendor(root);
  if (pending) return { edit: updateVendorPin(pending, before, after), standalone: false };
  if (!(await previousInventory(root))) return;
  const manifest = ProjectManifestSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.json'))));
  if (!manifest.vendor) return;
  await vendorSnapshot(root, { mode: 'verify' });
  const context = await prepareWorkspace(root, manifest, before);
  const plan = await planVendor(root, true, projectDigest(manifest, context), 'pin');
  return { edit: plan!(after), standalone: true };
}

async function inspectSources(root: string, manifest: ProjectManifest, lock: Lockfile, context: WorkspaceContext) {
  await assertVendorSources(root, manifest, lock, context);
  const inspected = await new DiskStateInspector().inspect(root, lock, manifest, false, undefined, new Map(), context);
  if (!inspected.ok) throw new Error(inspected.diagnostics.map((item) => item.message).join('\n'));
  assertVendorMounts(inspected.value);
  return inspected.value;
}

/** Refuse to save a patch if another package would prevent publication. */
export async function assertVendorPatchReady(
  root: string,
  manifest: ProjectManifest,
  lock: Lockfile | null,
  name: PackageName,
  revision?: string,
) {
  const previous = await previousInventory(root);
  const context = lock && (await prepareWorkspace(root, manifest, lock));
  if (
    !previous ||
    !lock ||
    !context ||
    digest(lock) !== previous.lock ||
    projectDigest(manifest, context) !== previous.project
  )
    throw new Error('The vendor inventory is out of sync. Run uapkg install before updating patches.');
  if (context.manifest.kind !== 'project') throw new Error('Vendoring requires a project manifest.');
  const installed = await inspectSources(root, context.manifest, lock, context);
  const [target] = lockedPatchTargets(lock, name, revision);
  await assertOtherSourcesClean(root, lock, installed, previous.files, name, target);
}

async function assertOtherSourcesClean(
  root: string,
  lock: Lockfile,
  installed: ReadonlyMap<PackageName, DiskStateEntry>,
  tracked: OwnedFiles,
  name: PackageName,
  target?: PatchTarget,
) {
  const remaining = new Set(Object.keys(tracked));
  function conflict(file: string): never {
    throw new Error(
      'Vendored source changed at ' +
        file +
        '. Save that edit separately and restore the file before patching ' +
        name +
        '.',
    );
  }
  async function check(path: string, directory: string, plugin: boolean, selected: boolean) {
    const prefix = path + '/';
    if (selected) {
      for (const file of remaining) if (file.startsWith(prefix)) remaining.delete(file);
      return;
    }
    const files = await packageFiles(
      directory,
      (key) => !plugin || !isNewGeneratedFile(key, Object.hasOwn(tracked, prefix + key)),
    );
    for (const [key, hash] of Object.entries(files)) {
      if (tracked[prefix + key] !== hash) conflict(prefix + key);
      remaining.delete(prefix + key);
    }
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (entry.local) continue;
    const path = posix.normalize(installed.get(key as PackageName)!.path).replace(/\/$/, '');
    await check(path, resolve(root, path), true, target?.kind === 'plugin' && key === name);
  }
  for (const location of shardLocations(lock.shards).values()) {
    if (!location.entry.local)
      await check(
        location.path,
        await shardDestination(root, location),
        false,
        target?.kind === 'shard' && target.id === location.id,
      );
  }
  for (const file of remaining) conflict(file);
}

const restoreSources = 'Save your changes separately, restore the expected files and run "uapkg install".';

/** The inventory describes portable bytes. Only a matching local receipt can identify a patchable installation. */
async function patchAdvice(
  root: string,
  lock: Lockfile,
  installed: ReadonlyMap<PackageName, DiskStateEntry>,
  tracked: OwnedFiles,
  file: string,
) {
  // Even for deletions, derive every filesystem path from the lock and inspected destinations.
  const matches = (path: string) => file === path || file.startsWith(path + '/');
  const sources: { name: PackageName; entry: LockDependency; owned: () => Promise<boolean> }[] = [];
  for (const [name, state] of installed) {
    const entry = lock.packages[name];
    if (entry.local || !matches(posix.normalize(state.path).replace(/\/$/, ''))) continue;
    sources.push({
      name,
      entry,
      owned: async () =>
        (!!entry.git || (state.installedName === name && state.installedVersion === entry.version)) &&
        hasPluginReceipt(root, name, state.path, entry),
    });
  }
  for (const location of shardLocations(lock.shards).values()) {
    const { id, path, entry } = location;
    if (entry.local || !matches(path)) continue;
    sources.push({
      name: entry.name,
      entry,
      async owned() {
        const saved = await ownedShard(root, location);
        return saved?.id === id && saved.integrity === entry.integrity && saved.patch === entry.patch?.digest;
      },
    });
  }
  if (sources.length !== 1) return restoreSources;
  const { name, entry, owned } = sources[0]!;
  const selector = patchSelector(name, entry);
  const targets = lockedPatchTargets(lock, name, entry.git?.commit.toLowerCase() ?? entry.version);
  if (targets.length !== 1)
    return (
      'Multiple sources match ' +
      selector +
      '. Save your changes separately and resolve the source ambiguity before patching.'
    );
  try {
    await assertInstallationSettled(root);
    await assertOtherSourcesClean(root, lock, installed, tracked, name, targets[0]);
  } catch {
    return restoreSources + ' Reapply edits to one package at a time.';
  }
  const command = '"uapkg patch update ' + selector + '"';
  if (await owned().catch(() => false))
    return 'Preserve your changes with ' + command + ' or restore the file, then run "uapkg vendor verify".';
  return (
    'This checkout has no matching installation receipt for ' +
    selector +
    '. Save your changes outside the project, restore the locked files and run "uapkg install --frozen" with the package sources available. ' +
    'Once installation succeeds, reapply your changes, run ' +
    command +
    ' and then run "uapkg vendor verify".'
  );
}

export interface VendorOptions {
  diagnostic?: (item: Diagnostic) => void;
  mode: 'verify' | 'publish' | 'patch' | 'sync';
  index?: boolean;
  indexing?: boolean;
  warn?: (message: string) => void;
}

/** Never acquire a package or use a path supplied by the saved inventory to access the filesystem. */
export async function vendorSnapshot(root: string, options: VendorOptions) {
  const verify = options.mode === 'verify' || options.mode === 'sync';
  if (verify) await assertVendorComplete(root);
  if (options.mode === 'sync' || (verify && options.index)) await assertInstallationSettled(root);
  const original = ProjectManifestSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.json'))));
  if (!original.vendor) throw new Error('Set "vendor": true in the root uapkg.json and run uapkg install first.');
  const previous = await previousInventory(root);
  // Pinning a runtime on a portable checkout cannot require (or grant) local
  // ownership. Recheck every previous file, binding and field except the lock
  // digest. The journal binds the change to the exact lock written by pin().
  const pending = verify ? undefined : await pendingVendor(root);
  const pinBase = pending?.data.pinBase;
  const generatedFiles = new Set(pinBase?.generated);
  const verifyFiles = verify || !!pinBase;
  if (verify && !previous) throw new Error('Missing .uapkg/vendor.json. Run uapkg install to generate the snapshot.');
  const lock = LockfileSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.lock'))));
  const context = await prepareWorkspace(root, original, lock);
  const manifest = context.manifest;
  if (manifest.kind !== 'project') throw new Error('Vendoring requires a project manifest.');
  for (const diagnostic of validateLockedExperiments(manifest, lock)) if (verify) options.diagnostic?.(diagnostic);
  const inspected = await inspectSources(root, manifest, lock, context);

  const releases = new VerifiedReleaseStore();
  const files: OwnedFiles = Object.create(null);
  const consumers: ShardConsumer[] = [];
  const nodes: Record<string, ShardBindingNode> = Object.create(null);
  const locations: Record<string, string> = Object.create(null);
  const required = new Set(['uapkg.json', 'uapkg.lock', snapshotPath]);
  const exact = new Set([snapshotPath]);
  const project = projectDigest(original, context);
  if (verify && (project !== previous!.project || digest(lock) !== previous!.lock))
    throw new Error(
      'Project manifests or uapkg.lock differ from .uapkg/vendor.json. Run uapkg install to refresh the snapshot.',
    );
  if (
    pending &&
    (pending.data.operation !== 'publish' || project !== pending.data.project || digest(lock) !== pending.data.lock)
  )
    throw new Error(
      'The project or lock changed during vendor finalization. Restore the expected inputs and retry installation.',
    );
  async function changed(path: string): Promise<never> {
    const settled = !pending || (await releaseUnchangedInstall(root, pending));
    const advice =
      settled && previous && previous.project === project && previous.lock === digest(lock)
        ? await patchAdvice(root, lock, inspected, previous.files, path)
        : restoreSources;
    throw new Error('Vendored source changed at ' + path + '. ' + advice);
  }
  if (lock.rootShards)
    consumers.push({ directory: root, shards: lock.rootShards, cppAliases: shardAliases(manifest.dependencies) });
  async function patch(entry: LockDependency) {
    if (!entry.patch) return;
    const { path, digest } = entry.patch;
    assertProjectPatchLocation(root, path, manifest, lock);
    const saved = await readProjectPatch(root, path);
    if (saved.digest !== digest) throw new Error('Patch differs from uapkg.lock at ' + path);
    required.add(path);
    exact.add(path);
    return new Set(saved.files.map((file) => file.path));
  }

  for (const [name, entry] of Object.entries(lock.packages)) {
    const state = inspected.get(name as PackageName)!;
    const path = posix.normalize(entry.local ?? state.path).replace(/\/$/, '');
    const directory = resolve(root, path);
    locations[name] = path;
    if (entry.local) {
      if (entry.shards) consumers.push(await pluginShardConsumer(directory, entry.shards, entry));
      required.add(path + '/uapkg.json');
      required.add(path + '/' + state.local!.descriptor + '.uplugin');
      continue;
    }
    const patched = await patch(entry);
    // In verify mode only disk paths below the validated locked destination can be read.
    if (!state.exists || !(await stateDirectoryExists(directory, false)))
      throw new Error('Missing vendored plugin at ' + path);
    const expected = verifyFiles ? undefined : await releases.ownedFiles(root, name, state.path, entry);
    if (expected && !Object.keys(expected).length)
      throw new Error('Missing verified plugin receipt for ' + name + '. Run uapkg install.');
    // Binaries and intermediate files can dwarf the plugin itself. Only hash shipped or patched outputs.
    const actual = await packageFiles(directory, (key) => {
      const tracked = expected
        ? Object.hasOwn(expected, key)
        : pinBase
          ? generatedFiles.has(path + '/' + key)
          : Object.hasOwn(previous!.files, path + '/' + key);
      return patched?.has(key) || !isNewGeneratedFile(key, tracked);
    });
    for (const [key, hash] of Object.entries(actual)) {
      const file = path + '/' + key;
      if (expected ? hash !== expected[key] : previous && hash !== previous.files[file]) await changed(file);
      files[file] = hash;
    }
    for (const key of Object.keys(expected ?? {})) if (!Object.hasOwn(actual, key)) await changed(path + '/' + key);
    if (entry.shards) consumers.push(await pluginShardConsumer(directory, entry.shards, entry));
  }

  for (const location of shardLocations(lock.shards).values()) {
    const { id, entry, path } = location;
    const directory = entry.local ? resolve(root, path) : await shardDestination(root, location);
    const node = { directory, name: entry.name, version: entry.version, shards: entry.shards ?? {} };
    if (entry.local) {
      const local = await readLocalPackage(root, path, entry.name, 'shard', context);
      if (local.local !== path || local.integrity !== entry.integrity)
        throw new Error('Local shard differs from uapkg.lock at ' + path);
      const { ignoredSettings, ...settings } = shardSettings(local);
      for (const item of ignoredSettings) options.diagnostic?.(item);
      nodes[id] = { ...node, ...settings };
      required.add(path + '/uapkg.json');
      required.add(path + '/include/shard.h');
      for (const source of local.sources) required.add(path + '/' + source);
      continue;
    }
    await patch(entry);
    if (!(await stateDirectoryExists(directory, false))) throw new Error('Missing vendored shard at ' + path);
    if (!verifyFiles) {
      const saved = await ownedShard(root, location);
      if (!saved || saved.id !== id || saved.integrity !== entry.integrity || saved.patch !== entry.patch?.digest)
        throw new Error(
          'The installed shard at ' + path + ' differs from uapkg.lock. Run uapkg install before vendoring.',
        );
      if (saved.digest !== (await gitSnapshotIntegrity(directory))) await changed(path);
    }
    for (const [key, hash] of Object.entries(await packageFiles(directory))) {
      const file = path + '/' + key;
      if (verifyFiles && previous && hash !== previous.files[file]) await changed(file);
      files[file] = hash;
    }
    // Derive the module rules from the actual patched files. Verification must
    // work without a registry, a Git cache or installation receipts.
    const { ignoredSettings, ...settings } = shardSettings(await readManagedShard(directory, entry));
    for (const item of ignoredSettings) options.diagnostic?.(item);
    nodes[id] = { ...node, ...settings };
  }

  const data = {
    format: 1,
    project,
    lock: digest(lock),
    packages: lock.packages,
    locations,
    rootShards: lock.rootShards,
    shards: lock.shards,
    files,
  };
  const checksum = digest(data);
  if (verifyFiles) {
    if (previous) {
      for (const key of Object.keys(previous.files)) if (!Object.hasOwn(files, key)) await changed(key);
    }
    if (pinBase ? digest({ ...data, lock: pinBase.lock }) !== pinBase.checksum : checksum !== previous!.checksum)
      throw new Error(
        'Project manifests or uapkg.lock differ from .uapkg/vendor.json. Run uapkg install to refresh the snapshot.',
      );
  }
  if (options.mode === 'patch' || options.mode === 'sync') {
    await writeShardBindings(root, consumers, nodes, options.indexing, options.warn, 'vendor');
  }
  const generated = await verifyVendorShardBindings(root, consumers, nodes);
  if (!verify) {
    await finalizeInventory(root, project, data.lock, stableStringify({ ...data, checksum }, 2) + '\n');
  }
  if (options.mode === 'verify' && options.index) await generated.index(options.indexing, options.warn);
  const managedFiles = [...generated.files, ...Object.keys(files)];
  return {
    ...(options.mode === 'sync' && { synced: generated.summary }),
    plugins: Object.keys(lock.packages).length,
    shards: Object.keys(nodes).length,
    files: [...required, ...managedFiles].sort(),
    byteExact: [...exact, ...managedFiles].sort(),
  };
}

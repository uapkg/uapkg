import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { sha256, stableStringify, stateDirectoryExists } from '@uapkg/common';
import type { PackageName } from '@uapkg/common-schema';
import {
  assertProjectPatchLocation,
  gitSnapshotIntegrity,
  prepareWorkspace,
  readLocalPackage,
  readProjectPatch,
  type WorkspaceContext,
} from '@uapkg/package-manifest';
import {
  LockfileSchema,
  ProjectManifestSchema,
  type Lockfile,
  type ProjectManifest,
  type LockDependency,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import { DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
import { isOwnedFiles, packageFiles, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import { isNewGeneratedFile } from '#installer/patch/CapturePluginPatch.ts';
import {
  verifyVendorShardBindings,
  writeShardBindings,
  type ShardBindingNode,
  type ShardConsumer,
} from '#installer/shards/ShardBindings.ts';
import { shardLocations } from '#installer/shards/ShardLocation.ts';
import { ownedShard, shardDestination } from '#installer/shards/ShardStore.ts';
import { assertVendorMounts, assertVendorSources } from '#installer/vendor/VendorSources.ts';

const snapshotPath = '.uapkg/vendor.json';
const digest = (value: unknown) => sha256(stableStringify(value));

async function regularFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('Expected a regular file at ' + path);
  return readFile(path, 'utf8');
}

/** The inventory is a consistency check. Only a verified upstream can grant write ownership. */
async function previousInventory(root: string) {
  if (!(await stateDirectoryExists(join(root, '.uapkg'), false))) return;
  const path = join(root, snapshotPath);
  const text = await regularFile(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (text === undefined) return;
  const { checksum, ...data } = JSON.parse(text);
  if (data.format !== 1 || !isOwnedFiles(data.files) || digest(data) !== checksum)
    throw new Error(
      'Unrecognized or modified .uapkg/vendor.json. Restore it or move it aside before running uapkg install.',
    );
  return { text, files: data.files, checksum, project: data.project, lock: data.lock };
}

export async function removeVendorInventory(root: string) {
  if (await previousInventory(root)) await unlink(join(root, snapshotPath));
}

async function publish(root: string, previous: string | undefined, text: string) {
  if (text === previous) return;
  await stateDirectoryExists(join(root, '.uapkg'), true);
  const path = join(root, snapshotPath);
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, text, { flag: 'wx' });
  try {
    if ((await previousInventory(root))?.text !== previous)
      throw new Error('Vendor inventory changed during installation.');
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
}

function dependencies(manifest: Manifest) {
  const { name, version, kind, dependencies, devDependencies, peerDependencies, shards } = manifest;
  return {
    name,
    version,
    kind,
    dependencies,
    devDependencies,
    peerDependencies,
    shards,
    ...(manifest.kind === 'project' && {
      overrides: manifest.overrides,
      patchedDependencies: manifest.patchedDependencies,
      workspaces: manifest.workspaces,
      catalog: manifest.catalog,
      catalogs: manifest.catalogs,
    }),
  };
}

function projectDigest(original: ProjectManifest, context: WorkspaceContext) {
  const members = Object.fromEntries(context.members.map((member) => [member.path, dependencies(member.original)]));
  return digest({ manifest: dependencies(original), members });
}

/** A patch edit cannot resolve unrelated dependency changes. Check before saving any files. */
export async function assertVendorPatchReady(root: string, manifest: ProjectManifest, lock: Lockfile | null) {
  const previous = await previousInventory(root);
  if (
    !previous ||
    !lock ||
    digest(lock) !== previous.lock ||
    projectDigest(manifest, await prepareWorkspace(root, manifest, lock)) !== previous.project
  ) {
    throw new Error('The vendor inventory is out of sync. Run uapkg install before updating patches.');
  }
}

function changed(path: string): never {
  throw new Error(
    'Vendored source changed at ' +
      path +
      '. Preserve your changes with "uapkg patch update <package>" or restore the file, then run "uapkg install".',
  );
}

export interface VendorOptions {
  mode: 'verify' | 'publish' | 'patch';
  index?: boolean;
  indexing?: boolean;
  warn?: (message: string) => void;
}

/** Never acquire a package or use a path supplied by the saved inventory to access the filesystem. */
export async function vendorSnapshot(root: string, options: VendorOptions) {
  const verify = options.mode === 'verify';
  const original = ProjectManifestSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.json'))));
  if (!original.vendor) throw new Error('Set "vendor": true in the root uapkg.json and run uapkg install first.');
  const previous = await previousInventory(root);
  if (verify && !previous) throw new Error('Missing .uapkg/vendor.json. Run uapkg install to generate the snapshot.');
  const lock = LockfileSchema.parse(JSON.parse(await regularFile(join(root, 'uapkg.lock'))));
  const context = await prepareWorkspace(root, original, lock);
  const manifest = context.manifest;
  if (manifest.kind !== 'project') throw new Error('Vendoring requires a project manifest.');
  await assertVendorSources(root, manifest, lock, context);
  const inspected = await new DiskStateInspector().inspect(root, lock, manifest, false, undefined, new Map(), context);
  if (!inspected.ok) throw new Error(inspected.diagnostics.map((item) => item.message).join('\n'));
  assertVendorMounts(inspected.value);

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
  if (lock.rootShards) consumers.push({ directory: root, shards: lock.rootShards });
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
    const state = inspected.value.get(name as PackageName)!;
    const path = posix.normalize(entry.local ?? state.path).replace(/\/$/, '');
    const directory = resolve(root, path);
    locations[name] = path;
    if (entry.shards) consumers.push({ directory, shards: entry.shards });
    if (entry.local) {
      required.add(path + '/uapkg.json');
      required.add(path + '/' + state.local!.descriptor + '.uplugin');
      continue;
    }
    const patched = await patch(entry);
    // In verify mode only disk paths below the validated locked destination can be read.
    if (!state.exists || !(await stateDirectoryExists(directory, false)))
      throw new Error('Missing vendored plugin at ' + path);
    const expected = verify ? undefined : await releases.ownedFiles(root, name, state.path, entry);
    if (expected && !Object.keys(expected).length)
      throw new Error('Missing verified plugin receipt for ' + name + '. Run uapkg install.');
    // Binaries and intermediate files can dwarf the plugin itself. Only hash shipped or patched outputs.
    const actual = await packageFiles(directory, (key) => {
      const tracked = expected ? Object.hasOwn(expected, key) : Object.hasOwn(previous!.files, path + '/' + key);
      return patched?.has(key) || !isNewGeneratedFile(key, tracked);
    });
    for (const [key, hash] of Object.entries(actual)) {
      const file = path + '/' + key;
      if (hash !== (expected ? expected[key] : previous!.files[file])) changed(file);
      files[file] = hash;
    }
    for (const key of Object.keys(expected ?? {})) if (!Object.hasOwn(actual, key)) changed(path + '/' + key);
  }

  for (const location of shardLocations(lock.shards).values()) {
    const { id, entry, path } = location;
    const directory = entry.local ? resolve(root, path) : await shardDestination(root, location);
    nodes[id] = { directory, name: entry.name, shards: entry.shards ?? {} };
    if (entry.local) {
      const local = await readLocalPackage(root, path, entry.name, 'shard', context);
      if (local.local !== path || local.integrity !== entry.integrity)
        throw new Error('Local shard differs from uapkg.lock at ' + path);
      required.add(path + '/uapkg.json');
      required.add(path + '/include/shard.h');
      continue;
    }
    await patch(entry);
    if (!(await stateDirectoryExists(directory, false))) throw new Error('Missing vendored shard at ' + path);
    if (!verify) {
      const saved = await ownedShard(root, location);
      if (!saved || saved.id !== id || saved.integrity !== entry.integrity || saved.patch !== entry.patch?.digest)
        throw new Error(
          'The installed shard at ' + path + ' differs from uapkg.lock. Run uapkg install before vendoring.',
        );
      if (saved.digest !== (await gitSnapshotIntegrity(directory))) changed(path);
    }
    for (const [key, hash] of Object.entries(await packageFiles(directory))) {
      files[path + '/' + key] = hash;
    }
  }

  if (options.mode === 'patch') {
    await writeShardBindings(root, consumers, nodes, options.indexing, options.warn, true);
  }
  const generated = await verifyVendorShardBindings(root, consumers, nodes);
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
  if (verify) {
    for (const key of new Set([...Object.keys(previous!.files), ...Object.keys(files)])) {
      if (previous!.files[key] !== files[key]) changed(key);
    }
    if (checksum !== previous!.checksum)
      throw new Error(
        'Project manifests or uapkg.lock differ from .uapkg/vendor.json. Run uapkg install to refresh the snapshot.',
      );
  } else {
    await publish(root, previous?.text, stableStringify({ ...data, checksum }, 2) + '\n');
  }
  if (verify && options.index) await generated.index(options.indexing, options.warn);
  const managedFiles = [...generated.files, ...Object.keys(files)];
  return {
    plugins: Object.keys(lock.packages).length,
    shards: Object.keys(nodes).length,
    files: [...required, ...managedFiles].sort(),
    byteExact: [...exact, ...managedFiles].sort(),
  };
}

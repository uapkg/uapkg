import { entryIdentityOf } from '#installer/core/FileIdentity.ts';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { sameExperiments, InstallPathSchema, PackageNameSchema, type InstallPath } from '@uapkg/common-schema';
import { InstallPathResolver } from '@uapkg/package-manifest';
import {
  defaultPluginInstallPath,
  PluginManifestSchema,
  type Dependency,
  type LockDependency,
  type Lockfile,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import { SemverSelectionPolicy } from '@uapkg/registry-core';
import { changedPluginEntries, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { containsPath, workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

export interface LocalPluginTarget {
  workspace: string;
  name: string;
  lockfile: Lockfile;
  installPath: InstallPath;
  expectedDescriptor?: string;
  upstream?: string;
  manifest?: Manifest;
  force?: boolean;
  /** Automatic installs may only recover the exact declared link, never replace a foreign symlink. */
  automatic?: boolean;
  /** Captured at plan time. Recheck under the switch lock before restoring a release. */
  restoreIdentity?: string;
}

export async function checkoutDescriptor(source: string) {
  return descriptorFromEntries(source, await readdir(source, { withFileTypes: true }));
}

function descriptorFromEntries(folder: string, children: Dirent[]) {
  const descriptors = children.filter((child) => child.name.toLowerCase().endsWith('.uplugin'));
  if (descriptors.length !== 1 || !descriptors[0]!.isFile()) {
    const found = descriptors.map((child) => child.name + (child.isFile() ? '' : ' (not a regular file)')).sort();
    throw new Error(
      `Expected one .uplugin file in ${folder}. Found ${found.join(', ') || 'none'}.\nUse the folder with exactly one regular .uplugin file at its top level.`,
    );
  }
  return descriptors[0]!.name.slice(0, -'.uplugin'.length);
}

export interface ReplacementPluginIdentity {
  name: string;
  descriptor: string;
  plainFiles?: OwnedFiles;
}

function manifestEntries(children: Dirent[]) {
  return children.filter((entry) => entry.name.toLowerCase() === 'uapkg.json');
}

async function declaredPackageName(path: string, manifests: Dirent[]): Promise<string | undefined> {
  const manifest = manifests[0];
  if (manifests.length !== 1 || manifest?.name !== 'uapkg.json' || !manifest.isFile()) return;
  const parsed = PluginManifestSchema.safeParse(JSON.parse(await readFile(join(path, manifest.name), 'utf8')));
  return parsed.success ? parsed.data.name : undefined;
}

export async function readPluginPackageName(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isDirectory()) return;
    return await declaredPackageName(path, manifestEntries(await readdir(path, { withFileTypes: true })));
  } catch {
    return undefined;
  }
}

/** A copied plugin can be recognized independently of its original directory identity. */
export async function matchesReplacementPlugin(path: string, expected: ReplacementPluginIdentity): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) return false;
    const children = await readdir(path, { withFileTypes: true });
    if (descriptorFromEntries(path, children).toLowerCase() !== expected.descriptor.toLowerCase()) return false;
    const manifests = manifestEntries(children);
    if (manifests.length) return (await declaredPackageName(path, manifests)) === expected.name;
    return !!expected.plainFiles && (await changedPluginEntries(path, expected.plainFiles, 'exact')).length === 0;
  } catch {
    return false;
  }
}

export function declaredLocalPath(name: string, manifest?: Manifest) {
  for (const bucket of [manifest?.dependencies, manifest?.peerDependencies]) {
    if (bucket && Object.hasOwn(bucket, name) && bucket[name]?.local) return bucket[name].local;
  }
}

/** Resolution records the winning selector. A more specific rule replaces the entire bare rule. */
export function activeOverride(manifest: Manifest | undefined, name: string, entry?: LockDependency) {
  const overrides = manifest?.kind === 'project' ? manifest.overrides : undefined;
  const key = entry?.override ?? name;
  return overrides && Object.hasOwn(overrides, key) ? overrides[key] : undefined;
}

export function pluginInstallPath(name: string, lockfile: Lockfile | null, manifest?: Manifest): InstallPath {
  const locked = lockfile && lockedPlugin(lockfile, name);
  if (locked?.local) {
    for (const folder of [declaredLocalPath(name, manifest), locked.local]) {
      if (!folder) continue;
      const path = posix.normalize(folder);
      if (path.startsWith('Plugins/') || (process.platform === 'win32' && /^Plugins\//i.test(path)))
        return InstallPathSchema.parse(path);
    }
  }
  return (
    InstallPathResolver.projectPathFor(manifest, name, locked?.override) ??
    locked?.git?.path ??
    defaultPluginInstallPath(name)
  );
}

export function lockedPlugin(lockfile: Lockfile, name: string) {
  if (!Object.hasOwn(lockfile.packages, name))
    throw new Error(`${name} is missing from uapkg.lock.\nRun "uapkg install" to update the lockfile.`);
  return lockfile.packages[PackageNameSchema.parse(name)];
}

// A temporary checkout can change edges without changing the pinned releases.
// Walk only the reachable graph, substituting all active links, including the
// proposed checkout before the link command has written the project's manifest.
async function checkLinkedCycles(target: LocalPluginTarget, proposed: Manifest) {
  const path: string[] = [];
  const done = new Set<string>();
  async function visit(name: string): Promise<void> {
    if (done.has(name)) return;
    const start = path.indexOf(name);
    if (start >= 0) {
      throw new Error(
        'Circular plugin dependency through a development link: ' +
          [...path.slice(start), name].join(' → ') +
          '. Remove the cycle or unlink the checkout.',
      );
    }
    path.push(name);
    const entry = lockedPlugin(target.lockfile, name);
    let current = name === target.name ? proposed : undefined;
    const link = activeOverride(target.manifest, name, entry)?.link;
    if (!current && link) {
      const file = resolve(target.workspace, link, 'uapkg.json');
      const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' || !entry.git?.plain) throw error;
      });
      if (stat) {
        if (!stat.isFile()) throw new Error('Expected a regular plugin manifest in ' + link);
        current = PluginManifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      }
    }
    const children = current
      ? new Set([...Object.keys(current.dependencies ?? {}), ...Object.keys(current.peerDependencies ?? {})])
      : Object.keys(entry.dependencies ?? {});
    for (const child of children) {
      if (!Object.hasOwn(entry.shards ?? {}, child) && Object.hasOwn(target.lockfile.packages, child))
        await visit(child);
    }
    path.pop();
    done.add(name);
  }
  await visit(target.name);
}

export async function identifyCheckout(target: LocalPluginTarget, checkout: string) {
  const { workspace, name, lockfile, installPath } = target;
  const entry = lockedPlugin(lockfile, name);
  if (entry.local) throw new Error(`Cannot link local dependency ${name}. Edit its local: path in uapkg.json instead.`);
  const game = await realpath(workspace);
  const requested = resolve(workspace, checkout);
  const source = await realpath(requested).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    const folder = relative(resolve(workspace), requested).split(sep).join('/') || '.';
    throw new Error(
      `No plugin folder found at "${folder}" for ${name}.\nUse the folder containing the plugin's .uplugin file.`,
      { cause: error },
    );
  });
  const portable = relative(game, source);
  const local = portable.split(sep).join('/') || '.';
  if (isAbsolute(portable)) throw new Error(`The plugin folder "${source}" must be on the same drive as the project.`);
  const entryPath = await workspaceInstallEntry(workspace, installPath);
  const destination = resolve(game, relative(resolve(workspace), entryPath));
  if (
    containsPath(source, destination) ||
    containsPath(destination, source) ||
    containsPath(join(game, '.uapkg'), source)
  ) {
    throw new Error(`The plugin folder "${source}" overlaps ${installPath} or .uapkg.\nUse a separate plugin folder.`);
  }
  const children = await readdir(source, { withFileTypes: true });
  const descriptor = descriptorFromEntries(local, children);
  if (lockfile.shards && descriptor.toLowerCase() === 'uapkgshardrules') {
    throw new Error('UapkgShardRules.uplugin is reserved for the project shard build rules.');
  }
  const expected = target.expectedDescriptor ?? entry.git?.descriptor;
  if (expected && expected.toLowerCase() !== descriptor.toLowerCase()) {
    throw new Error(
      `${local} contains ${descriptor}.uplugin.\nUse the folder containing ${expected}.uplugin for the version of ${name} in uapkg.lock.`,
    );
  }
  const config = children.find((item) => item.name === 'uapkg.json');
  if (!config) {
    if (!entry.git?.plain)
      throw new Error(`No uapkg.json in ${local}.\nUse the folder whose uapkg.json has "name": "${name}".`);
  } else {
    if (!config.isFile()) throw new Error('Expected a regular plugin manifest in ' + source);
    const manifest = PluginManifestSchema.parse(JSON.parse(await readFile(join(source, config.name), 'utf8')));
    if (manifest.name !== name)
      throw new Error(
        `The name field in ${local}/uapkg.json is "${manifest.name}".\nUse the folder whose uapkg.json has "name": "${name}".`,
      );
    const policy = new SemverSelectionPolicy();
    for (const bucket of [manifest.dependencies, manifest.peerDependencies]) {
      for (const [dependency, requirement] of Object.entries(bucket ?? {})) {
        if (Object.hasOwn(entry.shards ?? {}, dependency)) {
          if (bucket === manifest.peerDependencies)
            throw new Error('Plugin peer ' + dependency + ' in ' + local + ' resolves to a shard.');
          continue;
        }
        const child = Object.hasOwn(lockfile.packages, dependency) ? lockedPlugin(lockfile, dependency) : undefined;
        const override = activeOverride(target.manifest, dependency, child);
        if (
          !child ||
          !(await sameRequirement(
            game,
            source,
            child,
            requirement,
            entry.registry,
            override,
            policy,
            bucket === manifest.peerDependencies,
          ))
        ) {
          throw new Error(
            `The plugin in "${local}" requires a version or source of ${dependency} that is missing from uapkg.lock.\nUpdate the project dependencies before linking ${name}, or declare it using local: to resolve the checkout's own dependencies.`,
          );
        }
      }
    }
    await checkLinkedCycles(target, manifest);
    await checkPluginShards(game, source, manifest, entry, lockfile, target.manifest);
  }
  return { source, local, descriptor, destination: entryPath };
}

/** Shards are resolved per consumer. A matching version elsewhere in the project cannot satisfy this edge. */
export async function checkPluginShards(
  workspace: string,
  source: string,
  manifest: Manifest,
  entry: LockDependency,
  lock: Lockfile,
  project?: Manifest,
) {
  const policy = new SemverSelectionPolicy();
  if (!sameExperiments(manifest, entry))
    throw new Error(
      'Experimental requirements for ' +
        manifest.name +
        ' differ from uapkg.lock. Match the resolved opt-ins or declare the checkout with local: and run uapkg install.',
    );
  for (const [name, requirement] of Object.entries(manifest.dependencies ?? {})) {
    if (manifest.kind !== 'shard' && !Object.hasOwn(entry.shards ?? {}, name)) continue;
    const id = entry.shards?.[PackageNameSchema.parse(name)];
    const shard = id && lock.shards?.[id];
    if (
      !shard ||
      shard.name !== name ||
      !!shard.local !== !!requirement.local ||
      !(await sameRequirement(
        workspace,
        source,
        shard,
        requirement,
        entry.registry,
        activeOverride(project, name, shard),
        policy,
      ))
    ) {
      throw new Error(
        `The shard ${name} required by ${manifest.name} is missing or incompatible in uapkg.lock. Update the upstream plugin and run "uapkg install", or use local: for ${manifest.name} to resolve its own shards.`,
      );
    }
  }
}

async function sameRequirement(
  workspace: string,
  checkout: string,
  child: LockDependency,
  requirement: Dependency,
  parentRegistry: string,
  override: ReturnType<typeof activeOverride>,
  policy: SemverSelectionPolicy,
  peer = false,
) {
  if (requirement.local) {
    if (!child.local || override?.git) return false;
    const requested = await realpath(resolve(checkout, requirement.local)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    return !!requested && relative(resolve(workspace, child.local), requested) === '';
  }
  const effective = override && !override.linkOnly ? override : requirement;
  if (peer && effective === requirement && !requirement.registry && !requirement.git) {
    return !child.git?.plain && policy.matches(child.version, requirement.version);
  }
  const source = effective.git ? effective : undefined;
  if (source) {
    if (
      !child.git ||
      child.git.url !== source.git ||
      child.git.subdirectory !== source.subdirectory ||
      (source.commit && child.git.commit.toLowerCase() !== source.commit.toLowerCase()) ||
      (source.branch && child.git.branch !== source.branch && !child.gitSelectors?.includes('branch:' + source.branch))
    )
      return false;
    return true;
  }
  return (
    !child.git &&
    child.registry === (effective.registry ?? requirement.registry ?? parentRegistry) &&
    policy.matches(child.version, effective.version)
  );
}

export async function entryIdentity(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return entryIdentityOf(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

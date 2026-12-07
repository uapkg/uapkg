import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { InstallPathSchema, PackageNameSchema, type InstallPath } from '@uapkg/common-schema';
import { PluginManifestSchema, type Dependency, type Lockfile, type Manifest } from '@uapkg/package-manifest-schema';
import { SemverSelectionPolicy } from '@uapkg/registry-core';
import { changedPluginEntries, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

export interface LocalPluginTarget {
  workspace: string;
  name: string;
  lockfile: Lockfile;
  installPath: InstallPath;
  expectedDescriptor?: string;
  upstream?: string;
  manifest?: Manifest;
  force?: boolean;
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

export function pluginInstallPath(name: string, lockfile: Lockfile | null, manifest?: Manifest): InstallPath {
  const locked = lockfile && lockedPlugin(lockfile, name);
  const declarations =
    manifest?.kind === 'project'
      ? [manifest.overrides, manifest.dependencies, manifest.devDependencies, manifest.peerDependencies]
      : [];
  for (const bucket of declarations) {
    if (bucket && Object.hasOwn(bucket, name) && bucket[name]?.path) return bucket[name].path;
  }
  return locked?.git?.path ?? InstallPathSchema.parse('Plugins/' + name);
}

export function lockedPlugin(lockfile: Lockfile, name: string) {
  if (!Object.hasOwn(lockfile.packages, name))
    throw new Error(`${name} is missing from uapkg.lock.\nRun "uapkg install" to update the lockfile.`);
  return lockfile.packages[PackageNameSchema.parse(name)];
}

export function containsPath(root: string, other: string) {
  const path = relative(root, other);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

export async function identifyCheckout(target: LocalPluginTarget, checkout: string) {
  const { workspace, name, lockfile, installPath } = target;
  const entry = lockedPlugin(lockfile, name);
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
        const child = Object.hasOwn(lockfile.packages, dependency) ? lockedPlugin(lockfile, dependency) : undefined;
        const overrides = target.manifest?.kind === 'project' ? target.manifest.overrides : undefined;
        const override = overrides && Object.hasOwn(overrides, dependency) ? overrides[dependency] : undefined;
        if (!child || !sameRequirement(child, requirement, entry.registry, override, policy)) {
          throw new Error(
            `The plugin in "${local}" requires a version or source of ${dependency} that is missing from uapkg.lock.\nUpdate the project dependencies to include it before linking ${name}.`,
          );
        }
      }
    }
  }
  return { source, local, descriptor, destination: entryPath };
}

function sameRequirement(
  child: ReturnType<typeof lockedPlugin>,
  requirement: Dependency,
  parentRegistry: string,
  override: Dependency | undefined,
  policy: SemverSelectionPolicy,
) {
  const source = override?.git ? override : requirement.git ? requirement : undefined;
  if (source) {
    if (
      !child.git ||
      child.git.url !== source.git ||
      child.git.subdirectory !== source.subdirectory ||
      (source.commit && child.git.commit.toLowerCase() !== source.commit.toLowerCase()) ||
      (source.branch && child.git.branch !== source.branch)
    )
      return false;
    return !!requirement.git || (!child.git.plain && policy.matches(child.version, requirement.version));
  }
  return (
    !child.git &&
    child.registry === (requirement.registry ?? parentRegistry) &&
    policy.matches(child.version, requirement.version)
  );
}

export async function entryIdentity(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

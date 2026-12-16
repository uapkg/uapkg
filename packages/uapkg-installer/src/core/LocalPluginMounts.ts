import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { projectStateDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import {
  InstallPathSchema,
  PackageNameSchema,
  PackageVersionSchema,
  type InstallPath,
  type PackageName,
} from '@uapkg/common-schema';
import type { readLocalPackage } from '@uapkg/package-manifest';
import type { LockDependency } from '@uapkg/package-manifest-schema';
import { createDirectoryLink, directoryLinkTarget } from '#installer/core/DirectoryLink.ts';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import type { InstalledLocation } from '#installer/core/VerifiedReleaseStore.ts';
import { containsPath, workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

export interface LocalPlugin {
  source: string;
  descriptor: string;
  installedPath: string;
  mount: boolean;
  current: boolean;
  recoverIdentity?: string;
}

/** A receipt grants ownership of exactly one directory entry, never its target. */
export interface LocalMount extends InstalledLocation {
  name: PackageName;
  local: string;
  identity: string;
}

async function mountDirectory(workspace: string, create: boolean) {
  const dir = join(await projectStateDirectory(workspace, create ? 'write' : 'read'), 'mounts');
  await stateDirectoryExists(dir, create);
  return dir;
}

function receiptName(name: string) {
  return sha256(name) + '.json';
}

/** A missing mount can be recreated or forgotten, even if the original checkout moved. */
async function ownedMount(workspace: string, receipt: LocalMount) {
  const path = await workspaceInstallEntry(workspace, receipt.path);
  const id = await entryIdentity(path);
  if (!id) return;
  if (id === receipt.identity && (await lstat(path)).isSymbolicLink()) {
    const target = await directoryLinkTarget(path);
    if (relative(resolve(await realpath(workspace), receipt.local), target) === '') return path;
  }
  throw new Error(
    `The mount for ${receipt.name} at "${path}" has been replaced. Move this entry before retrying. Its contents were preserved.`,
  );
}

/** Discover only our own receipts. Deferred removals survive a successful lockfile write. */
export async function localMounts(workspace: string) {
  const directory = await mountDirectory(workspace, false);
  const result = new Map<PackageName, LocalMount>();
  const files = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    if (!file.isFile()) throw new Error('Expected a regular plugin mount receipt: ' + file.name);
    const value = JSON.parse(await readFile(join(directory, file.name), 'utf8'));
    const name = PackageNameSchema.parse(value.name);
    if (file.name !== receiptName(name) || typeof value.local !== 'string' || typeof value.identity !== 'string') {
      throw new Error('Invalid plugin mount receipt: ' + file.name);
    }
    const receipt = {
      name,
      version: PackageVersionSchema.parse(value.version),
      path: InstallPathSchema.parse(value.path),
      local: value.local,
      identity: value.identity,
    };
    await ownedMount(workspace, receipt);
    result.set(name, receipt);
  }
  return result;
}

/** Read declared roots once. No recursive scan of project or engine plugins. */
export async function pluginSearchRoots(workspace: string, portable = false) {
  if (portable) workspace = await realpath(workspace);
  const roots = [resolve(workspace, 'Plugins')];
  const files = (await readdir(workspace, { withFileTypes: true })).filter(
    (file) => file.isFile() && /\.uproject$/i.test(file.name),
  );
  if (files.length === 1) {
    const text = await readFile(join(workspace, files[0]!.name), 'utf8');
    const additional: unknown = JSON.parse(text.replace(/^\uFEFF/, '')).AdditionalPluginDirectories;
    if (Array.isArray(additional))
      for (const dir of additional) {
        if (typeof dir !== 'string' || !dir.trim()) continue;
        const path = resolve(workspace, dir);
        if (portable && (isAbsolute(dir) || !containsPath(workspace, path))) continue;
        roots.push(path);
      }
  }
  // Use lexical paths for portable checkouts. A directory alias cannot make a plugin discoverable on another machine.
  if (portable) return roots;
  return Promise.all(
    roots.map((path) =>
      realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return path;
      }),
    ),
  );
}

export async function inspectLocalPlugin(
  workspace: string,
  path: InstallPath,
  entry: LockDependency,
  pkg: Awaited<ReturnType<typeof readLocalPackage>>,
  roots: string[],
  previous?: LocalMount,
  declared?: string,
  mountIfNeeded = true,
): Promise<LocalPlugin> {
  const { manifest, descriptor, local, integrity } = pkg;
  if (
    !descriptor ||
    entry.git ||
    entry.patch ||
    entry.local !== local ||
    entry.version !== manifest.version ||
    entry.integrity !== integrity
  ) {
    throw new Error(
      `Local plugin ${manifest.name} at "${local}" does not match uapkg.lock. Run "uapkg install" to refresh its metadata.`,
    );
  }
  const source = await realpath(resolve(workspace, local));
  const name = descriptor.replace(/\.uplugin$/i, '');
  // A user-owned symlink already under Plugins is visible without a second mount.
  const alias = declared && resolve(await realpath(workspace), declared);
  for (const root of roots) {
    const installedPath = alias && containsPath(root, alias) ? alias : source;
    if (!containsPath(root, installedPath)) continue;
    if (relative(installedPath, source) && relative(await realpath(installedPath), source))
      throw new Error('Local plugin changed during inspection: ' + installedPath);
    // Unreal stops descending at a plugin descriptor. Looking at just the ancestors avoids a full scan.
    for (
      let parent = dirname(installedPath);
      relative(root, parent) && containsPath(root, parent);
      parent = dirname(parent)
    ) {
      if ((await readdir(parent)).some((file) => /\.uplugin$/i.test(file))) {
        throw new Error(`Local plugin "${local}" is nested inside another Unreal plugin at "${parent}".`);
      }
      if (dirname(parent) === parent) break;
    }
    return { source, descriptor: name, installedPath, mount: false, current: !previous };
  }
  // Optional workspace members outside Unreal's search paths stay in place until explicitly consumed.
  if (!mountIfNeeded) return { source, descriptor: name, installedPath: source, mount: false, current: !previous };
  const destination = await workspaceInstallEntry(workspace, path);
  const exists = await entryIdentity(destination);
  // Only the declared destination of a verified external checkout is eligible. A visible
  // developer-owned alias has already returned above and never acquires a receipt.
  if (
    exists &&
    !previous &&
    (await lstat(destination)).isSymbolicLink() &&
    !relative(await directoryLinkTarget(destination), source) &&
    !relative(await realpath(destination), source) &&
    (await entryIdentity(destination)) === exists
  ) {
    return {
      source,
      descriptor: name,
      installedPath: destination,
      mount: true,
      current: true,
      recoverIdentity: exists,
    };
  }
  if (
    exists &&
    (!previous || relative(destination, resolve(workspace, previous.path)) !== '' || exists !== previous.identity)
  ) {
    throw new Error(
      `The local plugin mount at "${destination}" is occupied. Move it or choose a different install path.`,
    );
  }
  return {
    source,
    descriptor: name,
    installedPath: destination,
    mount: true,
    current: !!exists && previous?.local === local,
  };
}

export async function removeMount(workspace: string, receipt: LocalMount) {
  const path = await ownedMount(workspace, receipt);
  if (path) await unlink(path);
  await unlink(join(await mountDirectory(workspace, false), receiptName(receipt.name)));
}

/** Called while holding the same per-package lock used by managed installs and development links. */
export async function activateLocalPlugin(
  workspace: string,
  name: PackageName,
  path: InstallPath,
  entry: LockDependency,
  plugin: LocalPlugin,
  previous?: LocalMount,
) {
  if (plugin.current && !plugin.recoverIdentity) {
    if (previous && !(await ownedMount(workspace, previous)))
      throw new Error('Plugin mount disappeared: ' + previous.path);
    return;
  }
  if (previous) await removeMount(workspace, previous);
  if (!plugin.mount) return;
  const directory = await mountDirectory(workspace, true);
  const destination = await workspaceInstallEntry(workspace, path);
  await mkdir(dirname(destination), { recursive: true });
  await workspaceInstallEntry(workspace, path);
  if (!plugin.recoverIdentity) await createDirectoryLink(plugin.source, destination);
  const identity = await entryIdentity(destination);
  if (!identity) throw new Error('Plugin mount disappeared: ' + destination);
  if (
    plugin.recoverIdentity &&
    (plugin.recoverIdentity !== identity || relative(await realpath(destination), plugin.source))
  )
    throw new Error('The local plugin mount changed during receipt recovery: ' + destination);
  const receipt: LocalMount = { name, local: entry.local!, version: entry.version, path, identity };
  const file = join(directory, receiptName(name));
  const temp = file + '.' + randomUUID();
  try {
    if (!(await ownedMount(workspace, receipt))) throw new Error('Plugin mount disappeared: ' + destination);
    await writeFile(temp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    // Recovery owns no newly created entry. A failed receipt write must leave the original link alone.
    if (!plugin.recoverIdentity) {
      const created = await ownedMount(workspace, receipt);
      if (created) await unlink(created);
    }
    throw error;
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

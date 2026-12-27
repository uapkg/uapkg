import { entryIdentityOf } from '#installer/core/FileIdentity.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { createHash, randomUUID } from 'node:crypto';
import { cp, copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createTemporaryDirectory,
  installedReceiptPath,
  projectStateDirectory,
  resolveActiveUapkgProfileRoot,
  stateDirectoryExists,
} from '@uapkg/common';
import {
  InstallPathSchema,
  PackageNameSchema,
  PackageVersionSchema,
  type PackageName,
  type PackageVersion,
  type InstallPath,
} from '@uapkg/common-schema';
import { acquireGitSource, gitSnapshotIntegrity } from '@uapkg/package-manifest';
import {
  archiveDigest,
  cachedArchiveMatches,
  cachedArchiveStat,
  keepVerifiedArchive,
} from '#installer/core/ArchiveCache.ts';
import {
  changedPluginEntries,
  isOwnedFiles,
  packageFiles,
  type OwnedFiles,
} from '#installer/core/ManagedPluginTree.ts';
import { workspaceInstallEntry, workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { isNewGeneratedFile } from '#installer/patch/CapturePluginPatch.ts';
import type { LockDependency } from '@uapkg/package-manifest-schema';
import { extract } from 'tar';
import type { VerifiedRelease } from '#installer/contracts/InstallerTypes.ts';

export { ArchiveCacheError, cachedArchiveStat } from '#installer/core/ArchiveCache.ts';
export { installedReceiptPath };

async function physicalLocation(workspace: string, target: string, expectedIdentity?: string): Promise<string> {
  const info = await lstat(target, { bigint: true });
  if (!info.isDirectory()) throw new Error('Installed package path is no longer a regular directory: ' + target);
  if (expectedIdentity && entryIdentityOf(info) !== expectedIdentity)
    throw new Error(`The plugin folder at "${target}" changed during the switch. Retry the command.`);
  const location = await realpath(target);
  const inside = relative(await realpath(workspace), location);
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new Error('Installed package path is outside the workspace: ' + location);
  }
  return JSON.stringify([location, String(info.dev), String(info.ino), String(info.birthtimeNs)]);
}

/** Package code never needs to read or write a receipt. All paths are derived from the current resolution. */
export interface InstalledLocation {
  version: PackageVersion;
  path: InstallPath;
  /** Only a mount may be retired for this source. */
  local?: string;
}

function relativeInstallPath(workspace: string, name: string, destination: unknown): InstallPath {
  if (typeof destination !== 'string' || !isAbsolute(destination))
    throw new Error('Invalid receipt destination for ' + name);
  return InstallPathSchema.parse(relative(resolve(workspace), destination).split(sep).join('/'));
}

/** A path edit in the manifest does not move an existing installation. Never follow the receipt outside the project. */
export async function patchRemovalInstallPath(
  workspace: string,
  name: string,
  configured: InstallPath,
): Promise<InstallPath> {
  const receipt = installedReceiptPath(workspace, name);
  await projectStateDirectory(workspace, 'read');
  if (!(await stateDirectoryExists(dirname(receipt), false))) return configured;
  try {
    if (!(await lstat(receipt)).isFile()) throw new Error('Expected a regular installation receipt for ' + name);
    const saved = JSON.parse(await readFile(receipt, 'utf8'));
    if (saved.packageName !== name) throw new Error('Invalid installed receipt for ' + name);
    const recorded = relativeInstallPath(workspace, name, saved.installedPath);
    if (recorded !== configured) await lstat(await workspaceInstallEntry(workspace, recorded));
    return recorded;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return configured;
  }
}

/** Read the local receipt without consulting a registry, Git or the archive cache. */
async function installedReceipt(workspace: string, name: string, installPath: InstallPath, entry: LockDependency) {
  const path = installedReceiptPath(workspace, name);
  try {
    await projectStateDirectory(workspace, 'read');
    if (!(await stateDirectoryExists(dirname(path), false)) || !(await lstat(path)).isFile()) return;
    const saved = JSON.parse(await readFile(path, 'utf8'));
    const target = resolve(workspace, installPath);
    if (
      saved?.packageName === name &&
      saved.installedPath === target &&
      saved.integrity === entry.integrity &&
      saved.patch?.digest === entry.patch?.digest &&
      saved.physicalLocation === (await physicalLocation(workspace, target))
    )
      return saved as VerifiedRelease & { files: unknown };
  } catch {
    return;
  }
}

export async function installedWithPatch(
  workspace: string,
  name: string,
  installPath: InstallPath,
  entry: LockDependency,
) {
  return !!entry.patch && !!(await installedReceipt(workspace, name, installPath, entry));
}

function matchesLockedSource(saved: VerifiedRelease & { files: unknown }, locked: LockDependency) {
  return (
    saved.version === locked.version &&
    saved.integrity === locked.integrity &&
    saved.registry === locked.registry &&
    saved.git?.url === locked.git?.url &&
    saved.git?.subdirectory === locked.git?.subdirectory &&
    saved.git?.commit === locked.git?.commit &&
    saved.patch?.digest === locked.patch?.digest &&
    isOwnedFiles(saved.files)
  );
}

const activationId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export async function hasPluginReceipt(
  workspace: string,
  name: string,
  installPath: InstallPath,
  entry: LockDependency,
) {
  const saved = await installedReceipt(workspace, name, installPath, entry);
  return (
    !!saved &&
    matchesLockedSource(saved, entry) &&
    typeof saved.activationId === 'string' &&
    activationId.test(saved.activationId) &&
    /^[a-f0-9]{64}$/.test(saved.registryId)
  );
}

export class VerifiedReleaseStore {
  /** A damaged or replaced receipt is not a missing receipt. Keep its original ownership checks. */
  async missingReceipt(workspace: string, release: VerifiedRelease): Promise<string | undefined> {
    const path = installedReceiptPath(workspace, release.packageName);
    await projectStateDirectory(workspace, 'read');
    if (await stateDirectoryExists(dirname(path), false)) {
      try {
        if (!(await lstat(path)).isFile()) throw new Error('Expected a regular installation receipt: ' + path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return physicalLocation(workspace, release.installedPath);
  }

  /** Reconstruct the inventory from the verified, patched snapshot only. Never own local build output. */
  async verifyRecovery(workspace: string, release: VerifiedRelease, snapshot: string, expected: string) {
    const path = relativeInstallPath(workspace, release.packageName, release.installedPath);
    const target = await workspaceInstallPath(workspace, path);
    if ((await physicalLocation(workspace, target)) !== expected)
      throw new Error('The installed plugin directory has been replaced.');
    const files = await packageFiles(snapshot);
    const conflicts = (await changedPluginEntries(target, files, 'recover')).filter(
      ({ path, kind }) =>
        kind === 'other' || path.split('/').includes('.uapkg') || !isNewGeneratedFile(path, Object.hasOwn(files, path)),
    );
    if (conflicts.length)
      throw new Error('Files differ from the locked plugin: ' + conflicts.map(({ path }) => path).join(', '));
    await workspaceInstallPath(workspace, path);
    return files;
  }

  async recover(workspace: string, release: VerifiedRelease, snapshot: string, expected: string) {
    await this.record(workspace, release, await this.verifyRecovery(workspace, release, snapshot, expected), expected);
  }

  /** Receipts survive the lockfile changing before a failed or deferred removal can finish. */
  async orphaned(workspace: string, lockedNames: readonly string[]): Promise<Map<PackageName, InstalledLocation>> {
    const installed = new Map<PackageName, InstalledLocation>();
    const dir = join(workspace, '.uapkg', 'state', 'installed');
    const current = new Set(lockedNames.map((name) => basename(installedReceiptPath(workspace, name))));
    let files;
    try {
      files = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return installed;
      throw error;
    }
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file.name) || current.has(file.name)) continue;
      if (!file.isFile()) throw new Error('Unexpected installed receipt entry: ' + file.name);
      const saved = JSON.parse(await readFile(join(dir, file.name), 'utf8'));
      const name = PackageNameSchema.parse(saved.packageName);
      const version = PackageVersionSchema.parse(saved.version);
      if (basename(installedReceiptPath(workspace, name)) !== file.name)
        throw new Error('Invalid installed receipt for ' + name);
      const path = relativeInstallPath(workspace, name, saved.installedPath);
      installed.set(name, { version, path });
    }
    return installed;
  }

  async canRemove(
    workspace: string,
    name: PackageName,
    installPath: string,
    expectedIdentity?: string,
  ): Promise<boolean> {
    const target = resolve(workspace, installPath);
    let location: string;
    try {
      location = await physicalLocation(workspace, target, expectedIdentity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const receipt = JSON.parse(await readFile(installedReceiptPath(workspace, name), 'utf8'));
    if (receipt.packageName !== name || receipt.installedPath !== target || receipt.physicalLocation !== location) {
      throw new Error(
        'The directory at ' +
          target +
          ' is not the installation recorded for this workspace. Its contents were preserved.',
      );
    }
    return true;
  }
  release(
    workspace: string,
    name: string,
    item: LockDependency,
    registryId: string | undefined,
    installPath: string,
  ): VerifiedRelease {
    if (item.local) throw new Error('Cannot create a managed release for local dependency ' + name);
    if (item.git)
      registryId = createHash('sha256')
        .update(JSON.stringify(['git', item.git.url, item.git.subdirectory ?? '', item.git.commit]))
        .digest('hex');
    if (!/^sha256:[a-f0-9]{64}$/.test(item.integrity) || !registryId || !/^[a-f0-9]{64}$/.test(registryId)) {
      throw new Error('Invalid source identity or archive integrity for ' + name);
    }
    return {
      activationId: randomUUID(),
      ...(item.git ? { git: item.git } : {}),
      ...(item.patch ? { patch: item.patch } : {}),
      packageName: name,
      registry: item.registry,
      registryId,
      version: item.version,
      integrity: item.integrity,
      installedPath: resolve(workspace, installPath),
      archivePath: join(
        resolveActiveUapkgProfileRoot(),
        'cache',
        'verified-packages',
        item.integrity.slice(7) + '.tgz',
      ),
      dependencies: Object.keys(item.dependencies ?? {}).sort(),
    };
  }

  async retained(workspace: string, release: VerifiedRelease): Promise<VerifiedRelease | undefined> {
    try {
      const saved = JSON.parse(await readFile(installedReceiptPath(workspace, release.packageName), 'utf8'));
      if (
        saved.registryId === release.registryId &&
        saved.registry === release.registry &&
        saved.version === release.version &&
        saved.integrity === release.integrity &&
        saved.patch?.digest === release.patch?.digest &&
        saved.packageName === release.packageName &&
        saved.installedPath === release.installedPath &&
        saved.physicalLocation === (await physicalLocation(workspace, release.installedPath)) &&
        typeof saved.activationId === 'string' &&
        activationId.test(saved.activationId) &&
        (release.git ? await this.gitSource(release).then(() => true) : await cachedArchiveMatches(release))
      )
        return { ...release, activationId: saved.activationId };
    } catch {
      return undefined;
    }
  }

  keepArchive(release: VerifiedRelease, downloaded: string): Promise<void> {
    return keepVerifiedArchive(release, downloaded);
  }

  /** Compare a loose plain plugin copy with the file hashes saved for this Git installation. */
  async recordedPlainFiles(
    workspace: string,
    name: string,
    installPath: string,
    source: NonNullable<LockDependency['git']>,
  ): Promise<OwnedFiles | undefined> {
    if (!source.plain) return;
    const path = installedReceiptPath(workspace, name);
    try {
      await projectStateDirectory(workspace, 'read');
      if (!(await stateDirectoryExists(dirname(path), false)) || !(await lstat(path)).isFile()) return;
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (
        saved?.packageName === name &&
        saved.installedPath === resolve(workspace, installPath) &&
        saved.git?.plain === true &&
        saved.git.url === source.url &&
        saved.git.commit === source.commit &&
        saved.git.subdirectory === source.subdirectory &&
        isOwnedFiles(saved.files)
      )
        return saved.files;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async ownedFiles(workspace: string, name: string, installPath: string, locked?: LockDependency): Promise<OwnedFiles> {
    const target = resolve(workspace, installPath);
    let saved;
    try {
      saved = JSON.parse(await readFile(installedReceiptPath(workspace, name), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // An unowned Unreal plugin may contain another developer's work.
      const entries = await readdir(target).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return [];
        throw e;
      });
      if (entries.some((path) => path.toLowerCase().endsWith('.uplugin') || path === 'uapkg.json'))
        throw new Error('Existing plugin at ' + target + ' has no installation receipt. Move it before installing.');
      return Object.create(null);
    }
    if (locked && !matchesLockedSource(saved, locked))
      throw new Error(
        'The installed copy of ' + name + ' differs from uapkg.lock. Run uapkg install before vendoring.',
      );
    if (
      saved.installedPath !== target &&
      (await lstat(saved.installedPath).then(
        () => true,
        (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? false : Promise.reject(err)),
      ))
    )
      throw new Error(
        'Remove the existing installation at ' + saved.installedPath + ' before changing its destination',
      );
    const exists = await lstat(target).then(
      () => true,
      (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? false : Promise.reject(err)),
    );
    if (!exists) return Object.create(null);
    if (
      saved.packageName !== name ||
      saved.installedPath !== target ||
      saved.physicalLocation !== (await physicalLocation(workspace, target))
    )
      throw new Error('The installed plugin directory has been replaced: ' + target);
    if (saved.files && typeof saved.files === 'object' && !Array.isArray(saved.files)) return saved.files;
    if (!/^sha256:[0-9a-f]{64}$/.test(saved.integrity) || saved.git)
      throw new Error('Missing installed file inventory for ' + name);
    const archivePath = join(
      resolveActiveUapkgProfileRoot(),
      'cache',
      'verified-packages',
      saved.integrity.slice(7) + '.tgz',
    );
    return this.withSnapshot({ ...saved, archivePath }, packageFiles);
  }

  private gitSource(release: VerifiedRelease) {
    const git = release.git!;
    return acquireGitSource(
      { url: git.url, commit: git.commit, subdirectory: git.subdirectory },
      { expectedIntegrity: release.integrity },
    );
  }

  async record(workspace: string, release: VerifiedRelease, files: OwnedFiles, recovering?: string): Promise<void> {
    await projectStateDirectory(workspace, 'write');
    const path = installedReceiptPath(workspace, release.packageName);
    const tmp = currentInstall(workspace)?.stage() ?? path + '.' + randomUUID();
    await stateDirectoryExists(dirname(path), true);
    try {
      const physical = await physicalLocation(workspace, release.installedPath);
      if (recovering && physical !== recovering) throw new Error('The installed plugin directory has been replaced.');
      const contents = JSON.stringify({ ...release, files, physicalLocation: physical });
      await currentInstall(workspace)?.saveState(path, contents);
      await writeFile(tmp, contents, { mode: 0o600 });
      if (recovering) await link(tmp, path);
      else await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async forget(workspace: string, name: string): Promise<void> {
    const path = installedReceiptPath(workspace, name);
    await projectStateDirectory(workspace, 'backfill');
    if (await stateDirectoryExists(dirname(path), false)) {
      await currentInstall(workspace)?.saveState(path, null);
      await rm(path, { force: true });
    }
  }

  /** Copy first, then validate and extract those exact bytes into a fresh private directory. */
  async withSnapshot<T>(release: VerifiedRelease, use: (root: string) => Promise<T>): Promise<T> {
    const temp = await createTemporaryDirectory(join(tmpdir(), 'uapkg-verified-'));
    try {
      if (release.git) {
        const snapshot = await this.gitSource(release);
        const root = join(temp, 'package');
        await cp(snapshot.snapshotDir, root, { recursive: true });
        if ((await gitSnapshotIntegrity(root)) !== release.integrity)
          throw new Error('Git snapshot changed for ' + release.packageName);
        return await use(root);
      }
      const archive = join(temp, 'release.tgz');
      await cachedArchiveStat(release);
      await copyFile(release.archivePath, archive);
      if ((await archiveDigest(archive)) !== release.integrity)
        throw new Error('Verified archive changed for ' + release.packageName);
      const root = join(temp, 'package');
      await mkdir(root);
      let invalid: string | undefined;
      let prefix: string | undefined;
      await extract({
        file: archive,
        cwd: root,
        strip: 1,
        strict: true,
        chmod: false,
        filter: (file, entry) => {
          const segments = file.replace(/\/$/, '').split('/');
          const [top] = segments;
          prefix ??= top;
          if (
            top !== prefix ||
            segments.some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)) ||
            !('type' in entry) ||
            (entry.type !== 'Directory' && entry.type !== 'File') ||
            (segments.length === 1 && entry.type !== 'Directory')
          ) {
            invalid = file;
            return false;
          }
          return true;
        },
      });
      if (invalid !== undefined) throw new Error('Unsupported entry in verified package snapshot: ' + invalid);
      return await use(root);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

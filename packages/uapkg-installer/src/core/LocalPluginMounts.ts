import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  projectPreservedDirectory,
  projectTransactionsDirectory,
  projectStateDirectory,
  sha256,
  stateDirectoryExists,
} from '@uapkg/common';
import {
  InstallPathSchema,
  PackageNameSchema,
  PackageVersionSchema,
  type InstallPath,
  type PackageName,
} from '@uapkg/common-schema';
import type { readLocalPackage } from '@uapkg/package-manifest';
import type { LockDependency } from '@uapkg/package-manifest-schema';
import {
  readIsolated,
  detachIsolatedLinks,
  verifyIsolatedLinks,
  stageIsolated,
  hasIsolatedExtras,
  reconcileIsolated,
  pendingMountRefreshes,
  recoverIsolated,
} from '#installer/core/IsolatedPlugin.ts';
import { assertNoProtectedProjectData, withPluginLock } from '#installer/core/LocalPluginLinks.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { pluginMountInputs } from '#installer/core/PluginMountInputs.ts';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import { VerifiedReleaseStore, type InstalledLocation } from '#installer/core/VerifiedReleaseStore.ts';
import { containsPath, workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

export interface LocalPlugin {
  source: string;
  descriptor: string;
  installedPath: string;
  mount: boolean;
  current: boolean;
  recoverIdentity?: string;
  needsSync?: boolean;
  release?: { path: InstallPath; identity: string };
}

/** The project receipt identifies the root. Its marker inventories individual owned children. */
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
  const mount = await readIsolated(path);
  if (
    mount?.kind === 'local' &&
    mount.name === receipt.name &&
    id === receipt.identity &&
    !relative(resolve(await realpath(workspace), receipt.local), mount.source)
  )
    return path;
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

export { pluginSearchRoots } from '#installer/core/PluginSearchRoots.ts';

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
  if (!exists) {
    await pluginMountInputs(source);
    return { source, descriptor: name, installedPath: destination, mount: true, current: false };
  }
  const mounted = await readIsolated(destination);
  // A verified managed installation can be parked intact, including local edits, when changing sources.
  if (!mounted && !previous && (await lstat(destination)).isDirectory()) {
    const releases = new VerifiedReleaseStore();
    const managed = await releases
      .canRemove(workspace, manifest.name, path, exists)
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return false;
      });
    if (managed) {
      await assertNoProtectedProjectData(destination);
      await pluginMountInputs(source);
      return {
        source,
        descriptor: name,
        installedPath: destination,
        mount: true,
        current: false,
        release: { path, identity: exists },
      };
    }
  }
  if (
    !mounted ||
    mounted.kind !== 'local' ||
    mounted.name !== manifest.name ||
    (previous && (relative(destination, resolve(workspace, previous.path)) || exists !== previous.identity)) ||
    (!previous && relative(mounted.source, source))
  )
    throw new Error(
      'The local plugin mount at "' + destination + '" is occupied. Move it or choose a different install path.',
    );
  const current = !relative(mounted.source, source);
  const dirty = current && (await reconcileIsolated(workspace, destination, mounted, true));
  if (current) {
    // A marker alone cannot authorize deletion of extra files after project state loss.
    if (!previous && dirty)
      throw new Error(
        'Cannot verify the previous plugin mount after state loss. Preserve the directory and reinstall: ' +
          destination,
      );
  } else await pluginMountInputs(source);
  return {
    source,
    descriptor: name,
    installedPath: destination,
    mount: true,
    current,
    needsSync: dirty,
    ...(!previous && { recoverIdentity: exists }),
  };
}

async function publish(workspace: string, m: LocalMount) {
  const file = join(await mountDirectory(workspace, true), receiptName(m.name));
  const tmp = currentInstall(workspace)?.stage() ?? file + '.' + randomUUID();
  try {
    const contents = JSON.stringify(m);
    await currentInstall(workspace)?.saveState(file, contents);
    await writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

interface Switch {
  release?: LocalPlugin['release'];
  previous?: LocalMount;
  incoming?: LocalMount;
}
function checkedReceipt(raw: LocalMount): LocalMount {
  if (typeof raw.local !== 'string' || isAbsolute(raw.local) || typeof raw.identity !== 'string')
    throw new Error('Invalid plugin switch receipt.');
  return {
    name: PackageNameSchema.parse(raw.name),
    version: PackageVersionSchema.parse(raw.version),
    local: raw.local,
    identity: raw.identity,
    path: InstallPathSchema.parse(raw.path),
  };
}

async function retireMount(
  workspace: string,
  root: string,
  destination: string,
  receipt: LocalMount,
  preserved: string[],
) {
  const m = await readIsolated(root, destination);
  if (!m || m.identity !== receipt.identity || m.name !== receipt.name || m.kind !== 'local')
    throw new Error('Unexpected plugin mount in ' + root);
  // Unknown files, modified copies and UE build products move out of discovery intact.
  const keep = await hasIsolatedExtras(root, m).catch(() => true);
  await detachIsolatedLinks(root, m);
  if (keep) {
    const backup = join(await projectPreservedDirectory(workspace, true), 'mount-' + randomUUID());
    await rename(root, backup);
    preserved.push(backup);
  }
}

async function finishSwitch(
  workspace: string,
  work: string,
  journal: Switch,
  preserved: string[],
  decision?: boolean,
  retired?: string,
) {
  const { previous, incoming, release } = journal;
  const name = (incoming ?? previous)!.name;
  const receipt = join(await mountDirectory(workspace, true), receiptName(name));
  const saved = join(work, 'previous');
  const held = await entryIdentity(saved);
  const prior = (previous ?? release) && (await workspaceInstallEntry(workspace, (previous ?? release)!.path));
  const next = incoming && (await workspaceInstallEntry(workspace, incoming.path));
  const installed = next && (await entryIdentity(next));
  if ((await entryIdentity(receipt)) && !(await lstat(receipt)).isFile())
    throw new Error('Invalid mount receipt ' + receipt);
  const current = (await entryIdentity(receipt))
    ? checkedReceipt(JSON.parse(await readFile(receipt, 'utf8')))
    : undefined;
  if (
    current &&
    (current.name !== name || (current.identity !== incoming?.identity && current.identity !== previous?.identity))
  )
    throw new Error('Another plugin owns the installation receipt for ' + name);
  const published = incoming ? current?.identity === incoming.identity : !current;
  const committed = decision ?? published;
  if (decision !== undefined && (published !== committed || (committed && incoming && installed !== incoming.identity)))
    throw new Error(
      'The local plugin mount or receipt changed during installation of ' + name + '. Its files were preserved.',
    );
  if (held && held !== (previous ?? release)?.identity) throw new Error('Unexpected plugin in ' + saved);
  if (!committed) {
    if (next && incoming && installed === incoming.identity) {
      await ownedMount(workspace, incoming);
      await rename(next, join(work, 'incoming'));
    }
    if (incoming && next && (await entryIdentity(join(work, 'incoming')))) {
      await retireMount(workspace, join(work, 'incoming'), next, incoming, preserved);
    }
    if (held && prior) {
      if (await entryIdentity(prior)) throw new Error('Restore the preserved plugin from ' + saved);
      await rename(saved, prior);
    }
  } else if (held && release) {
    const backup = join(await projectPreservedDirectory(workspace, true), 'release-' + randomUUID());
    await rename(saved, backup);
    preserved.push(backup);
  } else if (held && prior && previous) {
    await retireMount(workspace, saved, prior, previous, preserved);
  }
  if (retired) await rename(work, retired);
  else await rm(work, { recursive: true, force: true });
}

async function switchMount(
  workspace: string,
  previous: LocalMount | undefined,
  incoming: Omit<LocalMount, 'identity'> | undefined,
  source: string | undefined,
  preserved: string[],
  release?: LocalPlugin['release'],
) {
  const name = (previous ?? incoming)!.name;
  const work = join(await projectTransactionsDirectory(workspace, true), 'local-' + sha256(name));
  // Staging can be interrupted before publication of the journal. No live root has moved at this point.
  if (await stateDirectoryExists(work, false)) {
    if ((await entryIdentity(join(work, 'journal.json'))) || (await entryIdentity(join(work, 'previous'))))
      throw new Error('Unresolved plugin switch at ' + work);
    await rm(work, { recursive: true, force: true });
  }
  await mkdir(work);
  const journal: Switch = { previous, release };
  const install = currentInstall(workspace);
  let enrolled = false;
  try {
    let destination: string | undefined;
    if (incoming && source) {
      destination = await workspaceInstallEntry(workspace, incoming.path);
      await mkdir(dirname(destination), { recursive: true });
      await workspaceInstallEntry(workspace, incoming.path);
      const mounted = await stageIsolated(join(work, 'incoming'), destination, source, name, 'local');
      journal.incoming = { ...incoming, identity: mounted.identity };
    }
    await writeFile(join(work, 'plan'), JSON.stringify(journal), { flag: 'wx' });
    await rename(join(work, 'plan'), join(work, 'journal.json'));
    let prior = previous && (await ownedMount(workspace, previous));
    if (prior) {
      const marker = await readIsolated(prior);
      if (!marker) throw new Error('Missing ownership marker at ' + prior);
      await verifyIsolatedLinks(prior, marker);
    }
    if (release) {
      prior = await workspaceInstallEntry(workspace, release.path);
      if (!(await new VerifiedReleaseStore().canRemove(workspace, name, release.path, release.identity)))
        throw new Error('Managed plugin changed at ' + prior);
      await assertNoProtectedProjectData(prior);
    }
    if (install) {
      await install.enroll('mount', name);
      enrolled = true;
    }
    if (prior) await rename(prior, join(work, 'previous'));
    if (destination && journal.incoming) {
      if (await entryIdentity(destination)) throw new Error('Plugin destination is occupied: ' + destination);
      await rename(join(work, 'incoming'), destination);
      if (!(await ownedMount(workspace, journal.incoming))) throw new Error('Plugin disappeared during installation.');
      await publish(workspace, journal.incoming);
    } else {
      const file = join(await mountDirectory(workspace, true), receiptName(name));
      await install?.saveState(file, null);
      await unlink(file);
    }
  } finally {
    if (!enrolled) {
      if (await entryIdentity(join(work, 'journal.json'))) await finishSwitch(workspace, work, journal, preserved);
      else await rm(work, { recursive: true, force: true });
    }
  }
}

async function recoverSwitch(
  workspace: string,
  work: string,
  check: (path: string) => void,
  preserved: string[],
  decision?: boolean,
  retired?: string,
) {
  if (!(await stateDirectoryExists(work, false))) return;
  const file = join(work, 'journal.json');
  if (!(await entryIdentity(file))) {
    if (decision !== undefined) throw new Error('Missing plugin switch journal at ' + file);
    return;
  }
  if (!(await lstat(file)).isFile()) throw new Error('Invalid plugin switch journal: ' + file);
  const raw: Switch = JSON.parse(await readFile(file, 'utf8'));
  const previous = raw.previous && checkedReceipt(raw.previous);
  const incoming = raw.incoming && checkedReceipt(raw.incoming);
  const name = (previous ?? incoming)?.name;
  if (!name || (incoming && incoming.name !== name) || basename(work) !== 'local-' + sha256(name))
    throw new Error('Invalid plugin switch journal: ' + file);
  const release = raw.release && { path: InstallPathSchema.parse(raw.release.path), identity: raw.release.identity };
  if (release) {
    if (previous || !incoming || typeof release.identity !== 'string')
      throw new Error('Invalid previous release at ' + work);
    check(release.path);
  }
  if (previous) check(previous.path);
  if (incoming) check(incoming.path);
  await withPluginLock(workspace, name, () =>
    finishSwitch(workspace, work, { previous, incoming, release }, preserved, decision, retired),
  );
}

/** The workspace coordinator restores receipt state before reversing a switch. */
export async function finishInstallMount(
  workspace: string,
  name: string,
  committed: boolean,
  check: (path: string) => void,
  preserved: string[],
  retired: string,
) {
  const work = join(await projectTransactionsDirectory(workspace, false), 'local-' + sha256(name));
  await recoverSwitch(workspace, work, check, preserved, committed, retired);
}

export async function recoverMountTransactions(workspace: string, check: (path: string) => void, preserved: string[]) {
  const dir = await projectTransactionsDirectory(workspace, false);
  if (!(await stateDirectoryExists(dir, false))) return;
  for (const entry of await readdir(dir)) {
    if (!/^local-[0-9a-f]{64}$/.test(entry)) continue;
    await recoverSwitch(workspace, join(dir, entry), check, preserved);
  }
  await recoverMountRefreshes(workspace, check);
}

export async function recoverMountRefreshes(workspace: string, check: (path: string) => void) {
  for (const before of await pendingMountRefreshes(workspace)) {
    const path = InstallPathSchema.parse(relative(await realpath(workspace), before.destination).replaceAll('\\', '/'));
    check(path);
    await withPluginLock(workspace, before.name, async () => {
      const root = await workspaceInstallEntry(workspace, path);
      const m = await readIsolated(root);
      if (!m || m.name !== before.name) throw new Error('Cannot recover plugin mount at ' + root);
      await recoverIsolated(workspace, root, m);
    });
  }
}

export async function removeMount(workspace: string, receipt: LocalMount, preserved: string[] = []) {
  return switchMount(workspace, receipt, undefined, undefined, preserved);
}

/** Called under the same per-package lock as managed installations and dev links. */
export async function activateLocalPlugin(
  workspace: string,
  name: PackageName,
  path: InstallPath,
  entry: LockDependency,
  plugin: LocalPlugin,
  previous?: LocalMount,
  preserved: string[] = [],
) {
  if (!plugin.mount) {
    if (previous) await removeMount(workspace, previous, preserved);
    return;
  }
  const receipt = { name, local: entry.local!, version: entry.version, path };
  if (!plugin.current) return switchMount(workspace, previous, receipt, plugin.source, preserved, plugin.release);
  const root = await workspaceInstallEntry(workspace, path);
  const m = await readIsolated(root);
  if (
    !m ||
    m.kind !== 'local' ||
    m.name !== name ||
    m.identity !== (previous?.identity ?? plugin.recoverIdentity) ||
    relative(m.source, plugin.source)
  )
    throw new Error('Local mount changed at ' + root);
  await reconcileIsolated(workspace, root, m);
  if (!previous || previous.version !== entry.version) await publish(workspace, { ...receipt, identity: m.identity });
}

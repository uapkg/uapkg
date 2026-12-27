import { isEntryIdentity } from '#installer/core/FileIdentity.ts';
import { randomUUID } from 'node:crypto';
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { projectTransactionsDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import { createDiagnostic, type DiagnosticByCode } from '@uapkg/diagnostics';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import { createDirectoryLink, directoryLinkTarget } from '#installer/core/DirectoryLink.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { withPluginLock } from '#installer/core/LocalPluginLinks.ts';
import { entryIdentity } from '#installer/core/LocalPluginCheckout.ts';
import { hashPluginFile, isOwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { pluginMountInputs } from '#installer/core/PluginMountInputs.ts';
import { containsPath, workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

import { PLUGIN_MOUNT_MARKER, pluginMountName } from '@uapkg/package-manifest-schema';
export const isolatedMarker = PLUGIN_MOUNT_MARKER;

/** The root and each child are separate ownership claims. Never traverse a mounted directory. */
export interface IsolatedMount {
  kind: 'local' | 'link';
  name: string;
  source: string;
  destination: string;
  identity: string;
  generation: string;
  links: Record<string, { identity: string; target: string }>;
  files: Record<string, string>;
  directories: string[];
  /** Physical parents already present when an input was added, for example Unreal's Win64 folder. */
  borrowed?: string[];
}

export class PluginMountRecoveryConflict extends Error {
  readonly diagnostic: DiagnosticByCode<'PLUGIN_MOUNT_RECOVERY_CONFLICT'>;
  constructor(packageName: string, path: string, entry: 'mounted' | 'backup' = 'mounted') {
    const item = entry === 'backup' ? 'recovery backup' : 'mounted file or directory';
    super(
      'Cannot finish recovering plugin "' +
        packageName +
        '". The ' +
        item +
        ' at "' +
        path +
        '" was replaced or edited. Its contents were preserved.',
    );
    this.diagnostic = createDiagnostic(
      'PLUGIN_MOUNT_RECOVERY_CONFLICT',
      'error',
      this.message,
      { packageName, path, entry },
      entry === 'backup'
        ? 'Save your edits separately and restore the original backup before retrying "uapkg install".'
        : 'Move the conflicting entry aside to preserve your edits, then run "uapkg install".',
    );
  }
}

function changed(path: string): never {
  throw new Error(
    'The plugin mount entry at "' +
      path +
      '" has been replaced or edited. Its contents were preserved. Move the conflicting entry before retrying.',
  );
}

async function physicalDestination(path: string) {
  return join(await realpath(dirname(path)), basename(path));
}
function validate(m: IsolatedMount) {
  if (
    !m ||
    !['local', 'link'].includes(m.kind) ||
    !PackageNameSchema.safeParse(m.name).success ||
    !isAbsolute(m.source) ||
    !isAbsolute(m.destination) ||
    containsPath(m.source, m.destination) ||
    containsPath(m.destination, m.source) ||
    !isEntryIdentity(m.identity) ||
    !/^[0-9a-f-]{36}$/.test(m.generation) ||
    !isOwnedFiles(m.files) ||
    !m.links ||
    typeof m.links !== 'object' ||
    Array.isArray(m.links) ||
    !Array.isArray(m.directories)
  )
    throw new Error('Invalid isolated plugin mount metadata.');
  const dirs = new Set(m.directories);
  if (m.borrowed && (!Array.isArray(m.borrowed) || m.borrowed.some((k) => !dirs.has(k)))) changed(m.destination);
  const keys = new Set<string>();
  for (const key of [...dirs, ...Object.keys(m.links), ...Object.keys(m.files)]) {
    if (
      typeof key !== 'string' ||
      key.split('/').some((s) => !pluginMountName(s)) ||
      (key.includes('/') && !dirs.has(key.slice(0, key.lastIndexOf('/')))) ||
      keys.has(key.toLowerCase())
    )
      throw new Error('Invalid plugin mount path: ' + key);
    keys.add(key.toLowerCase());
  }
  for (const [key, link] of Object.entries(m.links)) {
    if (!link || link.target !== join(m.source, key) || !isEntryIdentity(link.identity)) changed(key);
  }
}

export async function readIsolated(root: string, destination = root): Promise<IsolatedMount | undefined> {
  if (!(await entryIdentity(root)) || !(await lstat(root)).isDirectory()) return;
  const path = join(root, isolatedMarker);
  if (!(await entryIdentity(path))) return;
  if (!(await lstat(path)).isFile()) changed(path);
  const mount: IsolatedMount = JSON.parse(await readFile(path, 'utf8'));
  validate(mount);
  if (
    relative(await physicalDestination(destination), mount.destination) ||
    (await entryIdentity(root)) !== mount.identity
  )
    changed(root);
  return mount;
}

async function checkRoot(root: string, m: IsolatedMount) {
  if ((await entryIdentity(root)) !== m.identity || !(await lstat(root)).isDirectory()) changed(root);
  const marker = await readIsolated(root, m.destination);
  if (!marker || JSON.stringify(marker) !== JSON.stringify(m)) changed(join(root, isolatedMarker));
}

/** Check all ancestors component by component before reading or writing any child. */
async function checkParents(root: string, key: string, create = false) {
  let path = root;
  for (const part of key.split('/').slice(0, -1)) {
    path = join(path, part);
    if (!(await stateDirectoryExists(path, create))) return false;
  }
  return true;
}

// Windows can tunnel the old creation time when replacing a file at the same name.
function sameStagedEntry(actual: string | undefined, expected: string | undefined) {
  return !!actual && !!expected && actual.split(':', 2).join(':') === expected.split(':', 2).join(':');
}

async function matches(path: string, m: IsolatedMount, key: string, agreed?: string, conflict = changed) {
  const id = await entryIdentity(path);
  if (!id) return false;
  const info = await lstat(path);
  if (Object.hasOwn(m.links, key)) {
    const link = m.links[key]!;
    if (
      !info.isSymbolicLink() ||
      id !== link.identity ||
      relative(await directoryLinkTarget(path, dirname(join(m.destination, key))), link.target)
    )
      conflict(path);
  } else {
    if (!Object.hasOwn(m.files, key) || !info.isFile() || info.nlink !== 1) conflict(path);
    const actual = await hashPluginFile(path);
    if (actual !== m.files[key]) {
      if (agreed && actual === agreed) return 'agreed' as const;
      conflict(path);
    }
  }
  return true;
}

function children(m: IsolatedMount) {
  return [...Object.keys(m.files), ...Object.keys(m.links)];
}
async function verifyParents(root: string, m: IsolatedMount) {
  await checkRoot(root, m);
  for (const key of m.directories) {
    if (await checkParents(root, key)) await stateDirectoryExists(join(root, key), false);
  }
}
export async function verifyIsolated(root: string, m: IsolatedMount, allowAgreement = false) {
  await verifyParents(root, m);
  let files: Record<string, string> | undefined;
  for (const key of children(m)) {
    if (!(await checkParents(root, key))) continue;
    const path = join(root, key);
    try {
      await matches(path, m, key);
    } catch (error) {
      if (!allowAgreement || !Object.hasOwn(m.files, key)) throw error;
      files ??= (await desired(m.source)).files;
      await matches(path, m, key, files[key]);
    }
  }
}

export async function verifyIsolatedLinks(root: string, m: IsolatedMount) {
  await verifyParents(root, m);
  for (const key of Object.keys(m.links)) if (await checkParents(root, key)) await matches(join(root, key), m, key);
}

export async function hasIsolatedExtras(root: string, m: IsolatedMount): Promise<boolean> {
  await verifyIsolated(root, m);
  if (m.borrowed?.length) return true;
  const known = new Set([isolatedMarker, ...children(m), ...m.directories]);
  for (const dir of ['', ...m.directories]) {
    if (dir && !(await stateDirectoryExists(join(root, dir), false))) continue;
    for (const name of await readdir(join(root, dir))) if (!known.has(dir ? dir + '/' + name : name)) return true;
  }
  return false;
}

export async function detachIsolatedLinks(root: string, m: IsolatedMount) {
  await checkRoot(root, m);
  for (const key of Object.keys(m.links)) {
    const path = join(root, key);
    if ((await checkParents(root, key)) && (await matches(path, m, key))) await unlink(path);
  }
}

async function stageChild(path: string, m: IsolatedMount, key: string) {
  const source = join(m.source, key);
  if (relative(await realpath(source), source)) changed(source);
  if (Object.hasOwn(m.links, key)) {
    if (!(await lstat(source)).isDirectory()) changed(source);
    await createDirectoryLink(source, path, dirname(join(m.destination, key)));
    m.links[key] = { target: source, identity: (await entryIdentity(path))! };
  } else {
    if (!(await lstat(source)).isFile()) changed(source);
    await copyFile(source, path, constants.COPYFILE_EXCL);
    if ((await hashPluginFile(path)) !== m.files[key]) changed(source);
  }
}

async function desired(source: string) {
  const { links, files, directories } = await pluginMountInputs(source);
  return {
    files,
    directories: [...directories].sort(),
    links: Object.fromEntries(links.map((k) => [k, { target: join(source, k), identity: '0:0:0' }])),
  };
}

export async function stageIsolated(
  root: string,
  destination: string,
  source: string,
  name: string,
  kind: IsolatedMount['kind'] = 'link',
): Promise<IsolatedMount> {
  const input = await desired(source);
  const target = await physicalDestination(destination);
  await mkdir(root);
  const m: IsolatedMount = {
    kind,
    name,
    source,
    destination: target,
    generation: randomUUID(),
    identity: (await entryIdentity(root))!,
    ...input,
  };
  validate(m);
  for (const dir of m.directories) await mkdir(join(root, dir));
  for (const key of children(m)) await stageChild(join(root, key), m, key);
  await writeFile(join(root, isolatedMarker), JSON.stringify(m), { flag: 'wx' });
  return m;
}

interface Refresh {
  before: IsolatedMount;
  after: IsolatedMount;
  changes: { key: string; incoming?: string; previous?: string }[];
  created: string[];
}
async function transaction(workspace: string, name: string, create = false) {
  return join(await projectTransactionsDirectory(workspace, create), 'mount-' + sha256(name));
}

// A process may have stopped before it published a journal. A later sync must
// take the plugin lock and discard that staging area even after all source edits are reverted.
export async function hasPendingMountRefresh(workspace: string, name: string) {
  return stateDirectoryExists(await transaction(workspace, name), false);
}

async function prune(root: string, dirs: string[]) {
  for (const key of [...dirs].sort().reverse()) {
    if (!(await checkParents(root, key))) continue;
    const dir = join(root, key);
    if (await stateDirectoryExists(dir, false))
      await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (!['ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM'].includes(err.code ?? '')) throw err;
      });
  }
}

async function readRefresh(work: string): Promise<Refresh | undefined> {
  const path = join(work, 'journal.json');
  if (!(await stateDirectoryExists(work, false)) || !(await entryIdentity(path))) return;
  if (!(await lstat(path)).isFile()) changed(path);
  const data: Refresh = JSON.parse(await readFile(path, 'utf8'));
  const { before, after } = data;
  validate(before);
  validate(after);
  const keys = new Set([...children(before), ...children(after)]);
  if (
    before.kind !== after.kind ||
    before.name !== after.name ||
    before.source !== after.source ||
    before.destination !== after.destination ||
    before.identity !== after.identity ||
    data.created.some((k) => !after.directories.includes(k)) ||
    data.changes.some((c) => !keys.has(c.key))
  )
    changed(path);
  return data;
}

async function verifyRecoveryEntry(
  path: string,
  mount: IsolatedMount,
  key: string,
  actual: string,
  expected: string | undefined,
  entry: 'mounted' | 'backup',
) {
  const conflict = (): never => {
    throw new PluginMountRecoveryConflict(mount.name, path, entry);
  };
  if (!sameStagedEntry(actual, expected) || !(await matches(path, mount, key, undefined, conflict))) conflict();
}

/** A workspace rollback restores the prior marker before it asks us to restore the parked entries. */
export async function finishInstallRefresh(
  workspace: string,
  name: string,
  committed: boolean,
  check: (path: string) => void,
  _preserved: string[],
  retired: string,
) {
  await withPluginLock(workspace, name, async () => {
    const work = await transaction(workspace, name);
    if (!(await stateDirectoryExists(work, false))) return;
    const plan = await readRefresh(work);
    if (!plan) throw new Error('Missing plugin refresh journal in ' + work);
    const expected = committed ? plan.after : plan.before;
    if (expected.name !== name) changed(work);
    const path = InstallPathSchema.parse(
      relative(await realpath(workspace), expected.destination).replaceAll('\\', '/'),
    );
    check(path);
    const root = await workspaceInstallEntry(workspace, path);
    await checkRoot(root, expected);
    if (committed) {
      for (const [i, change] of plan.changes.entries()) {
        const saved = join(work, 'old-' + i);
        const id = await entryIdentity(saved);
        if (id) await verifyRecoveryEntry(saved, plan.before, change.key, id, change.previous, 'backup');
      }
    }
    await recoverIsolated(workspace, root, expected, retired);
  });
}

/** The marker is committed last. An interruption before publication restores the old entries. */
export async function recoverIsolated(workspace: string, root: string, m: IsolatedMount, retired?: string) {
  const work = await transaction(workspace, m.name);
  if (!(await stateDirectoryExists(work, false))) return;
  const plan = await readRefresh(work);
  if (plan) {
    const { before, after, changes } = plan;
    const committed = m.generation === after.generation;
    await checkRoot(root, committed ? after : before);
    if (!committed) {
      for (const [i, { key, previous, incoming }] of changes.entries()) {
        const saved = join(work, 'old-' + i);
        const backed = await entryIdentity(saved);
        if (!backed && previous) continue;
        if (!(await checkParents(root, key))) {
          if (backed) throw new PluginMountRecoveryConflict(m.name, join(root, key));
          continue;
        }
        const target = join(root, key);
        const current = await entryIdentity(target);
        // Check the backup before removing the incoming entry. An in-place
        // edit can retain its file ID, so check both identity and content.
        if (backed) await verifyRecoveryEntry(saved, before, key, backed, previous, 'backup');
        if (current) {
          await verifyRecoveryEntry(target, after, key, current, incoming, 'mounted');
          await unlink(target);
        }
        if (backed) await rename(saved, target);
      }
      await prune(root, plan.created);
    } else
      await prune(
        root,
        before.directories.filter((k) => !before.borrowed?.includes(k) && !after.directories.includes(k)),
      );
  }
  // Only private staged entries remain here, never a live plugin directory.
  if (retired) await rename(work, retired);
  else await rm(work, { recursive: true, force: true });
}

export async function reconcileIsolated(
  workspace: string,
  root: string,
  m: IsolatedMount,
  dryRun = false,
): Promise<boolean> {
  if (!dryRun) await recoverIsolated(workspace, root, m);
  await verifyParents(root, m);
  const after: IsolatedMount = { ...m, ...(await desired(m.source)), generation: randomUUID() };
  delete after.borrowed;
  validate(after);
  const created: string[] = [];
  for (const key of after.directories) {
    if (!(await checkParents(root, key)) || !(await stateDirectoryExists(join(root, key), false))) created.push(key);
    else if (!m.directories.includes(key) || m.borrowed?.includes(key)) (after.borrowed ??= []).push(key);
  }
  const changes: Refresh['changes'] = [];
  const incoming = new Set(children(after));
  const agreed: string[] = [];
  for (const key of new Set([...children(m), ...incoming])) {
    const path = join(root, key);
    const current = (await checkParents(root, key)) ? await entryIdentity(path) : undefined;
    if (current) {
      if ((await matches(path, m, key, after.files[key])) === 'agreed') {
        // The developer made the same edit in both locations. Only publish the new digest.
        agreed.push(key);
        continue;
      }
      if (Object.hasOwn(after.links, key) && Object.hasOwn(m.links, key)) {
        after.links[key] = m.links[key]!;
        continue;
      }
      if (Object.hasOwn(after.files, key) && after.files[key] === m.files[key]) continue;
    } else if (!incoming.has(key)) continue;
    changes.push({ key, previous: current });
  }
  if (
    !agreed.length &&
    !changes.length &&
    !created.length &&
    children(m).length === incoming.size &&
    m.directories.every((k) => after.directories.includes(k)) &&
    m.directories.length === after.directories.length
  )
    return false;
  if (dryRun) return true;
  const work = await transaction(workspace, m.name, true);
  const install = currentInstall(workspace);
  let enrolled = false;
  await mkdir(work);
  try {
    for (const [i, change] of changes.entries()) {
      if (!incoming.has(change.key)) continue;
      const staged = join(work, 'new-' + i);
      await stageChild(staged, after, change.key);
      change.incoming = await entryIdentity(staged);
    }
    const marker = join(work, 'marker');
    await writeFile(marker, JSON.stringify(after), { flag: 'wx' });
    await writeFile(join(work, 'plan'), JSON.stringify({ before: m, after, changes, created }), { flag: 'wx' });
    await rename(join(work, 'plan'), join(work, 'journal.json'));
    await checkRoot(root, m);
    if (install) {
      await install.enroll('refresh', m.name);
      enrolled = true;
      await install.saveState(join(root, isolatedMarker), JSON.stringify(after));
    }
    for (const key of created) {
      if (!(await checkParents(root, key))) changed(key);
      await mkdir(join(root, key));
    }
    for (const [i, { key, previous, incoming: next }] of changes.entries()) {
      const path = join(root, key);
      if (!(await checkParents(root, key)) || (await entryIdentity(path)) !== previous) changed(path);
      if (previous) {
        if (!(await matches(path, m, key))) changed(path);
        await rename(path, join(work, 'old-' + i));
      }
      if (next) {
        if (await entryIdentity(path)) changed(path);
        await rename(join(work, 'new-' + i), path);
        if (!sameStagedEntry(await entryIdentity(path), next)) changed(path);
      }
    }
    await checkRoot(root, m);
    for (const key of agreed) {
      if (!(await checkParents(root, key)) || !(await matches(join(root, key), after, key))) changed(key);
    }
    await rename(marker, join(root, isolatedMarker));
  } catch (error) {
    if (!enrolled) await recoverIsolated(workspace, root, m);
    throw error;
  }
  if (!enrolled) await recoverIsolated(workspace, root, after);
  return true;
}

export async function pendingMountRefreshes(workspace: string) {
  const directory = await projectTransactionsDirectory(workspace, false);
  const pending: IsolatedMount[] = [];
  if (await stateDirectoryExists(directory, false))
    for (const file of await readdir(directory)) {
      if (!/^mount-[a-f0-9]{64}$/.test(file)) continue;
      const plan = await readRefresh(join(directory, file));
      if (!plan) continue;
      if (file !== 'mount-' + sha256(plan.before.name)) changed(file);
      pending.push(plan.before);
    }
  return pending;
}

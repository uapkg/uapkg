import { entryIdentityOf, fileIdentityOf, isEntryIdentity } from '#installer/core/FileIdentity.ts';
import { currentInstall } from '#installer/core/InstallContext.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { installedReceiptPath, projectTransactionsDirectory, stateDirectoryExists } from '@uapkg/common';
import { InstallPathSchema, PackageNameSchema } from '@uapkg/common-schema';
import { TransactionFailure } from '@uapkg/diagnostics';
import { hashPluginFile, isOwnedFiles, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { protectRecordedSources } from '#installer/core/LocalSources.ts';

interface Journal {
  version: 1;
  target: string;
  packageName: string | null;
  receiptBefore: string | null;
  inventoryAfter: string | null;
  rootBefore: string | null;
  original: OwnedFiles;
  incoming: OwnedFiles;
  removedDirectories: string[];
  createdDirectories: string[];
  pruneDirectories: string[];
}

const digestPattern = /^[0-9a-f]{64}$/;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const activeName = new RegExp('^plugin-(\\d+)-(' + uuid + ')$');
const retiredName = new RegExp('^plugin-done-' + uuid + '$');
const active = new Set<string>();

async function entry(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
}

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function inventoryDigest(files: OwnedFiles) {
  return digest(
    JSON.stringify(
      Object.keys(files)
        .sort()
        .map((key) => [key, files[key]]),
    ),
  );
}

async function readOrdinary(path: string) {
  const info = await entry(path);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Expected a regular file at ' + path);
  return readFile(path);
}

function safePath(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          !/[:\\\0]/.test(part) &&
          part.toLowerCase() !== '.git' &&
          (process.platform !== 'win32' ||
            !(/[. ]$/.test(part) || /^(?:\.git~\d+|con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(part))),
      )
  );
}

function validJournal(value: unknown): value is Journal {
  if (!value || typeof value !== 'object') return false;
  const j = value as Journal;
  return (
    j.version === 1 &&
    safePath(j.target) &&
    (j.packageName === null || PackageNameSchema.safeParse(j.packageName).success) &&
    [j.receiptBefore, j.inventoryAfter].every((h) => h === null || (typeof h === 'string' && digestPattern.test(h))) &&
    (j.rootBefore === null || isEntryIdentity(j.rootBefore)) &&
    [j.original, j.incoming].every((files) => isOwnedFiles(files) && Object.keys(files).every(safePath)) &&
    [j.createdDirectories, j.removedDirectories, j.pruneDirectories].every(
      (dirs) => Array.isArray(dirs) && dirs.every(safePath),
    )
  );
}

async function readReceipt(workspace: string, name: string | null) {
  if (!name) return null;
  const path = installedReceiptPath(workspace, name);
  if (!(await stateDirectoryExists(dirname(path), false))) return null;
  return readOrdinary(path);
}

// Missing or ordinary-file parents are possible during file/directory transitions. Never traverse a link.
async function liveEntry(target: string, key: string) {
  let current = target;
  for (const part of key.split('/')) {
    const parent = await entry(current);
    if (!parent || parent.isFile()) return undefined;
    if (!parent.isDirectory()) throw new Error('Plugin path changed at ' + current);
    current = join(current, part);
  }
  return entry(current);
}

function snapshotName(directory: string, kind: 'old' | 'new', key: string) {
  return kind === 'old' ? join(directory, 'original', key) : join(directory, 'new-' + digest(key));
}

async function discard(directory: string) {
  // After the rename, a crash in recursive cleanup cannot turn a committed transaction back into a pending one.
  const retired = join(dirname(directory), 'plugin-done-' + activeName.exec(basename(directory))![2]);
  await rename(directory, retired);
  await rm(retired, { recursive: true, force: true });
}

// Keep the original until the copy on the other volume is complete and verified.
async function takeOriginal(from: string, backup: string, expected: string, partial: string) {
  if (!(await entry(from))?.isFile() || (await hashPluginFile(from)) !== expected)
    throw new Error('Local file changed during update: ' + from);
  try {
    await rename(from, backup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyFile(from, partial, constants.COPYFILE_EXCL);
    if ((await hashPluginFile(partial)) !== expected || (await hashPluginFile(from)) !== expected)
      throw new Error('Local file changed during update: ' + from);
    await rename(partial, backup);
    await unlink(from);
  }
  if ((await hashPluginFile(backup)) !== expected) throw new Error('Local file changed during update: ' + from);
}

// A cross-volume copy must finish beside its destination before it can be published atomically.
function localStage(directory: string, path: string, key: string, restoring: boolean) {
  return join(
    dirname(path),
    '.uapkg-publish-' + activeName.exec(basename(directory))![2] + '-' + (restoring ? 'old-' : 'new-') + digest(key),
  );
}

function transferRecord(directory: string, key: string, restoring: boolean) {
  return join(directory, (restoring ? 'restore-transfer-' : 'publish-transfer-') + digest(key));
}

function directoryRecord(directory: string, key: string) {
  return join(directory, 'created-directory-' + digest(key));
}

async function createDirectory(target: string, directory: string, key: string) {
  const path = join(target, key);
  if (key && (await liveEntry(target, key))) throw new Error('Plugin directory appeared during update: ' + path);
  await mkdir(path);
  await writeFile(directoryRecord(directory, key), entryIdentityOf((await entry(path))!), { flag: 'wx' });
}

async function removeCreatedDirectory(target: string, directory: string, key: string) {
  const marker = await readOrdinary(directoryRecord(directory, key));
  if (!marker) return;
  const existing = key ? await liveEntry(target, key) : await entry(target);
  if (existing?.isDirectory() && entryIdentityOf(existing) === marker.toString()) await removeEmpty(join(target, key));
}

function hardLinkUnavailable(error: unknown): boolean {
  return ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '');
}

async function reserveTarget(path: string, directory: string, key: string, restoring: boolean) {
  const handle = await open(path, 'wx');
  try {
    const placeholder = entryIdentityOf(await handle.stat({ bigint: true }));
    await writeFile(
      snapshotName(directory, 'new', key) + (restoring ? '.restore-placeholder' : '.placeholder'),
      placeholder,
    );
    return placeholder;
  } finally {
    await handle.close();
  }
}

async function replaceReservation(staged: string, path: string, placeholder: string) {
  const live = await entry(path);
  if (!live?.isFile() || live.size !== 0n || entryIdentityOf(live) !== placeholder)
    throw new Error('Plugin file appeared during update: ' + path);
  await rename(staged, path);
}

async function publish(staged: string, path: string, directory: string, key: string, restoring: boolean) {
  const record = transferRecord(directory, key, restoring);
  let placeholder: string | undefined;
  try {
    await link(staged, path);
    return;
  } catch (error) {
    if (hardLinkUnavailable(error)) {
      await writeFile(record, 'central:' + fileIdentityOf((await entry(staged))!));
      placeholder = await reserveTarget(path, directory, key, restoring);
      try {
        await replaceReservation(staged, path, placeholder);
        return;
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== 'EXDEV') throw renameError;
      }
    } else if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  const temp = localStage(directory, path, key, restoring);
  await writeFile(record, 'copying');
  await copyFile(staged, temp, constants.COPYFILE_EXCL);
  // Only EXDEV needs a completed copy on the destination volume. Record its identity before publishing it.
  await writeFile(record, fileIdentityOf((await entry(temp))!));
  try {
    if (placeholder) {
      await replaceReservation(temp, path, placeholder);
      return;
    }
    try {
      await link(temp, path);
    } catch (linkError) {
      if (!hardLinkUnavailable(linkError)) throw linkError;
      await replaceReservation(temp, path, await reserveTarget(path, directory, key, restoring));
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function clearLocalStage(target: string, directory: string, key: string, restoring: boolean) {
  const record = await readOrdinary(transferRecord(directory, key, restoring));
  if (!record) return;
  // Validate every live ancestor before inspecting a recorded temporary name.
  const path = join(target, key);
  if (!record.toString().startsWith('central:')) {
    const temp = localStage(directory, path, key, restoring);
    const relativeTemp = relative(target, temp).split(sep).join('/');
    const info = await liveEntry(target, relativeTemp);
    if (info?.isFile() && (record.toString() === 'copying' || fileIdentityOf(info) === record.toString()))
      await unlink(temp);
    else if (info) throw new Error('Temporary plugin file changed: ' + temp);
  }
  const placeholder = await readOrdinary(
    snapshotName(directory, 'new', key) + (restoring ? '.restore-placeholder' : '.placeholder'),
  );
  if (placeholder) {
    const live = await liveEntry(target, key);
    if (live?.isFile() && live.size === 0n && entryIdentityOf(live) === placeholder.toString()) await unlink(path);
  }
}

async function restore(workspace: string, directory: string, j: Journal) {
  const target = await workspaceInstallPath(workspace, InstallPathSchema.parse(j.target));
  const conflict = (filePath: string, detail: string) =>
    TransactionFailure.at(
      {
        participant: 'installation',
        phase: 'rollback',
        operation: 'restore the plugin entry',
        filePath,
        journalPath: directory,
      },
      new Error(detail + ': ' + filePath),
    );
  const info = await entry(target);
  if (j.rootBefore && (!info || entryIdentityOf(info) !== j.rootBefore))
    throw conflict(target, 'Plugin folder changed');
  if (info && (!info.isDirectory() || (await entry(join(target, '.git')))))
    throw conflict(target, 'Protected plugin folder');
  const publishing = await readOrdinary(join(directory, 'publishing'));
  for (const key of Object.keys(j.original)) await clearLocalStage(target, directory, key, true);
  for (const [key, expected] of publishing ? Object.entries(j.incoming) : []) {
    await clearLocalStage(target, directory, key, false);
    const live = await liveEntry(target, key);
    if (!live) continue;
    if (live.isDirectory() && j.removedDirectories.includes(key)) continue;
    if (!live.isFile()) {
      if (!Object.hasOwn(j.original, key) && !j.removedDirectories.includes(key)) continue;
      throw conflict(join(target, key), 'Plugin file changed');
    }
    const current = await hashPluginFile(join(target, key));
    if (Object.hasOwn(j.original, key) && current === j.original[key]) continue;
    const staged = await entry(snapshotName(directory, 'new', key));
    const transferred = await readOrdinary(transferRecord(directory, key, false));
    const ours =
      (staged?.isFile() && fileIdentityOf(staged) === fileIdentityOf(live)) ||
      transferred?.toString().replace(/^central:/, '') === fileIdentityOf(live);
    if (!ours || current !== expected) {
      if (!Object.hasOwn(j.original, key) && !j.removedDirectories.includes(key)) continue;
      throw conflict(join(target, key), 'File edited during update');
    }
    await unlink(join(target, key));
  }
  for (const key of [...j.createdDirectories].sort((a, b) => b.length - a.length)) {
    await removeCreatedDirectory(target, directory, key);
  }
  for (const key of [...j.removedDirectories].sort((a, b) => a.length - b.length)) {
    const existing = await liveEntry(target, key);
    if (existing && !existing.isDirectory()) throw conflict(join(target, key), 'Directory changed during update');
    if (!existing) await mkdir(join(target, key));
  }
  for (const [key, expected] of Object.entries(j.original)) {
    const backup = snapshotName(directory, 'old', key);
    const originals = join(directory, 'original');
    const saved = await liveEntry(originals, key);
    if (!saved) continue; // The original had not been moved when the process stopped.
    if (!saved.isFile() || (await hashPluginFile(backup)) !== expected) throw conflict(backup, 'Backup changed');
    const live = await liveEntry(target, key);
    if (live?.isFile() && (await hashPluginFile(join(target, key))) === expected) continue;
    if (live) throw conflict(join(target, key), 'File edited during update');
    // Keep the backup independent of the working file if another path still needs manual recovery.
    const restoring = join(directory, 'restoring-' + digest(key));
    await rm(restoring, { force: true });
    await copyFile(backup, restoring, constants.COPYFILE_EXCL);
    await publish(restoring, join(target, key), directory, key, true);
  }
  if (!j.rootBefore) await removeCreatedDirectory(target, directory, '');
}

async function removeEmpty(path: string) {
  try {
    await rmdir(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw error;
  }
}

async function prune(workspace: string, j: Journal) {
  const target = await workspaceInstallPath(workspace, InstallPathSchema.parse(j.target));
  const info = await entry(target);
  if (!info || (j.rootBefore && entryIdentityOf(info) !== j.rootBefore)) return;
  for (const key of j.pruneDirectories) {
    if ((await liveEntry(target, key))?.isDirectory()) await removeEmpty(join(target, key));
  }
  if (j.inventoryAfter === null) await removeEmpty(target);
}

async function recover(workspace: string, directory: string, checkDestination?: (path: string) => void) {
  const data = await readOrdinary(join(directory, 'journal.json'));
  if (data) {
    const j: unknown = JSON.parse(data.toString());
    if (!validJournal(j)) throw new Error('Invalid plugin transaction journal: ' + directory);
    checkDestination?.(j.target);
    const receipt = await readReceipt(workspace, j.packageName);
    if (await readOrdinary(join(directory, 'committed'))) {
      await prune(workspace, j);
    } else if ((receipt && digest(receipt)) === j.receiptBefore) {
      try {
        await restore(workspace, directory, j);
      } catch (error) {
        throw new Error('Restore local files from ' + directory + ': ' + String(error), { cause: error });
      }
    } else {
      // Receipt publication follows all live file writes and precedes journal cleanup.
      if (!(await readOrdinary(join(directory, 'prepared'))))
        throw new Error('Installation receipt changed: ' + directory);
      if (receipt) {
        const saved = JSON.parse(receipt.toString());
        if (
          saved.packageName !== j.packageName ||
          resolve(workspace, j.target) !== saved.installedPath ||
          !isOwnedFiles(saved.files) ||
          inventoryDigest(saved.files) !== j.inventoryAfter
        )
          throw new Error('Installation receipt changed: ' + directory);
      } else if (j.inventoryAfter !== null) throw new Error('Installation receipt disappeared: ' + directory);
      await prune(workspace, j);
    }
  } else if ((await entry(join(directory, 'original'))) || (await entry(join(directory, 'prepared')))) {
    throw new Error('Missing journal for interrupted plugin update: ' + directory);
  }
  await discard(directory);
}

/** Recover before looking at the old receipt or deciding that the installation is already current. */
export async function recoverPluginTransactions(workspace: string, checkDestination?: (path: string) => void) {
  const root = await projectTransactionsDirectory(workspace, false);
  if (!(await entry(root))) return;
  for (const name of await readdir(root)) {
    const match = activeName.exec(name);
    if (!match && !retiredName.test(name)) continue;
    const path = join(root, name);
    const info = await entry(path);
    if (!info) continue;
    if (!info.isDirectory()) throw new Error('Expected a plugin transaction directory: ' + path);
    if (!match) {
      await rm(path, { recursive: true, force: true });
      continue;
    }
    if (active.has(path)) continue;
    if (Number(match[1]) !== process.pid) {
      try {
        process.kill(Number(match[1]), 0);
        throw new Error('Another plugin update is in progress: ' + path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    checkDestination ??= (await protectRecordedSources(workspace, true)).check;
    await recover(workspace, path, checkDestination);
  }
}

/** A group decision supersedes the receipt-based decision used by standalone edits. */
export async function finishInstallPlugin(
  workspace: string,
  name: string,
  committed: boolean,
  check: (path: string) => void,
  lock: (workspace: string, name: string, use: () => Promise<void>) => Promise<void>,
) {
  if (!activeName.test(name)) throw new Error('Invalid participant in installation journal.');
  const directory = join(await projectTransactionsDirectory(workspace, false), name);
  if (!(await stateDirectoryExists(directory, false))) return;
  const bytes = await readOrdinary(join(directory, 'journal.json'));
  if (!bytes) throw new Error('Missing plugin journal at ' + directory);
  const journal: unknown = JSON.parse(bytes.toString());
  if (!validJournal(journal)) throw new Error('Invalid plugin journal at ' + directory);
  check(journal.target);
  const finish = async () => {
    if (committed) await prune(workspace, journal);
    else await restore(workspace, directory, journal);
  };
  // A terminated activation may still have a per-plugin claim. Reclaim
  // only dead owners, even on a frozen retry which will never reach planning.
  if (journal.packageName && !committed) await lock(workspace, journal.packageName, finish);
  else await finish();
  // Retain the recovery record until rollback has also released its claim.
  await discard(directory);
}

export async function updatePluginFiles(input: {
  workspace: string;
  target: string;
  packageName?: string;
  source?: string;
  original: OwnedFiles;
  incoming: OwnedFiles;
  after: OwnedFiles;
  removedDirectories: string[];
  createdDirectories: string[];
  pruneDirectories: string[];
  commit?: (files: OwnedFiles) => Promise<void>;
}) {
  const { workspace, target, original, incoming, source } = input;
  const packageName = input.packageName ?? null;
  const relativeTarget = relative(resolve(workspace), resolve(target)).split(sep).join('/');
  await workspaceInstallPath(workspace, InstallPathSchema.parse(relativeTarget));
  const root = await projectTransactionsDirectory(workspace, true);
  const directory = join(root, 'plugin-' + process.pid + '-' + randomUUID());
  const receipt = await readReceipt(workspace, packageName);
  const rootInfo = await entry(target);
  const journal: Journal = {
    version: 1,
    target: relativeTarget,
    packageName,
    original,
    incoming,
    receiptBefore: receipt && digest(receipt),
    inventoryAfter: source ? inventoryDigest(input.after) : null,
    rootBefore: rootInfo ? entryIdentityOf(rootInfo) : null,
    removedDirectories: input.removedDirectories,
    createdDirectories: input.createdDirectories,
    pruneDirectories: input.pruneDirectories,
  };
  if (!validJournal(journal)) throw new Error('Invalid plugin transaction for ' + target);
  const group = currentInstall(workspace);
  let enrolled = false;
  active.add(directory);
  try {
    await mkdir(directory, { mode: 0o700 });
    try {
      for (const [key, expected] of Object.entries(incoming)) {
        const next = snapshotName(directory, 'new', key);
        await copyFile(join(source!, key), next, constants.COPYFILE_EXCL);
        if ((await hashPluginFile(next)) !== expected) throw new Error('Staged plugin file changed: ' + key);
      }
      const handle = await open(join(directory, 'journal.pending'), 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(journal));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(join(directory, 'journal.pending'), join(directory, 'journal.json'));
      if (group) {
        await group.enroll('plugin', basename(directory));
        enrolled = true;
      }
      for (const [key, expected] of Object.entries(original)) {
        if (!(await liveEntry(target, key))?.isFile()) throw new Error('Plugin file changed: ' + key);
        const backup = snapshotName(directory, 'old', key);
        await mkdir(dirname(backup), { recursive: true });
        await takeOriginal(join(target, key), backup, expected, join(directory, 'copying-' + digest(key)));
      }
      for (const key of [...input.removedDirectories].sort((a, b) => b.length - a.length)) {
        if (!(await liveEntry(target, key))?.isDirectory()) throw new Error('Plugin directory changed: ' + key);
        await rmdir(join(target, key));
      }
      if (source) {
        if (!rootInfo) {
          await mkdir(dirname(target), { recursive: true });
          await createDirectory(target, directory, '');
        }
        for (const key of [...input.createdDirectories].sort((a, b) => a.length - b.length))
          await createDirectory(target, directory, key);
        await writeFile(join(directory, 'publishing'), '1', { flag: 'wx' });
        for (const key of Object.keys(incoming)) {
          if (await liveEntry(target, key)) throw new Error('Plugin file appeared during update: ' + key);
          await publish(snapshotName(directory, 'new', key), join(target, key), directory, key, false);
        }
      }
      await writeFile(join(directory, 'prepared'), '1', { flag: 'wx' });
      await input.commit?.(input.after);
    } catch (error) {
      if (!enrolled) await recover(workspace, directory);
      throw error;
    }
    if (group) return;
    await writeFile(join(directory, 'committed'), '1', { flag: 'wx' });
    await prune(workspace, journal);
    await discard(directory);
  } finally {
    active.delete(directory);
  }
}

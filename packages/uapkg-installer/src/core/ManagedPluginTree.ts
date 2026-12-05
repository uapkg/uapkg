import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type OwnedFiles = Record<string, string>;

async function hash(file: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

function missing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    if (!missing(err)) throw err;
  }
}

function validateKey(path: string): void {
  if (path.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git' || /[\\:\0]/.test(s)))
    throw new Error('Unsafe path in package file inventory: ' + path);
}

async function scan(root: string, snapshot: boolean): Promise<Map<string, 'file' | 'directory' | 'other'>> {
  const paths = new Map<string, 'file' | 'directory' | 'other'>();
  async function visit(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      if (entry.name.toLowerCase() === '.git') throw new Error('Protected Git checkout: ' + join(root, key));
      if (snapshot) validateKey(key);
      const kind = entry.isDirectory() && !entry.isSymbolicLink() ? 'directory' : entry.isFile() ? 'file' : 'other';
      if (snapshot && kind === 'other') throw new Error('Unsupported package file: ' + key);
      paths.set(key, kind);
      if (kind === 'directory') await visit(join(root, key), key + '/');
    }
  }
  const info = await stat(root);
  if (info && !info.isDirectory()) throw new Error('Invalid plugin directory: ' + root);
  if (info) await visit(root, '');
  return paths;
}

export async function packageFiles(source: string): Promise<OwnedFiles> {
  const files: OwnedFiles = Object.create(null);
  for (const [path, kind] of await scan(source, true))
    if (kind === 'file') files[path] = await hash(join(source, path));
  return files;
}

/** Change only owned files. Unrelated files and directories stay in place, including build output. */
export async function changePluginTree(
  target: string,
  before: OwnedFiles,
  source?: string,
  commit?: (files: OwnedFiles) => Promise<void>,
): Promise<OwnedFiles> {
  const after = source ? await packageFiles(source) : (Object.create(null) as OwnedFiles);
  const disk = await scan(target, false);
  const conflicts: string[] = [];
  const changed: string[] = [];
  const replaceDirectories = new Set<string>();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    validateKey(key);
    const oldHash = Object.hasOwn(before, key) ? before[key] : undefined;
    const newHash = Object.hasOwn(after, key) ? after[key] : undefined;
    if (oldHash === newHash) continue;
    let prefix = '';
    const blockedParent = key
      .split('/')
      .slice(0, -1)
      .some((segment) => {
        prefix = prefix ? prefix + '/' + segment : segment;
        // A previously owned file can become a directory after that file is
        // moved aside. Its own entry is independently checked below.
        return (
          disk.has(prefix) &&
          disk.get(prefix) !== 'directory' &&
          !(disk.get(prefix) === 'file' && Object.hasOwn(before, prefix) && !Object.hasOwn(after, prefix))
        );
      });
    const kind = disk.get(key);
    if (kind === 'directory' && newHash && !oldHash) {
      // A directory may become a file only when every entry is accounted for
      // by the old inventory. Empty or locally created directories are user
      // data too, so each directory must contain an owned file.
      const subtree = [...disk.entries()].filter(([path]) => path === key || path.startsWith(key + '/'));
      const convertible = subtree.every(([path, entryKind]) => {
        if (entryKind === 'file') return Object.hasOwn(before, path) && !Object.hasOwn(after, path);
        if (entryKind !== 'directory') return false;
        return subtree.some(
          ([owned, kind]) => kind === 'file' && owned.startsWith(path + '/') && Object.hasOwn(before, owned),
        );
      });
      if (blockedParent || !convertible) conflicts.push(key);
      else {
        changed.push(key);
        for (const [path, entryKind] of subtree) if (entryKind === 'directory') replaceDirectories.add(path);
      }
      continue;
    }
    if (
      blockedParent ||
      (kind && (kind !== 'file' || !oldHash || (await hash(join(target, key))) !== oldHash)) ||
      (!kind && oldHash && newHash)
    )
      conflicts.push(key);
    else if (kind || newHash) changed.push(key);
  }
  if (conflicts.length)
    throw new Error('Local files would be overwritten or removed at ' + target + ': ' + conflicts.sort().join(', '));
  await mkdir(dirname(target), { recursive: true });
  const backup = await mkdtemp(join(dirname(target), '.uapkg-update-'));
  const moved: string[] = [],
    created: string[] = [],
    createdDirectories: string[] = [],
    removedDirectories: string[] = [];
  let recovered = true;
  async function ensureDirectory(directory: string): Promise<void> {
    if (directory === dirname(target)) return;
    await ensureDirectory(dirname(directory));
    try {
      await mkdir(directory);
      createdDirectories.push(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(directory)).isDirectory()) throw error;
    }
  }
  try {
    // First move all removed/replaced owned files aside. This makes parent
    // file -> directory transitions possible independent of inventory order.
    for (const key of changed) {
      const path = join(target, key);
      if (disk.get(key) === 'file') {
        const saved = join(backup, key);
        await mkdir(dirname(saved), { recursive: true });
        await rename(path, saved);
        moved.push(key);
        if ((await hash(saved)) !== before[key]) throw new Error('Local file changed during update: ' + path);
      }
    }
    // rmdir fails closed if a local entry appeared after the initial scan.
    for (const key of [...replaceDirectories].sort((a, b) => b.length - a.length)) {
      await rmdir(join(target, key));
      removedDirectories.push(key);
    }
    if (source) {
      await ensureDirectory(target);
      for (const key of changed) {
        if (!Object.hasOwn(after, key)) continue;
        const path = join(target, key);
        await ensureDirectory(dirname(path));
        await copyFile(join(source, key), path, constants.COPYFILE_EXCL);
        created.push(key);
      }
    }
    await commit?.(after);
  } catch (err) {
    try {
      for (const key of created.reverse()) {
        if ((await hash(join(target, key))) !== after[key]) throw new Error('File edited during update: ' + key);
        await unlink(join(target, key));
      }
      for (const directory of createdDirectories.reverse()) await rmdir(directory);
      for (const key of removedDirectories.reverse()) await mkdir(join(target, key));
      for (const key of moved.reverse()) {
        // Never replace a file created by a user during recovery.
        await mkdir(dirname(join(target, key)), { recursive: true });
        await copyFile(join(backup, key), join(target, key), constants.COPYFILE_EXCL);
      }
    } catch (restoreError) {
      recovered = false;
      throw new Error('Restore local files from ' + backup + ': ' + String(restoreError), { cause: err });
    }
    throw err;
  } finally {
    if (recovered) await rm(backup, { recursive: true, force: true });
  }
  for (const key of [...disk.keys()].reverse()) {
    if (
      disk.get(key) === 'directory' &&
      !Object.keys(after).some((file) => key === file || key.startsWith(file + '/')) &&
      changed.some((path) => path.startsWith(key + '/'))
    )
      await removeEmpty(join(target, key));
  }
  if (!source) await removeEmpty(target);
  return after;
}

async function removeEmpty(path: string) {
  try {
    await rmdir(path);
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}

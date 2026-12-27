import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { updatePluginFiles } from '#installer/core/PluginTransaction.ts';

export type OwnedFiles = Record<string, string>;

async function hash(file: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export { hash as hashPluginFile };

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

function safeInventoryKey(path: string): boolean {
  return path.split('/').every((s) => s && s !== '.' && s !== '..' && s.toLowerCase() !== '.git' && !/[\\:\0]/.test(s));
}

function validateKey(path: string): void {
  if (!safeInventoryKey(path)) throw new Error('Unsafe path in package file inventory: ' + path);
}

export function isOwnedFiles(value: unknown): value is OwnedFiles {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([path, digest]) => safeInventoryKey(path) && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest),
    )
  );
}

async function scan(
  root: string,
  snapshot: boolean,
  protectState = false,
): Promise<Map<string, 'file' | 'directory' | 'other'>> {
  const paths = new Map<string, 'file' | 'directory' | 'other'>();
  async function visit(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      if (entry.name.toLowerCase() === '.git') throw new Error('Protected Git repository: ' + join(root, key));
      if (protectState && entry.name.toLowerCase() === '.uapkg')
        throw new Error('Protected project data at ' + join(root, key));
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

export async function packageFiles(source: string, include?: (path: string) => boolean): Promise<OwnedFiles> {
  const files: OwnedFiles = Object.create(null);
  for (const [path, kind] of await scan(source, true))
    if (kind === 'file' && (!include || include(path))) files[path] = await hash(join(source, path));
  return files;
}

/** A directory switch must account for every file, including unrelated files ordinarily left in place by updates. */
export async function changedPluginEntries(
  target: string,
  owned: OwnedFiles,
  mode: 'managed' | 'exact' | 'recover' = 'managed',
) {
  // Recovery verifies packaged .uapkg/ hooks against a trusted snapshot, without moving any files.
  const disk = await scan(target, false, mode !== 'recover');
  const conflicts = new Set<string>();
  // With no manifest or original directory identity, even extra empty folders distinguish a replacement.
  const expectedFolders = new Set<string>();
  if (mode !== 'managed') {
    for (const path of Object.keys(owned)) {
      for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
        expectedFolders.add(path.slice(0, slash));
      }
    }
  }
  for (const [key, kind] of disk) {
    if (kind === 'directory') {
      if (mode !== 'managed' && !expectedFolders.has(key)) conflicts.add(key);
    } else if (kind !== 'file' || !Object.hasOwn(owned, key)) conflicts.add(key);
  }
  for (const [key, expected] of Object.entries(owned)) {
    validateKey(key);
    if (disk.get(key) !== 'file' || (await hash(join(target, key))) !== expected) conflicts.add(key);
  }
  return [...conflicts].sort().map((path) => ({ path, kind: disk.get(path) }));
}

export async function assertCleanPluginTree(target: string, owned: OwnedFiles): Promise<void> {
  const conflicts = await changedPluginEntries(target, owned);
  if (conflicts.length)
    throw new Error(`Files changed in "${target}": ${conflicts.map((entry) => entry.path).join(', ')}.`);
}

export class PluginTreeConflict extends Error {
  readonly paths: string[];
  readonly canDiscard: boolean;
  constructor(target: string, paths: string[], canDiscard: boolean) {
    super('Local files would be overwritten or removed at ' + target + ': ' + paths.join(', '));
    this.paths = paths;
    this.canDiscard = canDiscard;
  }
}

/** Change only owned files. Unrelated files and directories stay in place, including build output. */
export async function changePluginTree(
  target: string,
  before: OwnedFiles,
  source?: string,
  commit?: (files: OwnedFiles) => Promise<void>,
  options?: {
    dryRun?: boolean;
    discardConflictingEdits?: boolean;
    onDiscardEdit?: (path: string) => void;
    checkChangedPath?: (path: string) => void;
    onChange?: (path: string, action: 'delete' | 'write') => void;
  },
  context?: { workspace: string; packageName: string; expected?: OwnedFiles },
): Promise<OwnedFiles> {
  const after = source ? await packageFiles(source) : (Object.create(null) as OwnedFiles);
  if (context?.expected && !isDeepStrictEqual(after, context.expected))
    throw new Error('The staged plugin changed: ' + target);
  const disk = await scan(target, false);
  const conflicts: string[] = [];
  const changed: string[] = [];
  const observed = new Map<string, string>();
  let canDiscard = true;
  const replaceDirectories = new Set<string>();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    validateKey(key);
    const oldHash = Object.hasOwn(before, key) ? before[key] : undefined;
    const newHash = Object.hasOwn(after, key) ? after[key] : undefined;
    if (oldHash === newHash) continue;
    options?.checkChangedPath?.(key);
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
      if (blockedParent || !convertible) {
        conflicts.push(key);
        canDiscard = false;
      } else {
        changed.push(key);
        for (const [path, entryKind] of subtree) if (entryKind === 'directory') replaceDirectories.add(path);
      }
      continue;
    }
    if (blockedParent || (kind && kind !== 'file')) {
      conflicts.push(key);
      canDiscard = false;
      continue;
    }
    const current = kind === 'file' ? await hash(join(target, key)) : undefined;
    // Removing a patch may encounter a file already reverted to its upstream contents.
    if (options && current === newHash) continue;
    if (!kind && !newHash) continue;
    if (current !== oldHash) {
      if (!options?.discardConflictingEdits) {
        conflicts.push(key);
        continue;
      }
      options.onDiscardEdit?.(key);
    }
    changed.push(key);
    if (current !== undefined) observed.set(key, current);
  }
  if (conflicts.length) throw new PluginTreeConflict(target, conflicts.sort(), canDiscard);
  for (const key of changed) options?.onChange?.(key, Object.hasOwn(after, key) ? 'write' : 'delete');
  if (options?.dryRun) return after;
  const incoming: OwnedFiles = Object.create(null);
  const createdDirectories = new Set<string>();
  for (const key of changed) {
    if (!Object.hasOwn(after, key)) continue;
    incoming[key] = after[key];
    for (let parent = posix.dirname(key); parent !== '.'; parent = posix.dirname(parent)) {
      if (disk.get(parent) !== 'directory') createdDirectories.add(parent);
    }
  }
  const pruneDirectories = [...disk.keys()]
    .reverse()
    .filter(
      (key) =>
        disk.get(key) === 'directory' &&
        !Object.keys(after).some((file) => key === file || key.startsWith(file + '/')) &&
        changed.some((path) => path.startsWith(key + '/')),
    );
  await updatePluginFiles({
    workspace: context?.workspace ?? dirname(target),
    target,
    packageName: context?.packageName,
    source,
    original: Object.fromEntries(observed),
    incoming,
    after,
    removedDirectories: [...replaceDirectories],
    createdDirectories: [...createdDirectories],
    pruneDirectories,
    commit,
  });
  return after;
}

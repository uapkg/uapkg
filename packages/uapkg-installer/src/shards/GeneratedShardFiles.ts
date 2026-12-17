import { lstat, mkdir, mkdtemp, rename, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256, stableStringify, stateDirectoryExists } from '@uapkg/common';
import { changedPluginEntries, packageFiles, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';

const marker = '.uapkg-generated';
const signature = (hashes: OwnedFiles) => sha256(stableStringify(hashes)) + '\n';
const hashes = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));

/** The portable inventory covers the same marker that protects refresh and cleanup. */
export function generatedTreeFiles(files: Record<string, string>): Record<string, string> {
  return Object.keys(files).length ? { ...files, [marker]: signature(hashes(files)) } : {};
}

export async function verifyGeneratedTree(root: string, files: Record<string, string>) {
  const expected = hashes(generatedTreeFiles(files));
  await stateDirectoryExists(root, false);
  const conflicts = await changedPluginEntries(root, expected, 'exact');
  if (conflicts.length)
    throw new Error('Missing, modified or unexpected shard binding at ' + join(root, conflicts[0]!.path));
  return Object.keys(expected);
}

/** Replace only complete, unchanged uapkg output trees. Never adopt an existing plugin. */
export async function planGeneratedTree(root: string, files: Record<string, string>) {
  const create = Object.keys(files).length > 0;
  const exists = await stateDirectoryExists(root, false);
  const next = hashes(files);
  const expected = signature(next);
  let original: OwnedFiles | undefined;
  if (exists) {
    original = await packageFiles(root);
    const { [marker]: saved, ...current } = original;
    if (!saved && !create) return async () => {};
    if (saved !== sha256(signature(current)))
      throw new Error('Refusing to replace unowned or modified shard files at ' + root);
    if (saved === sha256(expected)) return async () => {};
  } else if (!create) return async () => {};

  return async () => {
    // Recheck both parents, including the workspace itself for a generated Source module.
    await stateDirectoryExists(dirname(dirname(root)), true);
    await stateDirectoryExists(dirname(root), true);
    const stage = await mkdtemp(join(dirname(root), '.uapkg-shards-'));
    const fresh = join(stage, 'new');
    const previous = join(stage, 'old');
    try {
      if (create) {
        for (const [name, content] of Object.entries({ ...files, [marker]: expected })) {
          const path = join(fresh, name);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content, { flag: 'wx' });
          // Publishing one new wrapper must not invalidate every unrelated object file.
          // Keep independent files and copy only timestamps from verified identical bytes.
          if (original && Object.hasOwn(next, name) && original[name] === next[name]) {
            const prior = await lstat(join(root, name));
            await utimes(path, prior.atime, prior.mtime);
          }
        }
      }
      if (original) await rename(root, previous);
      try {
        // The user may have changed the tree while we staged the new files.
        if (original && (await changedPluginEntries(previous, original, 'exact')).length)
          throw new Error('Shard output changed during installation at ' + root);
        if (create) await rename(fresh, root);
      } catch (error) {
        if (original) await rename(previous, root);
        throw error;
      }
      if (original) await rm(previous, { recursive: true });
    } finally {
      await rm(fresh, { recursive: true, force: true });
      // Preserve the backup if restoration failed.
      await rmdir(stage).catch(() => {});
    }
  };
}

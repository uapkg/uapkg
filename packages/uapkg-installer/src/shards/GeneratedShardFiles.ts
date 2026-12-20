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

// Only the generated rules plugin can own an Unreal build destination. Never
// follow a redirected build directory or extend this exception to bindings.
async function hasBuildProducts(root: string) {
  const binaries = await stateDirectoryExists(join(root, 'Binaries'), false);
  const intermediate = await stateDirectoryExists(join(root, 'Intermediate'), false);
  return binaries || intermediate;
}
const entry = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
const rulesFile = (path: string) => !/^(?:Binaries|Intermediate)(?:\/|$)/.test(path);

export async function verifyGeneratedTree(root: string, files: Record<string, string>, rulesPlugin = false) {
  const expected = hashes(generatedTreeFiles(files));
  await stateDirectoryExists(root, false);
  const built = rulesPlugin && (await hasBuildProducts(root));
  if (rulesPlugin && !Object.keys(expected).length && (await entry(join(root, marker)))?.isFile())
    expected[marker] = sha256(signature({}));
  const conflicts = (await changedPluginEntries(root, expected, 'exact')).filter(
    (item) => !built || rulesFile(item.path),
  );
  if (conflicts.length)
    throw new Error('Missing, modified or unexpected shard binding at ' + join(root, conflicts[0]!.path));
  return Object.keys(files).length ? Object.keys(expected) : [];
}

// UBT keeps Binaries and Intermediate under the plugin, sometimes with open
// handles. Move only the verified source, descriptor and marker. Leave any
// unexpected replacement untouched and retain the backup if rollback fails.
async function publishBuiltRules(
  root: string,
  original: OwnedFiles,
  previous: string,
  fresh: string,
  next: OwnedFiles,
) {
  const entries = (files: OwnedFiles) => new Set([...Object.keys(files).map((path) => path.split('/')[0]), marker]);
  const moves: [string, string][] = [];
  async function move(from: string, to: string, rollback = false) {
    if (await entry(to)) throw new Error('Refusing to overwrite an unexpected shard output at ' + to);
    await rename(from, to);
    if (!rollback) moves.push([from, to]);
  }
  await mkdir(previous);
  try {
    for (const path of entries(original)) await move(join(root, path), join(previous, path));
    if ((await changedPluginEntries(previous, original, 'exact')).length)
      throw new Error('Shard rules changed during installation at ' + root);
    for (const path of entries(next)) await move(join(fresh, path), join(root, path));
  } catch (error) {
    for (const [from, to] of moves.reverse()) await move(to, from, true);
    await rmdir(previous);
    throw error;
  }
  await rm(previous, { recursive: true });
}

/** Replace only complete, unchanged uapkg output trees. Never adopt an existing plugin. */
export async function planGeneratedTree(root: string, files: Record<string, string>, rulesPlugin = false) {
  const create = Object.keys(files).length > 0;
  const exists = await stateDirectoryExists(root, false);
  const built = exists && rulesPlugin && (await hasBuildProducts(root));
  const next = hashes(files);
  const expected = signature(next);
  let original: OwnedFiles | undefined;
  if (exists) {
    original = await packageFiles(root, built ? rulesFile : undefined);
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
      if (create || built) {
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
      // Once UBT has built the plugin, swap just the verified files. Its
      // DLLs may be open. An empty marker lets the next install safely reuse
      // the directory after the final shard is removed.
      if (built && original) {
        await stateDirectoryExists(root, false);
        await publishBuiltRules(root, original, previous, fresh, next);
        return;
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

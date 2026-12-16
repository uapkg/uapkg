import { readlink, realpath, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

/** A staged link's contents are relative to its final physical parent, never its staging area. */
export function directoryLinker(windows = process.platform === 'win32') {
  let junctions = false;
  return async (source: string, path: string, finalParent?: string) => {
    const target = relative(finalParent ?? (await realpath(dirname(path))), source);
    if (isAbsolute(target)) throw new Error('A directory link must be on the same drive as its source: ' + path);
    if (!junctions) {
      try {
        await symlink(target || '.', path, 'dir');
        return;
      } catch (error) {
        if (!windows || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        junctions = true;
      }
    }
    // Junctions require an absolute path. Both creates are exclusive even if the entry is dangling.
    await symlink(source, path, 'junction');
  };
}

export const createDirectoryLink = directoryLinker();

/** Resolve the direct target without following the final entry, including when its source is missing. */
export async function directoryLinkTarget(path: string, finalParent?: string) {
  const target = resolve(finalParent ?? (await realpath(dirname(path))), await readlink(path));
  // A recorded checkout can disappear, but redirects at its old location are never ours.
  const physical = await realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (physical && relative(target, physical)) throw new Error('Directory link target has been redirected: ' + target);
  return target;
}

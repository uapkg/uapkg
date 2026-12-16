import { lstat, realpath } from 'node:fs/promises';
import { join, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { InstallPath } from '@uapkg/common-schema';
import { SHARD_MANAGED_PATHS } from '@uapkg/package-manifest-schema';

export function containsPath(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

/** Protect the shard cache, build helper and index, including a package trying to own their parent. */
export function overlapsShardStorage(root: string, target: string) {
  const candidate = target.toLowerCase();
  return SHARD_MANAGED_PATHS.some((folder) => {
    const reserved = join(root, folder).toLowerCase();
    return containsPath(reserved, candidate) || containsPath(candidate, reserved);
  });
}

/** Resolve a package destination against the workspace, including existing linked parent directories. */
export async function workspaceInstallPath(workspace: string, installPath: InstallPath): Promise<string> {
  const target = await workspaceInstallEntry(workspace, installPath);
  try {
    if ((await lstat(target)).isSymbolicLink()) throw new Error('Install path is a symbolic link: ' + target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return target;
}

/** Validate all parents without following the final directory entry. Callers must verify that entry's ownership. */
export async function workspaceInstallEntry(workspace: string, installPath: InstallPath): Promise<string> {
  const root = resolve(workspace);
  const target = resolve(root, installPath);
  if (isAbsolute(installPath) || !relative(root, target) || !containsPath(root, target))
    throw new Error('Install path is outside the workspace: ' + target);
  if (
    overlapsShardStorage(root, target) ||
    relative(root, target)
      .split(sep)
      .some(
        (part) =>
          ['.git', '.uapkg'].includes(part.toLowerCase()) ||
          (process.platform === 'win32' && (part.includes(':') || /[. ]$/.test(part))),
      )
  )
    throw new Error('Reserved plugin installation path: ' + target);
  for (let ancestor = dirname(target); relative(root, ancestor); ancestor = dirname(ancestor)) {
    try {
      if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('Install parent is a symbolic link: ' + ancestor);
      await lstat(join(ancestor, '.git'));
      throw new Error(
        `The install path is inside another Git repository at "${ancestor}". Choose a separate plugin install path in uapkg.json.`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const physicalRoot = await realpath(root);
  let parent = dirname(target);
  while (true) {
    try {
      if (!containsPath(physicalRoot, await realpath(parent)))
        throw new Error('Install parent is outside the workspace: ' + parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root) throw error;
      parent = dirname(parent);
    }
  }
  return target;
}

import { lstat, realpath } from 'node:fs/promises';
import { join, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { InstallPath } from '@uapkg/common-schema';

function outside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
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
  if (target === root || outside(root, target)) throw new Error('Install path is outside the workspace: ' + target);
  if (
    relative(root, target)
      .split(sep)
      .some((part) => ['.git', '.uapkg'].includes(part.toLowerCase()))
  )
    throw new Error('Reserved plugin installation path: ' + target);
  for (let ancestor = dirname(target); ancestor !== root; ancestor = dirname(ancestor)) {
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
      if (outside(physicalRoot, await realpath(parent)))
        throw new Error('Install parent is outside the workspace: ' + parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root) throw error;
      parent = dirname(parent);
    }
  }
  return target;
}

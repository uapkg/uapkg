import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import type { InstallPath } from '@uapkg/common-schema';
import { readPluginPackageName } from '#installer/core/LocalPluginCheckout.ts';
import { workspaceInstallEntry } from '#installer/core/WorkspaceInstallPath.ts';

export type ObservedPluginLink =
  | { state: 'missing' | 'file' }
  | { state: 'folder'; packageName?: string }
  | { state: 'linked' | 'redirected' | 'unconfigured' | 'dangling' | 'non-directory'; actual: string }
  | { state: 'unreadable'; reason: string };

function missing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

/** Report the actual directory entry, independently of install receipts. No install or recovery is performed. */
export async function observePluginLink(
  workspace: string,
  installPath: InstallPath,
  local?: string,
): Promise<ObservedPluginLink | undefined> {
  try {
    const path = await workspaceInstallEntry(workspace, installPath);
    const entry = await lstat(path);
    if (!entry.isSymbolicLink()) {
      if (!local) return;
      return entry.isDirectory()
        ? { state: 'folder', packageName: await readPluginPackageName(path) }
        : { state: 'file' };
    }
    const root = await realpath(workspace);
    const target = resolve(dirname(path), await readlink(path));
    const actual = relative(root, target).split(sep).join('/') || '.';
    try {
      if (!(await stat(path)).isDirectory()) return { state: 'non-directory', actual };
    } catch (error) {
      if (missing(error)) return { state: 'dangling', actual };
      throw error;
    }
    if (!local) return { state: 'unconfigured', actual };
    const configured = await realpath(resolve(workspace, local)).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    const matches = configured && relative(configured, await realpath(path)) === '';
    return { state: matches ? 'linked' : 'redirected', actual };
  } catch (error) {
    if (missing(error)) return local ? { state: 'missing' } : undefined;
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

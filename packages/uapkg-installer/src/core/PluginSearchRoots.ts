import { readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';

/** Keep the declared paths for diagnostics, including aliases in AdditionalPluginDirectories. */
export async function declaredPluginRoots(workspace: string, portable = false) {
  if (portable) workspace = await realpath(workspace);
  const roots = [resolve(workspace, 'Plugins')];
  const files = (await readdir(workspace, { withFileTypes: true })).filter(
    (file) => file.isFile() && /\.uproject$/i.test(file.name),
  );
  if (files.length === 1) {
    const text = await readFile(join(workspace, files[0]!.name), 'utf8');
    const additional: unknown = JSON.parse(text.replace(/^\uFEFF/, '')).AdditionalPluginDirectories;
    if (Array.isArray(additional))
      for (const dir of additional) {
        if (typeof dir !== 'string' || !dir.trim()) continue;
        const path = resolve(workspace, dir);
        if (portable && (isAbsolute(dir) || !containsPath(workspace, path))) continue;
        roots.push(path);
      }
  }
  return roots;
}

export async function pluginSearchRoots(workspace: string, portable = false) {
  const roots = await declaredPluginRoots(workspace, portable);
  // Use lexical paths for portable checkouts. A directory alias cannot make a plugin discoverable on another machine.
  if (portable) return roots;
  return Promise.all(
    roots.map((path) =>
      realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return path;
      }),
    ),
  );
}

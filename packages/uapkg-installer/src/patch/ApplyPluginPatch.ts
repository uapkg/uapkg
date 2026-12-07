import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { applyPatch, createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { descriptorPatchIssue } from '#installer/patch/PatchDescriptor.ts';
import {
  assertPatchBase,
  parsePluginPatch,
  patchHash,
  patchTreePath,
  type PatchBase,
  type PatchFile,
} from '@uapkg/package-manifest';

const METADATA = /^(?:uapkg\.json|uapkg\.lock)$/i;

export function protectedPatchPath(path: string): boolean {
  return METADATA.test(path);
}

export function textPatch(path: string, before: Buffer | null, after: Buffer | null): string {
  const original = before ? 'a/' + path : '/dev/null';
  const changed = after ? 'b/' + path : '/dev/null';
  let header = 'diff --git a/' + path + ' b/' + path + '\n';
  if (!before) header += 'new file mode 100644\n';
  if (!after) header += 'deleted file mode 100644\n';
  if (!(before?.length || after?.length)) return header;
  return (
    header +
    createTwoFilesPatch(original, changed, before?.toString('utf8') ?? '', after?.toString('utf8') ?? '', '', '', {
      headerOptions: FILE_HEADERS_ONLY,
    })
  );
}

export function applyPatchFile(file: PatchFile, before: Buffer | null, packageName: string): Buffer | null {
  if (protectedPatchPath(file.path))
    throw new Error(
      `A patch cannot change the plugin's ${file.path}.\nFor dependency changes, edit the project's uapkg.json. To change the plugin's own package settings, update its source and use that version.`,
    );
  const upstream = before ? patchHash(before) : null;
  if (upstream !== file.before) {
    let difference = `The patch expects different contents for "${file.path}" in the plugin version in uapkg.lock.`;
    if (!file.before)
      difference = `The patch adds "${file.path}", but the plugin version in uapkg.lock already contains this file.`;
    if (!upstream)
      difference = `The patch expects "${file.path}" to exist, but the plugin version in uapkg.lock does not contain it.`;
    throw new Error(
      difference +
        `\nUse a patch made for this version. To create one, edit an unpatched installation of ${packageName} and run "uapkg patch update ${packageName}".`,
    );
  }
  let after: Buffer | null;
  if (file.binary) {
    after = file.after ? Buffer.from(file.body.trimEnd(), 'base64') : null;
  } else {
    const patched = applyPatch(before?.toString('utf8') ?? '', file.body, { autoConvertLineEndings: false });
    if (patched === false) throw new Error('Patch hunk did not apply: ' + file.path);
    after = file.after ? Buffer.from(patched) : null;
    if (textPatch(file.path, before, after) !== file.body)
      throw new Error('Patch has invalid headers or content for ' + file.path);
  }
  if ((after ? patchHash(after) : null) !== file.after) throw new Error('Patched file hash differs: ' + file.path);
  const problem = descriptorPatchIssue(file.path, before, after, file.binary);
  if (problem) throw new Error(file.path + ': ' + problem);
  return after;
}

/** The caller supplies private verified staging. The upstream copy and the live installation are never patched in place. */
export async function applyPluginPatch(root: string, text: string, expectedBase: PatchBase): Promise<void> {
  const patch = parsePluginPatch(text);
  assertPatchBase(patch.base, expectedBase);
  // Removing old entries first also permits a directory to become a file, and vice versa.
  const ordered = [
    ...patch.files.filter((file) => file.after === null),
    ...patch.files.filter((file) => file.after !== null),
  ];
  for (const file of ordered) {
    const path = await patchTreePath(root, file.path);
    let before: Buffer | null = null;
    let mode: number | undefined;
    try {
      mode = (await lstat(path)).mode;
      before = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const after = applyPatchFile(file, before, expectedBase.name);
    if (!after) {
      await unlink(path);
      for (let parent = dirname(path); parent !== resolve(root); parent = dirname(parent)) {
        try {
          await rmdir(parent);
        } catch (error) {
          if (['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) break;
          throw error;
        }
      }
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    // Replace the directory entry instead of modifying a potentially hard-linked upstream inode.
    const temporary = path + '.uapkg-patch-' + randomUUID();
    const handle = await open(temporary, 'wx', mode);
    try {
      try {
        await handle.writeFile(after);
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}

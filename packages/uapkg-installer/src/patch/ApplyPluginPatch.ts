import type { DiagnosticBag } from '@uapkg/diagnostics';
import type { InstallerOptions } from '#installer/contracts/InstallerTypes.ts';
import type { LockDependency } from '@uapkg/package-manifest-schema';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { applyPatch, createTwoFilesPatch, FILE_HEADERS_ONLY, formatPatch, parsePatch, reversePatch } from 'diff';
import { descriptorPatchIssue, isRootDescriptor } from '#installer/patch/PatchDescriptor.ts';
import {
  assertPatchBase,
  readProjectPatch,
  patchBase,
  parsePluginPatch,
  patchHash,
  patchTreePath,
  PatchPathShapeError,
  type PatchBase,
  type PatchFile,
} from '@uapkg/package-manifest';

const METADATA = /^(?:uapkg\.json|uapkg\.lock)$/i;

/** A patch whose changes conflict with the verified upstream files. */
export class PatchConflictError extends Error {}

export function protectedPatchPath(path: string): boolean {
  return METADATA.test(path);
}

export function textPatch(path: string, before: Buffer | null, after: Buffer | null): string {
  const original = before ? 'a/' + path : '/dev/null';
  const changed = after ? 'b/' + path : '/dev/null';
  const header = gitPatchHeader(path, before !== null, after !== null);
  if (!(before?.length || after?.length)) return header;
  return (
    header +
    createTwoFilesPatch(original, changed, before?.toString('utf8') ?? '', after?.toString('utf8') ?? '', '', '', {
      headerOptions: FILE_HEADERS_ONLY,
    })
  );
}

function gitPatchHeader(path: string, hasBefore: boolean, hasAfter: boolean): string {
  let header = 'diff --git a/' + path + ' b/' + path + '\n';
  if (!hasBefore) header += 'new file mode 100644\n';
  if (!hasAfter) header += 'deleted file mode 100644\n';
  return header;
}

/** A different preimage prevents replay, but the patch still has to describe exactly this file. */
function checkConflictingDiff(file: PatchFile): void {
  if (file.binary) return; // parsePluginPatch already verified the complete binary body.
  const header = gitPatchHeader(file.path, file.before !== null, file.after !== null);
  const parsed = parsePatch(file.body);
  if ((!file.before || !file.after) && parsed.length === 1) {
    // Additions and deletions carry their whole contents. Verify their hash even if the destination conflicts.
    const patch = file.before ? reversePatch(parsed[0]!) : parsed[0]!;
    const contents = applyPatch('', patch, { autoConvertLineEndings: false });
    if (contents !== false) {
      const bytes = Buffer.from(contents);
      if (textPatch(file.path, file.before ? bytes : null, file.after ? bytes : null) === file.body) {
        if (patchHash(bytes) !== (file.before ?? file.after))
          throw new Error('Patch content hash differs: ' + file.path);
        return;
      }
    }
    throw new Error('Patch has invalid headers or content for ' + file.path);
  }
  if (parsed.length === 1 && parsed[0]!.hunks.length) {
    const diff = formatPatch(
      {
        oldFileName: file.before ? 'a/' + file.path : '/dev/null',
        newFileName: file.after ? 'b/' + file.path : '/dev/null',
        oldHeader: '',
        newHeader: '',
        hunks: parsed[0]!.hunks,
      },
      FILE_HEADERS_ONLY,
    );
    if (header + diff === file.body) return;
  }
  throw new Error('Patch has invalid headers or content for ' + file.path);
}

function checkPatchFileAllowed(file: PatchFile): void {
  if (protectedPatchPath(file.path))
    throw new Error(
      `A patch cannot change the plugin's ${file.path}.\nFor dependency changes, edit the project's uapkg.json. To change the plugin's own package settings, update its source and use that version.`,
    );
  if (isRootDescriptor(file.path) && (!file.before || !file.after || file.binary))
    throw new Error(file.path + ': plugin descriptors require an in-place text edit');
}

export function applyPatchFile(file: PatchFile, before: Buffer | null, packageName: string): Buffer | null {
  checkPatchFileAllowed(file);
  const upstream = before ? patchHash(before) : null;
  if (upstream !== file.before) {
    let difference = `The patch expects different contents for "${file.path}" in the plugin version in uapkg.lock.`;
    if (!file.before)
      difference = `The patch adds "${file.path}", but the plugin version in uapkg.lock already contains this file.`;
    if (!upstream)
      difference = `The patch expects "${file.path}" to exist, but the plugin version in uapkg.lock does not contain it.`;
    throw new PatchConflictError(
      difference +
        `\nUse a patch made for this version. To create one, edit an unpatched installation of ${packageName} and run "uapkg patch update ${packageName}".`,
    );
  }
  let after: Buffer | null;
  if (file.binary) {
    after = file.after ? Buffer.from(file.body.trimEnd(), 'base64') : null;
  } else {
    const patched = applyPatch(before?.toString('utf8') ?? '', file.body, { autoConvertLineEndings: false });
    if (patched === false) throw new PatchConflictError('Patch hunk did not apply: ' + file.path);
    after = file.after ? Buffer.from(patched) : null;
    if (textPatch(file.path, before, after) !== file.body)
      throw new Error('Patch has invalid headers or content for ' + file.path);
  }
  if ((after ? patchHash(after) : null) !== file.after) throw new Error('Patched file hash differs: ' + file.path);
  const problem = descriptorPatchIssue(file.path, before, after, file.binary);
  if (problem) throw new Error(file.path + ': ' + problem);
  return after;
}

export async function applyLockedPatch(
  workspace: string,
  root: string,
  release: { packageName: string; registryId?: string },
  entry: LockDependency,
  checkRemainingEntriesOnConflict = false,
) {
  const locked = entry.patch;
  if (!locked) return;
  const saved = await readProjectPatch(workspace, locked.path);
  const binaries = Object.entries(saved.binaryDigests);
  if (
    saved.digest !== locked.digest ||
    saved.base.registryId !== locked.registryId ||
    binaries.length !== Object.keys(locked.binaryDigests).length ||
    binaries.some(([file, hash]) => !Object.hasOwn(locked.binaryDigests, file) || locked.binaryDigests[file] !== hash)
  )
    throw new Error(
      `Patch "${locked.path}" changed while preparing ${release.packageName}. Run "uapkg install" to verify the current file and update uapkg.lock.`,
    );
  await applyPluginPatch(
    root,
    saved.text,
    patchBase(release.packageName, entry, release.registryId),
    checkRemainingEntriesOnConflict,
  );
}

/** Both package kinds may fall back only after a validated patch conflicts with verified upstream bytes. */
export async function handlePatchConflict(
  error: unknown,
  diagnostics: DiagnosticBag,
  packageName: string,
  locked: LockDependency,
  options: Pick<InstallerOptions, 'ignorePatchFailures' | 'suggestIgnorePatchFailures'>,
  restorePristine: () => Promise<void>,
): Promise<boolean> {
  if (!(error instanceof PatchConflictError) || !locked.patch) throw error;
  const selector = `${packageName}@${locked.git?.commit ?? locked.version}`;
  const data = { packageName, selector, path: locked.patch.path, reason: error.message };
  if (!options.ignorePatchFailures) {
    if (!options.suggestIgnorePatchFailures) throw error;
    diagnostics.addError(
      'PROJECT_PATCH_APPLY_CONFLICT',
      `Cannot apply patch "${locked.patch.path}" to ${selector}. ${error.message}`,
      data,
      'To use the verified upstream package without this patch for this run, rerun this command with --ignore-patch-failures.',
    );
    return false;
  }
  await restorePristine();
  diagnostics.addWarning(
    'PROJECT_PATCH_APPLY_SKIPPED',
    `Installed ${selector} without patch "${locked.patch.path}". ${error.message}`,
    data,
  );
  return true;
}

/** The caller supplies private verified staging. The upstream copy and the live installation are never patched in place. */
export async function applyPluginPatch(
  root: string,
  text: string,
  expectedBase: PatchBase,
  checkRemainingEntriesOnConflict = false,
): Promise<void> {
  const patch = parsePluginPatch(text);
  assertPatchBase(patch.base, expectedBase);
  // Removing old entries first also permits a directory to become a file, and vice versa.
  const ordered = [
    ...patch.files.filter((file) => file.after === null),
    ...patch.files.filter((file) => file.after !== null),
  ];
  let firstConflict: PatchConflictError | undefined;
  for (const file of ordered) {
    let path: string;
    let mode: number | undefined;
    let after: Buffer | null;
    try {
      path = await patchTreePath(root, file.path);
      let before: Buffer | null = null;
      try {
        mode = (await lstat(path)).mode;
        before = await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      after = applyPatchFile(file, before, expectedBase.name);
    } catch (error) {
      if (
        !checkRemainingEntriesOnConflict ||
        !(error instanceof PatchConflictError || error instanceof PatchPathShapeError)
      )
        throw error;
      checkPatchFileAllowed(file);
      checkConflictingDiff(file);
      firstConflict ??= new PatchConflictError(error.message);
      continue;
    }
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
  if (firstConflict) throw firstConflict;
}

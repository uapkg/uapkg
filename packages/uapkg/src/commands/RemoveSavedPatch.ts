import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useForce } from '@uapkg/common';
import { VersionRangeSchema, type PackageName } from '@uapkg/common-schema';
import { observePluginLink, patchRemovalInstallPath, pluginInstallPath } from '@uapkg/installer';
import {
  assertProjectPatchLocation,
  assertPatchOutsidePluginDirectories,
  ManifestInstallWriter,
  patchTreePath,
  readProjectPatch,
} from '@uapkg/package-manifest';
import {
  PATCHED_LOCKFILE_VERSION,
  patchSelector,
  splitPatchSelector,
  type Lockfile,
  type ProjectManifest,
} from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';

const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

async function projectText(cwd: string, file: string) {
  const path = await patchTreePath(cwd, file);
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

export async function removeSavedPatch(
  root: CompositionRoot,
  name: PackageName,
  manifest: ProjectManifest,
  lock: Lockfile | null,
  manifestText: string,
  lockText: string | null,
  dryRun = false,
) {
  const mapped = Object.entries(manifest.patchedDependencies ?? {});
  const declarations = mapped.filter(([selector]) => splitPatchSelector(selector)?.name === name);
  const entry = lock && Object.hasOwn(lock.packages, name) ? lock.packages[name] : undefined;
  if (!entry?.patch && !declarations.length)
    return { message: `There is no saved project patch for ${name}.`, removed: false, dryRun };
  const installedPath =
    entry?.patch || !lock
      ? await patchRemovalInstallPath(root.cwd, name, pluginInstallPath(name, lock, manifest))
      : undefined;

  const remaining = mapped.filter(([selector]) => splitPatchSelector(selector)?.name !== name);
  const retainedPaths = new Set(remaining.map(([, file]) => pathKey(file)));
  for (const [other, item] of Object.entries(lock?.packages ?? {}))
    if (other !== name && item.patch) retainedPaths.add(pathKey(item.patch.path));
  // A declaration can change before the next install. Both paths may still be in use by this package.
  const candidates = new Map<string, { file: string; selectors: Set<string> }>();
  const owned = entry?.patch
    ? [...declarations, [patchSelector(name, entry), entry.patch.path] as const]
    : declarations;
  for (const [selector, file] of owned) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    const candidate = candidates.get(key) ?? { file, selectors: new Set<string>() };
    const target = splitPatchSelector(selector)!;
    candidate.selectors.add(target.name + '@' + target.revision);
    if (file.endsWith('.patch')) candidate.file = file;
    candidates.set(key, candidate);
  }
  const edits: { name: string; expected: string | null; contents: string | null }[] = [];
  const kept: string[] = [];
  for (const { file, selectors } of candidates.values()) {
    if (retainedPaths.has(pathKey(file))) {
      kept.push(`${file} is also referenced by another package.`);
      continue;
    }
    try {
      assertProjectPatchLocation(root.cwd, file, manifest, lock ?? { lockfileVersion: 1, packages: {} });
      if (installedPath) assertPatchOutsidePluginDirectories(root.cwd, file, [installedPath]);
    } catch {
      kept.push(`${file} is inside a plugin folder.`);
      continue;
    }
    const location = await patchTreePath(root.cwd, file);
    const exists = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!exists) continue;
    if (!file.endsWith('.patch')) {
      kept.push(`${file} is not a uapkg patch file.`);
      continue;
    }
    const saved = await readProjectPatch(root.cwd, file).catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.startsWith('Cannot read patch file')) throw error;
      return undefined;
    });
    const target = saved && saved.base.name + '@' + (saved.base.git?.commit.toLowerCase() ?? saved.base.version);
    if (!saved || !target || !selectors.has(target)) {
      kept.push(`uapkg could not identify ${file} as a patch for ${[...selectors].join(', ')}.`);
      continue;
    }
    edits.push({ name: file, expected: saved.text, contents: null });
  }
  const files = edits.map((edit) => edit.name);
  if (declarations.length) {
    const raw = JSON.parse(manifestText);
    if (remaining.length) raw.patchedDependencies = Object.fromEntries(remaining);
    else delete raw.patchedDependencies;
    edits.push({ name: 'uapkg.json', expected: manifestText, contents: JSON.stringify(raw, null, 2) + '\n' });
  }
  if (entry?.patch && lockText !== null) {
    const raw = JSON.parse(lockText) as Lockfile;
    delete raw.packages[name].patch;
    raw.lockfileVersion = Object.values(raw.packages).some((item) => item.patch) ? PATCHED_LOCKFILE_VERSION : 1;
    edits.push({ name: 'uapkg.lock', expected: lockText, contents: JSON.stringify(raw, null, 2) + '\n' });
  }
  const commit = async (record: () => Promise<void>) => {
    const [currentManifest, currentLock] = await Promise.all([
      projectText(root.cwd, 'uapkg.json'),
      projectText(root.cwd, 'uapkg.lock'),
    ]);
    if (currentManifest !== manifestText || currentLock !== lockText)
      throw new Error(
        `The project manifest or lockfile changed during patch removal. Retry "uapkg patch remove ${name}".`,
      );
    const written = await new ManifestInstallWriter().writeCapture(root.cwd, edits, record);
    if (!written.ok) throw new Error(written.diagnostics.map((item) => item.message).join('\n'));
  };
  let reverted = false;
  let linked = false;
  const discardedEdits: string[] = [];
  if (installedPath) {
    const local = manifest.overrides?.[name]?.local;
    const path = installedPath;
    const observed = await observePluginLink(root.cwd, path, local);
    if (observed?.state === 'unreadable') throw new Error(observed.reason);
    linked = !!observed && 'actual' in observed;
    if (!linked && !lock) {
      const exists = await lstat(join(root.cwd, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (exists) {
        throw new Error(
          `uapkg.lock is missing. Run "uapkg install" before removing the patch so uapkg can verify the installed files in "${path}".`,
        );
      }
    }
    if (!linked && lock) {
      // Verify and update the installation in place. A newly declared install path takes effect on installation.
      const installation = {
        ...manifest,
        overrides: {
          ...manifest.overrides,
          [name]: { version: VersionRangeSchema.parse('*'), ...manifest.overrides?.[name], local: undefined, path },
        },
      };
      reverted = await root.installer.removeInstalledPatch(
        root.cwd,
        name,
        lock,
        installation,
        { dryRun, force: useForce(), onDiscardEdit: dryRun ? (file) => discardedEdits.push(file) : undefined },
        commit,
      );
    }
  }
  if ((!entry?.patch || linked) && !dryRun) await commit(async () => {});
  let message = `${dryRun ? 'Would remove' : 'Removed'} the project patch for ${name}.`;
  if (files.length) message += '\n' + (dryRun ? 'Would delete' : 'Deleted') + ' ' + files.join(', ') + '.';
  if (reverted)
    message += `\n${dryRun ? 'Would return' : 'Returned'} patched files to their original contents in ${installedPath}.`;
  if (discardedEdits.length) {
    discardedEdits.sort();
    message +=
      `\nWould discard unsaved edits in ${installedPath}:\n` + discardedEdits.map((file) => '  ' + file).join('\n');
  }
  if (linked) message += '\nThe linked plugin folder keeps its edits.';
  for (const reason of kept) message += '\n' + (dryRun ? 'Would keep this file' : 'Kept this file') + ': ' + reason;
  return { message, removed: !dryRun, dryRun, files, linked, reverted, kept, ...(dryRun && { discardedEdits }) };
}

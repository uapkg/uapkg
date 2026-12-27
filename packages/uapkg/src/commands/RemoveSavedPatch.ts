import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useForce } from '@uapkg/common';
import { InstallPathSchema, VersionRangeSchema, type PackageName } from '@uapkg/common-schema';
import {
  vendorPatchEdit,
  observePluginLink,
  removeShardPatch,
  shardLocations,
  patchRemovalInstallPath,
  pluginInstallPath,
  resolvePatchFilters,
  type PatchSelection,
} from '@uapkg/installer';
import {
  assertProjectPatchLocation,
  assertPatchOutsidePluginDirectories,
  assertPatchBase,
  lockedPatchTargets,
  LockfileWriter,
  ManifestInstallWriter,
  patchBase,
  patchHash,
  patchTreePath,
  readProjectPatch,
  serializePluginPatch,
} from '@uapkg/package-manifest';
import {
  PATCHED_LOCKFILE_VERSION,
  SOURCE_LOCKFILE_VERSION,
  patchSelector,
  splitPatchSelector,
  type LockDependency,
  type Lockfile,
  type LockedPatch,
  type ProjectManifest,
} from '@uapkg/package-manifest-schema';
import { affectsShardBindings, refreshShardBindings } from '#cli/commands/PatchUpdateSummary.ts';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';

const pathKey = (path: string) => path.normalize('NFC').toLowerCase();
const fileKey = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
type SavedPatch = Awaited<ReturnType<typeof readProjectPatch>>;

/** Restoring a file and retaining a patch entry beneath it cannot produce a usable plugin tree. */
function checkRemainingPaths(saved: SavedPatch, selected: ReadonlySet<string>) {
  const files = new Map<string, string>();
  for (const entry of saved.files)
    if (selected.has(entry.path) ? entry.before : entry.after) files.set(pathKey(entry.path), entry.path);
  for (const [key, path] of files) {
    for (let split = key.indexOf('/'); split !== -1; split = key.indexOf('/', split + 1)) {
      const parent = files.get(key.slice(0, split));
      if (parent)
        throw new Error(
          `Removing this selection would make "${parent}" both a file and a folder. Include both "${parent}" and "${path}" in the removal.`,
        );
    }
  }
}
/** Match the entries actually present in saved patches, including deleted files. */
function selectRemovalPaths(sources: readonly SavedPatch[], selection: PatchSelection, name: string) {
  const paths = new Set(sources.flatMap((source) => source.files.map((entry) => entry.path)));
  const directories = new Set<string>();
  for (const path of paths)
    for (let split = path.indexOf('/'); split >= 0; split = path.indexOf('/', split + 1))
      directories.add(path.slice(0, split));
  const include = resolvePatchFilters('include', selection.include, paths, directories, name, 'saved');
  const exclude = resolvePatchFilters('exclude', selection.exclude, paths, directories, name, 'saved');
  const selected = include.length ? new Set(include.flatMap((filter) => [...filter.matches])) : new Set(paths);
  for (const filter of exclude) for (const path of filter.matches) selected.delete(path);
  return {
    selected,
    removedPaths: [...selected].sort(),
    remainingPaths: [...paths].filter((path) => !selected.has(path)).sort(),
    unmatchedFilters: [...include, ...exclude]
      .filter((filter) => !filter.matches.size)
      .map(({ option, path }) => ({ option, path })),
  };
}

async function projectText(cwd: string, file: string) {
  const path = await patchTreePath(cwd, file);
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function readRemovalSources(
  cwd: string,
  manifest: ProjectManifest,
  lock: Lockfile | null,
  name: PackageName,
  select: (selector: string) => boolean,
  entry?: LockDependency,
  installedPath?: string,
) {
  const mapped = Object.entries(manifest.patchedDependencies ?? {});
  const retainedPaths = new Set(mapped.filter(([selector]) => !select(selector)).map(([, file]) => pathKey(file)));
  for (const item of [...Object.values(lock?.packages ?? {}), ...Object.values(lock?.shards ?? {})])
    if (item !== entry && item.patch) retainedPaths.add(pathKey(item.patch.path));
  // A declaration can change before the next install. Both paths may still be in use by this package.
  const candidates = new Map<string, { file: string; selectors: Set<string> }>();
  const declarations = mapped.filter(([selector]) => select(selector));
  const owned = entry?.patch
    ? [...declarations, [patchSelector(name, entry), entry.patch.path] as const]
    : declarations;
  for (const [selector, file] of owned) {
    const key = fileKey(file);
    const candidate = candidates.get(key) ?? { file, selectors: new Set<string>() };
    const target = splitPatchSelector(selector)!;
    candidate.selectors.add(target.name + '@' + target.revision);
    if (file.endsWith('.patch')) candidate.file = file;
    candidates.set(key, candidate);
  }
  const kept: string[] = [];
  const sources = new Map<string, SavedPatch>();
  for (const { file, selectors } of candidates.values()) {
    if (retainedPaths.has(pathKey(file))) {
      kept.push(`${file} is also referenced by another package.`);
      continue;
    }
    try {
      assertProjectPatchLocation(cwd, file, manifest, lock ?? { lockfileVersion: 1, packages: {} });
      if (installedPath) assertPatchOutsidePluginDirectories(cwd, file, [installedPath]);
    } catch {
      kept.push(`${file} is inside a plugin folder.`);
      continue;
    }
    const location = await patchTreePath(cwd, file);
    const exists = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!exists) continue;
    if (!file.endsWith('.patch')) {
      kept.push(`${file} is not a uapkg patch file.`);
      continue;
    }
    const saved = await readProjectPatch(cwd, file).catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.startsWith('Cannot read patch file')) throw error;
      return undefined;
    });
    const target = saved && saved.base.name + '@' + (saved.base.git?.commit.toLowerCase() ?? saved.base.version);
    if (!saved || !target || !selectors.has(target)) {
      kept.push(`uapkg could not identify ${file} as a patch for ${[...selectors].join(', ')}.`);
      continue;
    }
    sources.set(file, saved);
  }
  return { sources, kept };
}

export async function removeSavedPatch(
  root: CompositionRoot,
  name: PackageName,
  manifest: ProjectManifest,
  lock: Lockfile | null,
  manifestText: string,
  lockText: string | null,
  dryRun = false,
  selection: PatchSelection = {},
  revision?: string,
) {
  const label = revision ? name + '@' + revision : name;
  const select = (selector: string) => {
    const key = splitPatchSelector(selector);
    return key?.name === name && (!revision || key.revision === revision);
  };
  const mapped = Object.entries(manifest.patchedDependencies ?? {});
  const targets = lock ? lockedPatchTargets(lock, name, revision) : [];
  if (targets.length > 1) {
    if (revision) throw new Error('Multiple sources match this patch. Resolve the source ambiguity before removal.');
    throw new Error(
      `Choose the exact package to patch: ${targets.map(({ entry }) => patchSelector(name, entry)).join(', ')}.`,
    );
  }
  const target = targets[0];
  const entry = target?.entry;
  if (!entry?.patch && !mapped.some(([selector]) => select(selector)))
    return { message: `There is no saved project patch for ${label}.`, removed: false, dryRun };
  const filtered = !!(selection.include?.length || selection.exclude?.length);
  if (filtered && entry) {
    const revision = entry.git?.commit.toLowerCase() ?? entry.version;
    const declared = mapped.find(([selector]) => {
      const target = splitPatchSelector(selector);
      return target?.name === name && target.revision === revision;
    })?.[1];
    if ((declared && fileKey(declared)) !== (entry.patch && fileKey(entry.patch.path))) {
      throw new Error(
        `For ${patchSelector(name, entry)}, uapkg.json specifies ${declared ? `"${declared}"` : 'no patch'} and uapkg.lock specifies ${entry.patch ? `"${entry.patch.path}"` : 'no patch'}.\nRun "uapkg install" to apply the project's selection before removing individual files.`,
      );
    }
  }
  const shard = target?.kind === 'shard' ? shardLocations(lock!.shards).get(target.id)! : undefined;
  const installedPath = shard
    ? shard.path
    : entry?.patch || !lock
      ? await patchRemovalInstallPath(root.cwd, name, pluginInstallPath(name, lock, manifest))
      : undefined;

  const { sources, kept } = await readRemovalSources(root.cwd, manifest, lock, name, select, entry, installedPath);
  const edits: { name: string; expected: string | null; contents: string | null }[] = [];
  const scope = filtered ? selectRemovalPaths([...sources.values()], selection, name) : undefined;
  const notices = (scope?.unmatchedFilters ?? []).map(
    ({ option, path }) => `--${option} "${path}" matched no saved patch entries.`,
  );
  if (scope && !scope.selected.size) {
    return {
      message: [`No saved patch entries selected for removal from ${name}.`, ...notices, ...kept].join('\n'),
      removed: false,
      dryRun,
      removedPaths: scope.removedPaths,
      remainingPaths: scope.remainingPaths,
      unmatchedFilters: scope.unmatchedFilters,
    };
  }
  const deleted = new Set<string>();
  let updateInstalled = !!entry?.patch && !scope;
  let selectedInstalledPaths: Set<string> | undefined;
  let sourceListChanged = false;
  let remainingPatch: { text: string; lock: LockedPatch } | undefined;
  for (const [file, saved] of sources) {
    const remaining = scope ? saved.files.filter(({ path }) => !scope.selected.has(path)) : [];
    if (scope && remaining.length === saved.files.length) continue;
    if (scope && remaining.length) checkRemainingPaths(saved, scope.selected);
    if (
      target?.kind === 'shard' &&
      saved.files.some(
        ({ path, before, after }) =>
          (!scope || scope.selected.has(path)) && (!before || !after) && affectsShardBindings(path),
      )
    )
      sourceListChanged = true;
    const contents = remaining.length ? serializePluginPatch(saved.base, remaining) : null;
    edits.push({ name: file, expected: saved.text, contents });
    if (contents === null) deleted.add(fileKey(file));
    if (scope && entry?.patch && fileKey(entry.patch.path) === fileKey(file)) {
      assertPatchBase(saved.base, patchBase(name, entry, entry.patch.registryId));
      updateInstalled = true;
      selectedInstalledPaths = new Set(saved.files.map(({ path }) => path).filter((path) => scope.selected.has(path)));
      if (contents) {
        const binaryDigests = Object.fromEntries(
          Object.entries(saved.binaryDigests).filter(([path]) => !scope.selected.has(path)),
        );
        remainingPatch = { text: contents, lock: { ...entry.patch, digest: patchHash(contents), binaryDigests } };
      }
    }
  }
  const files = edits.filter((edit) => edit.contents === null).map((edit) => edit.name);
  const remaining = mapped.filter(([selector, file]) => !select(selector) || (scope && !deleted.has(fileKey(file))));
  if (remaining.length !== mapped.length) {
    const raw = JSON.parse(manifestText);
    if (remaining.length) raw.patchedDependencies = Object.fromEntries(remaining);
    else delete raw.patchedDependencies;
    edits.push({ name: 'uapkg.json', expected: manifestText, contents: JSON.stringify(raw, null, 2) + '\n' });
  }
  if (updateInstalled && lockText !== null) {
    const raw = JSON.parse(lockText) as Lockfile;
    const node = target?.kind === 'shard' ? raw.shards![target.id]! : raw.packages[name];
    if (remainingPatch) node.patch = remainingPatch.lock;
    else delete node.patch;
    if (raw.lockfileVersion < SOURCE_LOCKFILE_VERSION)
      raw.lockfileVersion = Object.values(raw.packages).some((item) => item.patch) ? PATCHED_LOCKFILE_VERSION : 1;
    edits.push({ name: 'uapkg.lock', expected: lockText, contents: new LockfileWriter().serialize(raw) });
  }
  const commit = async (record: () => Promise<void>, receiptPackage?: string) => {
    const [currentManifest, currentLock] = await Promise.all([
      projectText(root.cwd, 'uapkg.json'),
      projectText(root.cwd, 'uapkg.lock'),
    ]);
    if (currentManifest !== manifestText || currentLock !== lockText)
      throw new Error(
        `The project manifest or lockfile changed during patch removal. Retry "uapkg patch remove ${label}".`,
      );
    const changes = manifest.vendor ? [...edits, await vendorPatchEdit(root.cwd, edits)] : edits;
    const written = await new ManifestInstallWriter().writeCapture(root.cwd, changes, record, receiptPackage);
    if (!written.ok) throw new Error(written.diagnostics.map((item) => item.message).join('\n'));
  };
  let reverted = false;
  let linked = false;
  const discardedEdits: string[] = [];
  const installedChanges: { path: string; action: 'delete' | 'write' }[] = [];
  const rule = entry?.override ?? name;
  const local = manifest.overrides?.[rule]?.link;
  const options = {
    dryRun,
    // Even the unforced preview describes the forced switch. The CLI reports it as blocked below.
    force: useForce() || dryRun,
    selectedPaths: selectedInstalledPaths,
    remainingPatch,
    onDiscardEdit: dryRun ? (file: string) => discardedEdits.push(file) : undefined,
    onChange: scope ? (path: string, action: 'delete' | 'write') => installedChanges.push({ path, action }) : undefined,
  };
  if (shard) {
    linked = !!local;
    if (!linked && updateInstalled)
      reverted = await removeShardPatch(root.registryCore, root.cwd, shard, options, commit);
  } else if (installedPath) {
    const path = InstallPathSchema.parse(installedPath);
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
    if (!linked && lock && updateInstalled) {
      // Verify and update the installation in place. A newly declared install path takes effect on installation.
      const installation = {
        ...manifest,
        overrides: {
          ...manifest.overrides,
          [rule]: { version: VersionRangeSchema.parse('*'), ...manifest.overrides?.[rule], link: undefined, path },
        },
      };
      reverted = await root.installer.removeInstalledPatch(root.cwd, name, lock, installation, options, (record) =>
        commit(record, name),
      );
    }
  }
  if ((!updateInstalled || linked) && !dryRun) await commit(async () => {});
  let message = scope
    ? `${dryRun ? 'Would remove' : 'Removed'} these files from the saved patch for ${label}:\n` +
      scope.removedPaths.map((path) => '  ' + path).join('\n')
    : `${dryRun ? 'Would remove' : 'Removed'} the project patch for ${label}.`;
  if (scope?.remainingPaths.length)
    message += '\nThese files stay in the saved patch:\n' + scope.remainingPaths.map((path) => '  ' + path).join('\n');
  if (files.length) message += '\n' + (dryRun ? 'Would delete' : 'Deleted') + ' ' + files.join(', ') + '.';
  if (reverted && !scope)
    message += `\n${dryRun ? 'Would return' : 'Returned'} patched files to their original contents in ${installedPath}.`;
  for (const change of installedChanges) {
    const file = `"${installedPath}/${change.path}"`;
    message +=
      change.action === 'delete'
        ? `\n${dryRun ? 'Would delete' : 'Deleted'} ${file}, which was added by the patch.`
        : `\n${dryRun ? 'Would write' : 'Wrote'} the original ${target?.kind ?? 'plugin'} contents to ${file}.`;
  }
  if (discardedEdits.length) {
    discardedEdits.sort();
    message +=
      `\nWould discard unsaved edits in ${installedPath}:\n` + discardedEdits.map((file) => '  ' + file).join('\n');
  }
  if (reverted && !dryRun && sourceListChanged && !manifest.vendor) message += refreshShardBindings;
  if (linked) message += '\nThe linked ' + (target?.kind ?? 'plugin') + ' folder keeps its edits.';
  for (const reason of kept) message += '\n' + (dryRun ? 'Would keep this file' : 'Kept this file') + ': ' + reason;
  for (const notice of notices) message += '\n' + notice;
  const blocked = dryRun && !useForce() && discardedEdits.length > 0;
  if (blocked) {
    const retry = scope
      ? 'To proceed, repeat the command with the same file selection and --force, omitting --dry-run.'
      : `To proceed, run "uapkg patch remove ${label} --force".`;
    message = `Removing these changes requires --force. With --force:\n${message}\n${retry}`;
  }
  return {
    message,
    removed: !dryRun,
    dryRun,
    files,
    linked,
    reverted,
    kept,
    ...(scope && {
      removedPaths: scope.removedPaths,
      remainingPaths: scope.remainingPaths,
      unmatchedFilters: scope.unmatchedFilters,
      installedChanges,
    }),
    ...(dryRun && { discardedEdits }),
    ...(blocked && { blocked: true }),
  };
}

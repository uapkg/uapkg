import { formatCliPathArgument, prettyBytes } from '@uapkg/common';
import type { PatchSelection, PluginPatchChange } from '@uapkg/installer';
import { patchFileByteLength, type PatchFile } from '@uapkg/package-manifest';

export const refreshShardBindings = '\nRun "uapkg sync" to regenerate shard bindings for the changed C++ source list.';

/** Adding or removing an entry header also changes the generated runtime facade. */
export function affectsShardBindings(path: string) {
  return /^(?:shared\/)?(?:src\/.+\.cpp|include\/shard\.h)$/.test(path);
}

export function formatPatchBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1_000_000) return (bytes / 1000).toFixed(1) + ' kB';
  return prettyBytes(bytes);
}

export function previewBinaryPatchSizes(
  changes: readonly PluginPatchChange[],
  files: readonly PatchFile[],
  text: string,
) {
  if (!changes.some((change) => change.selected && change.binary) && !files.some((file) => file.binary)) return;
  const entries = new Map(files.map((file) => [file.path, file]));
  return {
    estimatedPatchBytes: files.length ? Buffer.byteLength(text) : 0,
    changes: changes.map((change) => {
      if (!change.selected || !change.binary) return change;
      const entry = entries.get(change.path);
      return { ...change, patchBytes: entry ? patchFileByteLength(entry) : 0 };
    }),
  };
}

export function describePatchUpdate(
  name: string,
  patch: string,
  changes: readonly PluginPatchChange[],
  hasPatchedFiles: boolean,
  patchChanged: boolean,
  dryRun: boolean,
  selection: PatchSelection = {},
  kind: 'plugin' | 'shard' = 'plugin',
) {
  const skipped = changes.filter((change) => !change.selected);
  const selectedCount = changes.length - skipped.length;
  let outcome: 'save' | 'remove' | 'unchanged' | 'update-lockfile' = 'unchanged';
  let message: string;
  if (selectedCount && hasPatchedFiles) {
    outcome = 'save';
    message = `${dryRun ? 'Would save' : 'Saved'} ${selectedCount} change${selectedCount === 1 ? '' : 's'} to ${patch}.`;
  } else if (selectedCount) {
    outcome = 'remove';
    message = `${dryRun ? 'Would remove' : 'Removed'} ${patch}. Its files match the original ${kind}.`;
  } else if (!changes.length && patchChanged) {
    outcome = 'update-lockfile';
    message = `${dryRun ? 'Would update' : 'Updated'} uapkg.lock for ${name}.`;
  } else if (!changes.length) {
    message = `No unsaved changes for ${name}.`;
  } else {
    message = dryRun ? 'No changes would be saved.' : 'No changes were saved.';
  }
  if (skipped.length) {
    const noun = skipped.every((change) => change.includeWith === 'binary') ? 'binary file' : 'change';
    message += ` ${dryRun ? 'Would skip' : 'Skipped'} ${skipped.length} ${noun}${skipped.length === 1 ? '' : 's'}.`;
  }

  const optional = skipped.filter((change) => change.includeWith);
  let retryCommand: string | undefined;
  if (optional.length) {
    // A preview has not yet saved the selected edits. Keep them in the suggested command too.
    const next = dryRun ? changes.filter((change) => change.selected || change.includeWith) : optional;
    const onlyNeedsBinary =
      dryRun &&
      !selection.include?.length &&
      !selection.exclude?.length &&
      optional.every((item) => item.includeWith === 'binary');
    const paths = onlyNeedsBinary ? [] : next.map((change) => formatCliPathArgument(change.path));
    if (paths.every((argument) => argument !== undefined)) {
      const includes = paths.map((argument) => ' --include ' + argument).join('');
      const binary = next.some((change) => change.binary);
      retryCommand = `uapkg patch update ${name}${includes}${binary ? ' --binary' : ''}${dryRun ? ' --dry-run' : ''}`;
    }
  }
  return { message, outcome, selectedCount, skippedCount: skipped.length, dryRun, retryCommand };
}

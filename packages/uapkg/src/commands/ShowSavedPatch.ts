import { readProjectPatch } from '@uapkg/package-manifest';
import { splitPatchSelector } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { projectFileReadError } from '#cli/commands/ProjectFileReadError.ts';

/** Source text is printable even when a diff hunk contains terminal control characters. */
export function printablePatchDiff(diff: string): string {
  const text = diff
    .replace(/\r\n/g, '\n')
    .replace(/\p{Cc}/gu, (char) =>
      char === '\n' || char === '\t' ? char : '\\x' + char.charCodeAt(0).toString(16).padStart(2, '0'),
    );
  return text.endsWith('\n') ? text : text + '\n';
}

/** Inspection needs only the committed project manifest and the patch files it names. */
export async function showSavedPatch(root: CompositionRoot, name: string, json: boolean, revision?: string) {
  const manifest = await root.packageManifest.readManifest();
  if (!manifest.ok) throw projectFileReadError(manifest.diagnostics);
  if (manifest.value.kind !== 'project') throw new Error('Run this command from the project that owns the patch.');
  const patches = [];
  for (const [selector, path] of Object.entries(manifest.value.patchedDependencies ?? {})) {
    const target = splitPatchSelector(selector);
    if (target?.name !== name || (revision && target.revision !== revision)) continue;
    const saved = await readProjectPatch(root.cwd, path);
    if (saved.base.name !== name || target.revision !== (saved.base.git?.commit.toLowerCase() ?? saved.base.version)) {
      throw new Error(
        `"${path}" contains a patch for ${saved.base.name}@${saved.base.git?.commit ?? saved.base.version}. Check the path for ${selector} in patchedDependencies in uapkg.json.`,
      );
    }
    const files = saved.files.map(({ path, before, after, binary, body }) => ({
      path,
      change: before === null ? 'added' : after === null ? 'deleted' : 'modified',
      binary,
      ...(!binary && { diff: body }),
    }));
    patches.push({ selector, path, files });
  }
  const message = patches.length ? `Saved project patch for ${name}.` : `No saved project patch for ${name}.`;
  if (json) {
    root.json.emitSuccess('patch', { action: 'show', packageName: name, message, patches });
  } else if (!patches.length) {
    process.stdout.write(message + '\n');
  } else {
    for (const patch of patches) {
      process.stdout.write(`${patch.selector}  ${patch.path}\n`);
      if (!patch.files.length) process.stdout.write('  No file changes.\n');
      for (const file of patch.files) {
        if (file.diff === undefined) process.stdout.write(`  ${file.change} ${file.path} (binary)\n`);
        else process.stdout.write(printablePatchDiff(file.diff));
      }
    }
  }
  return 0;
}

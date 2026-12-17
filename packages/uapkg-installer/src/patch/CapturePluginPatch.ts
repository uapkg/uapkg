import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isUtf8 } from 'node:buffer';
import {
  assertPatchBase,
  parsePluginPatch,
  patchHash,
  patchTreePath,
  serializePluginPatch,
  validatePatchPath,
  type PatchBase,
  type PatchFile,
} from '@uapkg/package-manifest';
import { applyPatchFile, protectedPatchPath, textPatch } from '#installer/patch/ApplyPluginPatch.ts';
import { hashPluginFile } from '#installer/core/ManagedPluginTree.ts';
import { descriptorPatchIssue, isRootDescriptor } from '#installer/patch/PatchDescriptor.ts';
import { resolvePatchFilters } from '#installer/patch/PatchPathFilters.ts';

type EntryKind = 'file' | 'link' | 'special';
const GENERATED =
  /(?:^|\/)(?:Binaries|Intermediate|Saved|DerivedDataCache|\.vs|\.vscode|\.idea|\.DS_Store|[^/]+\.(?:xcworkspace|xcodeproj)|Build\/(?:Win64|Mac|Linux))(?:\/|$)|(?:\.(?:suo|sln|user|tmp|vcxproj(?:\.filters)?|obj|o|pch|pdb|ilk|exp)|~)$/i;
const NORMAL = /^(?:Source|Config|Shaders|Content|Resources|Localization|Platforms)\//i;
const BINARY_EXT = /\.(?:uasset|umap|ubulk|uexp|dll|lib|pdb|dylib|so|a|exe|obj|o|pch|ilk|exp|png|jpeg|jpg|zip)$/i;

export interface PatchSelection {
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly binary?: boolean;
}

export interface PluginPatchChange {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted';
  readonly binary: boolean;
  readonly selected: boolean;
  readonly reason: string;
  readonly includeWith?: 'path' | 'binary';
  readonly generated?: true;
  /** Unsaved unified diff against the expected (possibly patched) installation, requested by patch status. */
  readonly diff?: string;
}

/** A changed file already shipped or saved in a patch remains an authored edit, even under Binaries/. */
export function isNewGeneratedFile(path: string, managed: boolean): boolean {
  return !managed && GENERATED.test(path);
}

export function describeGeneratedFiles(paths: readonly string[]): string {
  const folders = new Set(
    paths.map((path) => {
      const slash = path.indexOf('/');
      return slash === -1 ? 'the plugin root' : path.slice(0, slash + 1);
    }),
  );
  return `${paths.length} generated or editor file${paths.length === 1 ? '' : 's'} in ${[...folders].sort().join(', ')}`;
}

async function inventory(root: string, directories?: Set<string>): Promise<Map<string, EntryKind>> {
  const result = new Map<string, EntryKind>();
  const stat = await lstat(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Cannot capture a linked plugin: ' + root);
  async function visit(relative: string) {
    directories?.add(relative || '.');
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      if (['.git', '.uapkg'].includes(entry.name.toLowerCase())) continue;
      const path = relative ? relative + '/' + entry.name : entry.name;
      validatePatchPath(path);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(path);
      else result.set(path, entry.isSymbolicLink() ? 'link' : entry.isFile() ? 'file' : 'special');
    }
  }
  await visit('');
  return result;
}

function hasBinaryControls(prefix: Buffer): boolean {
  return prefix.some((byte) => byte < 9 || (byte > 13 && byte < 32) || byte === 127);
}

function binaryBytes(data: Buffer | null): boolean {
  return data !== null && (data.includes(0) || !isUtf8(data) || hasBinaryControls(data.subarray(0, 8192)));
}

async function binaryPrefix(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer);
    const prefix = buffer.subarray(0, bytesRead);
    if (hasBinaryControls(prefix)) return true;
    try {
      // A UTF-8 character may straddle the end of the preview.
      new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: bytesRead === buffer.length });
      return false;
    } catch {
      return true;
    }
  } finally {
    await handle.close();
  }
}

export async function isPatchBinary(path: string, diskFile?: string): Promise<boolean> {
  return BINARY_EXT.test(path) || (await binaryPrefix(diskFile));
}

interface SelectedPaths {
  readonly shard?: boolean;
  readonly include?: ReadonlySet<string>;
  readonly exclude?: ReadonlySet<string>;
  readonly binary?: boolean;
}

function decide(
  path: string,
  upstream: boolean,
  saved: boolean,
  binary: boolean,
  selection: SelectedPaths,
): [boolean, string, PluginPatchChange['includeWith']?] {
  if (protectedPatchPath(path)) return [false, 'protected package metadata'];
  if (selection.exclude?.has(path)) return [false, 'excluded by path'];
  const explicit = selection.include?.has(path);
  if (selection.include && !explicit) return [false, 'outside selected paths'];
  if (!explicit && isNewGeneratedFile(path, upstream || saved)) return [false, 'generated or editor output'];
  const normal = selection.shard ? /^(?:shared\/)?(?:include|src)\// : NORMAL;
  if (!explicit && !upstream && !saved && !normal.test(path))
    return [false, 'use --include to add this file to the patch', 'path'];
  if (binary && !selection.binary) return [false, 'use --include-binary-changes to save this change', 'binary'];
  return [
    true,
    explicit
      ? 'included by path'
      : upstream || saved
        ? 'managed file'
        : selection.shard
          ? 'new shard file'
          : 'new plugin file',
  ];
}

/** Whether a file would be selected without a path filter. Binary consent is checked separately. */
export function defaultPatchSelection(path: string, managed: boolean): boolean {
  return decide(path, managed, false, false, {})[0];
}

// Avoid retaining both copies of an unchanged large asset, or reading an entire
// build product merely to list it as excluded. Selected files are checked in full.
async function previewWithoutContents(
  path: string,
  upstream: string | undefined,
  working: string | undefined,
  selection: SelectedPaths,
): Promise<PluginPatchChange | 'unchanged' | undefined> {
  const knownBinary = BINARY_EXT.test(path);
  if (isRootDescriptor(path) && (!upstream || !working)) {
    return {
      path,
      change: upstream ? 'deleted' : 'added',
      binary: false,
      selected: false,
      reason: 'plugin descriptors require an in-place text edit',
    };
  }
  if (upstream && working) {
    const current = await lstat(working);
    if (!knownBinary && current.size < 1024 * 1024) return;
    if ((await lstat(upstream)).size === current.size) {
      const [originalHash, currentHash] = await Promise.all([hashPluginFile(upstream), hashPluginFile(working)]);
      if (originalHash === currentHash) return 'unchanged';
    }
  }
  const binary = (await isPatchBinary(path, upstream)) || (await binaryPrefix(working));
  const [selected, reason, includeWith] = decide(path, !!upstream, false, binary, selection);
  if (!selected)
    return {
      path,
      change: !upstream ? 'added' : !working ? 'deleted' : 'modified',
      binary,
      selected,
      reason,
      includeWith,
      ...(isNewGeneratedFile(path, !!upstream) && !selection.include?.has(path) && { generated: true }),
    };
}

export async function capturePluginPatch(
  pristine: string,
  working: string,
  base: PatchBase,
  previousText: string | undefined,
  selection: PatchSelection = {},
  review?: 'status' | 'diff',
  kind: 'plugin' | 'shard' = 'plugin',
) {
  const saved = previousText === undefined ? undefined : parsePluginPatch(previousText);
  if (saved) assertPatchBase(saved.base, base);
  const directories = selection.include?.length || selection.exclude?.length ? new Set<string>() : undefined;
  const baseline = await inventory(pristine, directories);
  const installed = await inventory(working, directories);
  const previous = new Map(saved?.files.map((file) => [file.path, file]));
  const paths = new Set([...baseline.keys(), ...installed.keys(), ...previous.keys()]);
  if (directories)
    for (const path of previous.keys())
      for (let split = path.indexOf('/'); split >= 0; split = path.indexOf('/', split + 1))
        directories.add(path.slice(0, split));
  const include = resolvePatchFilters('include', selection.include, paths, directories, base.name);
  const exclude = resolvePatchFilters('exclude', selection.exclude, paths, directories, base.name);
  const directIncludes = new Set(include.map((filter) => filter.path));
  const selectedPaths: SelectedPaths = {
    shard: kind === 'shard',
    include: include.length ? new Set(include.flatMap((filter) => [...filter.matches])) : undefined,
    exclude: exclude.length ? new Set(exclude.flatMap((filter) => [...filter.matches])) : undefined,
    binary: selection.binary,
  };
  const next = review ? new Map<string, PatchFile>() : new Map(previous);
  const changes: PluginPatchChange[] = [];
  for (const path of [...paths].sort()) {
    const prior = previous.get(path);
    const upstream = baseline.get(path);
    const local = installed.get(path);
    if ((upstream && upstream !== 'file') || (local && local !== 'file')) {
      if (prior || (directIncludes.has(path) && !selectedPaths.exclude?.has(path)))
        throw new Error('Cannot capture linked or special file: ' + path);
      changes.push({
        path,
        change: upstream ? 'modified' : 'added',
        binary: false,
        selected: false,
        reason: 'linked or special file',
      });
      continue;
    }
    // A link replacing a parent directory must not look like deletions of all its children.
    const segments = path.split('/');
    if (segments.slice(0, -1).some((_, index) => installed.get(segments.slice(0, index + 1).join('/')) === 'link')) {
      if (directIncludes.has(path) && !selectedPaths.exclude?.has(path))
        throw new Error('Cannot capture through a linked directory: ' + path);
      continue;
    }
    const upstreamPath = upstream ? await patchTreePath(pristine, path) : undefined;
    const workingPath = local ? await patchTreePath(working, path) : undefined;
    if (!prior) {
      const preview = await previewWithoutContents(path, upstreamPath, workingPath, selectedPaths);
      if (preview === 'unchanged') continue;
      if (preview) {
        changes.push(preview);
        continue;
      }
    }
    const original = upstreamPath ? await readFile(upstreamPath) : null;
    const expected = prior ? applyPatchFile(prior, original, base.name) : original;
    const current = workingPath ? await readFile(workingPath) : null;
    if (expected === current || (expected && current && expected.equals(current))) continue;
    const binary = BINARY_EXT.test(path) || prior?.binary === true || binaryBytes(original) || binaryBytes(current);
    const problem = descriptorPatchIssue(path, original, current, binary);
    const [selected, reason, includeWith] = problem
      ? ([false, problem] as const)
      : decide(path, !!upstream, !!prior, binary, selectedPaths);
    changes.push({
      path,
      change: !expected ? 'added' : !current ? 'deleted' : 'modified',
      binary,
      selected,
      reason,
      includeWith,
      ...(selected && !binary && review === 'diff' && { diff: textPatch(path, expected, current) }),
    });
    if (!selected || review) continue;
    if (original === current || (original && current && original.equals(current))) {
      next.delete(path);
      continue;
    }
    const file: PatchFile = {
      path,
      before: original ? patchHash(original) : null,
      after: current ? patchHash(current) : null,
      binary,
      body: binary ? (current ? current.toString('base64') + '\n' : '') : textPatch(path, original, current),
    };
    next.set(path, file);
  }
  const files = [...next.keys()].sort().map((path) => next.get(path)!);
  const text = serializePluginPatch(base, files);
  const unmatchedFilters = [...include, ...exclude]
    .filter((filter) => !changes.some((change) => filter.matches.has(change.path)))
    .map(({ option, path }) => ({ option, path }));
  return { text, changes, files, unmatchedFilters, binaryDigests: parsePluginPatch(text).binaryDigests };
}

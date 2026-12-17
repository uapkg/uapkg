import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Diagnostic } from '@uapkg/diagnostics';
import { expandWorkspaceManifest, type Lockfile, type Manifest, ManifestSchema } from '@uapkg/package-manifest-schema';
import { LockfileReader } from '#package-manifest/io/LockfileReader.ts';
import { memberDirectories } from '#package-manifest/workspaces/Discovery.ts';

export interface WorkspaceMember {
  readonly path: string;
  readonly directory: string;
  readonly original: Manifest;
  readonly manifest: Manifest;
  /** Original file bytes for optimistic edits and transaction recovery. */
  readonly contents: string;
}
export interface WorkspaceContext {
  readonly root: string;
  readonly original: Manifest;
  readonly manifest: Manifest;
  readonly members: readonly WorkspaceMember[];
  readonly diagnostics: Diagnostic[];
}

export function isWorkspace(manifest: Manifest) {
  return manifest.kind === 'project' && !!(manifest.workspaces || manifest.catalog || manifest.catalogs);
}

/** Discovery deliberately does not resolve dependency declarations. An edit can repair a broken edge. */
export async function discoverWorkspace(
  root: string,
  original: Manifest,
  previous?: Lockfile | null,
): Promise<WorkspaceContext> {
  root = resolve(root);
  const diagnostics: Diagnostic[] = [];
  const members: WorkspaceMember[] = [];
  const context = { root, original, manifest: original, members, diagnostics };
  if (original.kind !== 'project' || !original.workspaces?.length) return context;
  if (previous === undefined) {
    const lock = await new LockfileReader().readOptional(root);
    if (!lock.ok) throw new Error(lock.diagnostics.map((d) => d.message).join('\n'));
    previous = lock.value;
  }
  const names = new Map<string, string>([[original.name, '.']]);
  for (const path of await memberDirectories(root, original, previous, diagnostics)) {
    const directory = join(root, path);
    const contents = await readFile(join(directory, 'uapkg.json'), 'utf8');
    let manifest: Manifest;
    try {
      const parsed = ManifestSchema.safeParse(JSON.parse(contents));
      if (!parsed.success) {
        throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'));
      }
      manifest = parsed.data;
    } catch (error) {
      throw new Error(
        'Invalid workspace member at ' +
          path +
          '/uapkg.json. ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    if (manifest.kind === 'project') throw new Error('Nested projects cannot be workspace members: ' + path);
    const other = names.get(manifest.name);
    if (other) throw new Error('Duplicate workspace name "' + manifest.name + '" at ' + other + ' and ' + path + '.');
    names.set(manifest.name, path);
    members.push({ path, directory, original: manifest, manifest, contents });
  }
  return context;
}

export interface MemberEdit {
  member?: string;
  originalManifest?: Manifest;
  stagedManifest?: Manifest;
}

export async function prepareWorkspace(
  root: string,
  original: Manifest,
  previous?: Lockfile | null,
  edit: MemberEdit = {},
): Promise<WorkspaceContext> {
  const discovered = await discoverWorkspace(root, original, previous);
  let members = discovered.members;
  if (edit.member) {
    const selected = members.find((item) => item.original.name === edit.member);
    if (!selected)
      throw new Error('Unknown workspace member "' + edit.member + '". Check the root workspaces patterns.');
    if (edit.originalManifest && !isDeepStrictEqual(edit.originalManifest, selected.original))
      throw new Error('Workspace member changed before the edit: ' + selected.path);
    const staged = edit.stagedManifest;
    if (staged) {
      if (staged.name !== selected.original.name || staged.kind !== selected.original.kind)
        throw new Error('A dependency edit cannot change workspace member identity.');
      members = members.map((item) => (item === selected ? { ...item, original: staged } : item));
    }
  }
  const context = { ...discovered, members };
  const expand = (manifest: Manifest) => expandWorkspaceManifest(manifest, context, 'resolve');
  return {
    ...context,
    manifest: expand(original),
    members: members.map((member) => ({ ...member, manifest: expand(member.original) })),
  };
}

/** A nested non-member keeps standalone command behavior, even inside a workspace checkout. */
export async function findWorkspace(start: string): Promise<WorkspaceContext | undefined> {
  let nearest: string | undefined;
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const file = join(dir, 'uapkg.json');
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info) {
      nearest ??= dir;
      const raw = JSON.parse(await readFile(file, 'utf8'));
      if (raw?.kind === 'project') {
        if (!raw.workspaces && !raw.catalog && !raw.catalogs) return;
        const context = await discoverWorkspace(dir, ManifestSchema.parse(raw));
        if (dir === nearest) return context;
        const owner = nearest;
        const physical = await realpath(owner);
        if (context.members.some((item) => !relative(item.directory, owner) || !relative(item.directory, physical)))
          return context;
        return;
      }
    }
    if (dirname(dir) === dir) return;
  }
}

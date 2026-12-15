import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LockfileSchema, ManifestSchema, type Lockfile, type Manifest } from '@uapkg/package-manifest-schema';
import { containsPath, overlapsShardStorage } from '#installer/core/WorkspaceInstallPath.ts';

/** Install destinations cannot own even a parent of a checkout. Never follow a destination's leaf link. */
export async function protectLocalSources(
  workspace: string,
  manifest?: Manifest,
  ...locks: (Lockfile | null | undefined)[]
) {
  const paths = new Set<string>();
  for (const bucket of [
    manifest?.dependencies,
    manifest?.devDependencies,
    manifest?.peerDependencies,
    manifest?.shards,
  ]) {
    for (const dependency of Object.values(bucket ?? {})) if (dependency.local) paths.add(dependency.local);
  }
  if (manifest?.kind === 'project') {
    for (const override of Object.values(manifest.overrides ?? {})) if (override.link) paths.add(override.link);
  }
  for (const lock of locks) {
    for (const member of Object.values(lock?.workspaces?.members ?? {})) paths.add(member.path);
    for (const entry of [...Object.values(lock?.packages ?? {}), ...Object.values(lock?.shards ?? {})]) {
      if (entry.local) paths.add(entry.local);
    }
  }
  const root = paths.size ? await realpath(workspace) : workspace;
  const protectedPaths = new Set<string>();
  for (const path of paths) {
    const lexical = resolve(root, path);
    const physical = await realpath(lexical).catch((error: NodeJS.ErrnoException) => {
      // Removal must work after the developer moved or deleted a checkout.
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return lexical;
    });
    for (const source of [lexical, physical]) {
      if (
        containsPath(source, root) ||
        containsPath(join(root, '.uapkg'), source) ||
        overlapsShardStorage(root, source)
      ) {
        throw new Error('Local source overlaps project or managed state: ' + path);
      }
      protectedPaths.add(source);
    }
  }
  const normalized = [...protectedPaths].map((path) => path.toLowerCase());
  const check = (destination: string) => {
    if (!normalized.length) return;
    const candidate = resolve(root, destination).toLowerCase();
    for (const source of normalized) {
      if (containsPath(candidate, source) || containsPath(source, candidate)) {
        throw new Error(`"${destination}" overlaps a local source at "${source}". Choose a separate install path.`);
      }
    }
  };
  return { check, localSources: [...protectedPaths] };
}

/** Interrupted updates may be resumed by the CLI before a new graph has been resolved. */
export async function protectRecordedSources(workspace: string, recovery = false) {
  const read = async (file: string) =>
    readFile(join(workspace, file), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  const manifest = await read('uapkg.json');
  const lock = await read('uapkg.lock');
  const project = manifest === undefined ? undefined : ManifestSchema.parse(JSON.parse(manifest));
  const previous = lock === undefined ? undefined : LockfileSchema.parse(JSON.parse(lock));
  const recorded = await protectLocalSources(workspace, project, previous);
  if (!recovery || project?.kind !== 'project' || !project.workspaces?.length) return recorded;
  // A checkout may already exist on disk even if the previous installation never committed its lock.
  const { discoverWorkspace } = await import('@uapkg/package-manifest');
  const { members } = await discoverWorkspace(workspace, project, previous ?? null);
  const root = await realpath(workspace);
  return {
    ...recorded,
    check(destination: string) {
      recorded.check(destination);
      const candidate = resolve(root, destination).toLowerCase();
      for (const member of members) {
        const source = resolve(root, member.path).toLowerCase();
        if (containsPath(source, candidate) || containsPath(candidate, source))
          throw new Error('Cannot restore an installation over workspace member ' + member.path);
      }
    },
  };
}

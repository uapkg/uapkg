import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, posix, relative, resolve, sep, isAbsolute } from 'node:path';
import { projectStateDirectory, sha256, stateDirectoryExists } from '@uapkg/common';
import type { Diagnostic } from '@uapkg/diagnostics';
import { PLUGIN_MOUNT_MARKER, type Lockfile, type ProjectManifest } from '@uapkg/package-manifest-schema';

const generated = /^(?:\.git|\.uapkg|node_modules|Binaries|Intermediate|DerivedDataCache|Saved)$/i;
const glob = /[*?[{(]/;
const key = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
const portable = (path: string) => path.split(sep).join('/');

async function list(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Use receipts even after a path override or a lock entry has been removed.
 * No source directory or managed archive has to be opened to discover its owner. */
async function excludedPaths(root: string, manifest: ProjectManifest, previous?: Lockfile | null) {
  const paths = new Set<string>();
  const add = (path?: string) => {
    if (!path) return;
    const rel = relative(root, resolve(root, path));
    if (rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)) paths.add(key(portable(rel)));
  };
  for (const bucket of [manifest.dependencies, manifest.peerDependencies, manifest.overrides]) {
    for (const entry of Object.values(bucket ?? {})) add(entry.path);
  }
  for (const shard of Object.values(previous?.shards ?? {})) if (!shard.local) add(shard.path);
  for (const entry of Object.values(previous?.packages ?? {})) if (!entry.local) add(entry.git?.path);
  const state = await projectStateDirectory(root, 'read');
  const hashes = new Set<string>();
  for (const name of ['installed', 'mounts', 'shard-receipts']) {
    const dir = join(state, name);
    if (!(await stateDirectoryExists(dir, false))) continue;
    for (const entry of await list(dir)) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      if (name === 'shard-receipts') hashes.add(entry.name.slice(0, -5));
      else {
        const receipt = JSON.parse(await readFile(join(dir, entry.name), 'utf8'));
        add(name === 'installed' ? receipt.installedPath : receipt.path);
      }
    }
  }
  return (path: string) => {
    if (/^Source(?:\/|$)/i.test(path)) return 'WORKSPACE_ROOT_SOURCE' as const;
    if (/^Plugins\/uapkg(?:\/|$)/i.test(path)) return 'WORKSPACE_MANAGED_DIRECTORY' as const;
    let prefix = '';
    for (const part of path.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      if (generated.test(part) || paths.has(key(prefix)) || (hashes.size > 0 && hashes.has(sha256(key(prefix)))))
        return 'WORKSPACE_MANAGED_DIRECTORY' as const;
    }
    return;
  };
}

export async function memberDirectories(
  root: string,
  project: ProjectManifest,
  previous: Lockfile | null | undefined,
  diagnostics: Diagnostic[],
) {
  const patterns = project.workspaces ?? [];
  if (!patterns.length) return [];
  const excluded = await excludedPaths(root, project, previous);
  const physicalRoot = await realpath(root);
  const entries = new Map<string, string>();
  const normalize = (pattern: string) => posix.normalize(pattern).replace(/\/$/, '');
  const negative = patterns.filter((p) => p.startsWith('!')).map((p) => key(normalize(p.slice(1))));
  const children = new Map<string, string[]>();
  const mounted = new Set<string>();
  async function directories(path: string) {
    const cached = children.get(path);
    if (cached) return cached;
    const contents = await list(join(root, path));
    // A custom install path can outlive the declaration and the local receipt cache.
    if (contents.some((entry) => entry.name.toLowerCase() === PLUGIN_MOUNT_MARKER)) mounted.add(path);
    const names = mounted.has(path)
      ? []
      : contents
          .filter((e) => e.isDirectory() && !e.isSymbolicLink())
          .map((e) => e.name)
          .sort();
    children.set(path, names);
    return names;
  }
  for (const pattern of new Set(patterns)) {
    if (pattern.startsWith('!')) continue;
    const normalized = normalize(pattern);
    if (normalized === '.' || normalized === '') continue;
    const parts = normalized.split('/');
    const wildcard = parts.findIndex((p) => glob.test(p));
    const fixed = parts.slice(0, wildcard === -1 ? parts.length : wildcard).join('/');
    const reason = excluded(fixed);
    if (reason) {
      const message =
        reason === 'WORKSPACE_ROOT_SOURCE'
          ? 'Project source modules already belong to the root uapkg.json.'
          : 'Generated directories and uapkg-managed installations cannot be workspace members.';
      diagnostics.push({
        code: reason,
        level: 'warning',
        message: 'Ignoring workspace entry "' + pattern + '". ' + message,
        data: { pattern },
      });
      continue;
    }
    const seen = new Set<string>();
    const matches = new Set<string>();
    async function visit(path: string, index: number): Promise<void> {
      const state = index + '/' + path;
      if (seen.has(state)) return;
      seen.add(state);
      if (path && (excluded(path) || negative.some((p) => posix.matchesGlob(key(path), p)))) return;
      const part = parts[index];
      if (part === undefined) {
        if (path) matches.add(path);
        return;
      }
      if (part === '**') await visit(path, index + 1);
      for (const child of await directories(path)) {
        if (part !== '**' && !posix.matchesGlob(key(child), key(part))) continue;
        await visit(path ? path + '/' + child : child, part === '**' ? index : index + 1);
      }
    }
    await visit('', 0);
    for (const path of [...matches].sort()) {
      if (entries.has(key(path))) continue;
      const directory = join(root, path);
      const info = await lstat(join(directory, 'uapkg.json')).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) continue;
      await directories(path);
      if (mounted.has(path)) continue;
      if (!info.isFile() || relative(physicalRoot, await realpath(directory)) !== path.split('/').join(sep))
        throw new Error('Expected a regular workspace manifest inside the project at ' + path);
      entries.set(key(path), path);
    }
    if (
      !glob.test(normalized) &&
      !entries.has(key(normalized)) &&
      !negative.some((p) => posix.matchesGlob(key(normalized), p))
    ) {
      diagnostics.push({
        code: 'WORKSPACE_MANIFEST_MISSING',
        level: 'warning',
        message:
          'Ignoring workspace entry "' +
          pattern +
          '". Expected a directory inside the project with a regular uapkg.json and no directory links.',
        data: { pattern },
      });
    }
  }
  return [...entries.values()];
}

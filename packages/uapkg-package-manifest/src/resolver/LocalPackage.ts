import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { sha256Prefixed, stableStringify } from '@uapkg/common';
import { AssetHashSchema, experimentClaims } from '@uapkg/common-schema';
import {
  effectiveShardBuild,
  PLUGIN_MOUNT_MARKER,
  SHARD_MANAGED_PATHS,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import type { WorkspaceContext } from '#package-manifest/workspaces/Workspace.ts';
import { ManifestReader } from '#package-manifest/io/ManifestReader.ts';
import { inspectShardSource } from '#package-manifest/git/GitSource.ts';

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function overlapsManagedPath(root: string, folder: string) {
  return ['.uapkg', ...SHARD_MANAGED_PATHS].some((prefix) => {
    const reserved = resolve(root, prefix);
    return contains(reserved, folder) || contains(folder, reserved);
  });
}

/** A checkout pins its resolution inputs, never the author's mutable source tree. */
export async function readLocalPackage(
  workspace: string,
  directory: string,
  name: string,
  expected: 'plugin' | 'shard' | 'auto',
  workspaces?: WorkspaceContext,
) {
  // A navigation link may resolve all the way back to an otherwise valid local checkout.
  const requested = resolve(workspace, directory);
  if (overlapsManagedPath(workspace, requested)) throw new Error('Unsafe local source for ' + name + ': ' + directory);
  const root = await realpath(workspace);
  const folder = await realpath(requested);
  const path = relative(root, folder);
  if (isAbsolute(path) || contains(folder, root) || overlapsManagedPath(root, folder))
    throw new Error('Unsafe local source for ' + name + ': ' + directory);
  const local = path.split(sep).join('/');
  if (!(await lstat(resolve(folder, 'uapkg.json'))).isFile())
    throw new Error('Expected a regular uapkg.json in ' + local);
  const member = workspaces?.members.find((entry) => entry.path === local);
  let manifest: Manifest;
  if (member) {
    if ((await readFile(resolve(folder, 'uapkg.json'), 'utf8')) !== member.contents)
      throw new Error('Workspace member changed during resolution: ' + local + '/uapkg.json');
    manifest = member.manifest;
  } else {
    const result = await new ManifestReader().read(folder);
    if (!result.ok)
      throw new Error(
        result.diagnostics
          .flatMap((d) => (d.code === 'MANIFEST_INVALID' ? [d.message, ...d.data.issues] : [d.message]))
          .join('\n'),
      );
    manifest = result.value;
    for (const bucket of [manifest.dependencies, manifest.peerDependencies]) {
      if (Object.values(bucket ?? {}).some((dep) => dep.catalog !== undefined || dep.workspace !== undefined))
        throw new Error(
          'Only workspace members can use workspace: or catalog: references. Check ' + local + '/uapkg.json.',
        );
    }
  }
  const kind = manifest.kind;
  if (manifest.name !== name || kind === 'project' || (expected !== 'auto' && kind !== expected))
    throw new Error(
      'Expected ' + expected + ' "' + name + '" at ' + local + ', found ' + manifest.kind + ' "' + manifest.name + '".',
    );
  let descriptor: string | undefined;
  let descriptorContent: string | undefined;
  let sources: string[] = [];
  if (manifest.kind === 'plugin') {
    const children = await readdir(folder, { withFileTypes: true });
    if (children.some((entry) => entry.name.toLowerCase() === PLUGIN_MOUNT_MARKER))
      throw new Error('Cannot use a managed mount as a local plugin. Refer to the original checkout: ' + local);
    const files = children.filter((entry) => /\.uplugin$/i.test(entry.name));
    if (files.length !== 1 || !files[0]?.isFile())
      throw new Error('Expected one regular .uplugin descriptor in ' + local);
    descriptor = files[0].name;
    descriptorContent = (await readFile(resolve(folder, descriptor), 'utf8')).replaceAll('\r\n', '\n');
  } else {
    sources = await inspectShardSource(folder, { ...manifest, local: true });
  }
  const metadata = stableStringify({
    name,
    kind,
    version: manifest.version,
    ...experimentClaims(manifest),
    dependencies: manifest.dependencies,
    peerDependencies: manifest.peerDependencies,
    ...(manifest.kind === 'plugin' && manifest.mount && { mount: manifest.mount }),
    ...(manifest.kind === 'shard' && { shardType: manifest.shardType, build: effectiveShardBuild(manifest) }),
    descriptor,
    descriptorContent,
  });
  const integrity = AssetHashSchema.parse(sha256Prefixed(metadata));
  return {
    local,
    manifest,
    integrity,
    descriptor,
    sources,
    ...(member ? { member: true } : {}),
  };
}

export type LocalPackage = Awaited<ReturnType<typeof readLocalPackage>>;

/** Only follow filesystem declarations reached through developer-owned manifests. */
export async function localPlugins(
  workspace: string,
  root: Manifest,
  workspaces?: WorkspaceContext,
  checkouts = new Map<string, LocalPackage>(),
) {
  // Unreal can already see a checkout through an alias declared by any parent.
  // Keep the lexical paths for discovery, separate from the canonical lockfile path.
  const plugins = new Map<string, LocalPackage & { declaredPaths: Set<string> }>();
  async function add(name: string, directory: string) {
    const other = plugins.get(name);
    const declared = relative(workspace, directory);
    if (other && directory === resolve(workspace, other.local)) return;
    const key = JSON.stringify([name, directory]);
    if (checkouts.has(key)) return;
    const source = await readLocalPackage(workspace, directory, name, 'auto', workspaces);
    if (source.manifest.kind === 'shard') {
      checkouts.set(key, source);
      return;
    }
    if (other && other.local !== source.local)
      throw new Error('Conflicting local sources for ' + name + ': ' + other.local + ' and ' + source.local);
    if (other) {
      other.declaredPaths.add(declared);
      return;
    }
    plugins.set(name, { ...source, declaredPaths: new Set([declared]) });
    await visit(source.manifest, resolve(workspace, source.local));
  }
  async function visit(manifest: Manifest, directory: string) {
    for (const map of [manifest.dependencies, manifest.peerDependencies]) {
      for (const [name, dep] of Object.entries(map ?? {})) {
        if (!dep.local) continue;
        await add(name, resolve(directory, dep.local));
      }
    }
  }
  if (root.kind !== 'shard') await visit(workspaces?.manifest ?? root, workspace);
  for (const member of workspaces?.members ?? []) {
    if (member.manifest.kind === 'plugin' && plugins.get(member.manifest.name)?.local !== member.path)
      await add(member.manifest.name, resolve(workspace, member.path));
  }
  return plugins;
}

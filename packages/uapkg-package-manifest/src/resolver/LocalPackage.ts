import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { sha256Prefixed, stableStringify } from '@uapkg/common';
import { AssetHashSchema } from '@uapkg/common-schema';
import { SHARD_MANAGED_PATHS, type Manifest } from '@uapkg/package-manifest-schema';
import type { WorkspaceContext } from '#package-manifest/workspaces/Workspace.ts';
import { ManifestReader } from '#package-manifest/io/ManifestReader.ts';
import { DevDependencyPolicy } from '#package-manifest/core/DevDependencyPolicy.ts';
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
  kind: 'plugin' | 'shard',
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
    if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join('\n'));
    manifest = result.value;
    for (const bucket of [manifest.dependencies, manifest.peerDependencies, manifest.shards]) {
      if (Object.values(bucket ?? {}).some((dep) => dep.catalog !== undefined || dep.workspace !== undefined))
        throw new Error(
          'Only workspace members can use workspace: or catalog: references. Check ' + local + '/uapkg.json.',
        );
    }
  }
  if (manifest.name !== name || manifest.kind !== kind)
    throw new Error(
      'Expected ' + kind + ' "' + name + '" at ' + local + ', found ' + manifest.kind + ' "' + manifest.name + '".',
    );
  let descriptor: string | undefined;
  let descriptorContent: string | undefined;
  let sharedSources: string[] | undefined;
  let sharedOnly = false;
  if (kind === 'plugin') {
    const files = (await readdir(folder, { withFileTypes: true })).filter((entry) => /\.uplugin$/i.test(entry.name));
    if (files.length !== 1 || !files[0]?.isFile())
      throw new Error('Expected one regular .uplugin descriptor in ' + local);
    descriptor = files[0].name;
    descriptorContent = (await readFile(resolve(folder, descriptor), 'utf8')).replaceAll('\r\n', '\n');
  } else {
    ({ sharedSources, sharedOnly } = await inspectShardSource(folder, {
      local: true,
      shared: manifest.shared,
      consumer: manifest.consumer,
    }));
  }
  const metadata = stableStringify({
    name,
    kind,
    version: manifest.version,
    dependencies: manifest.dependencies,
    ...(member ? { devDependencies: manifest.devDependencies } : {}),
    peerDependencies: manifest.peerDependencies,
    shards: manifest.shards,
    // The shared-only facade and module declarations affect the API. Adding a
    // translation unit to a normal checkout without changing its API does not.
    ...(sharedOnly && { sharedOnly }),
    ...(manifest.shared && { shared: manifest.shared }),
    ...(manifest.consumer && { consumer: manifest.consumer }),
    descriptor,
    descriptorContent,
  });
  const integrity = AssetHashSchema.parse(sha256Prefixed(metadata));
  return {
    local,
    manifest,
    integrity,
    descriptor,
    ...(sharedSources && { sharedSources }),
    ...(sharedOnly && { sharedOnly }),
    ...(member ? { member: true } : {}),
  };
}

export type LocalPackage = Awaited<ReturnType<typeof readLocalPackage>>;

/** Only follow filesystem declarations reached through developer-owned manifests. */
export async function localPlugins(workspace: string, root: Manifest, workspaces?: WorkspaceContext) {
  const plugins = new Map<string, LocalPackage>();
  const policy = new DevDependencyPolicy();
  async function add(name: string, directory: string) {
    const other = plugins.get(name);
    if (other && directory === resolve(workspace, other.local)) return;
    const source = await readLocalPackage(workspace, directory, name, 'plugin', workspaces);
    if (other && other.local !== source.local)
      throw new Error('Conflicting local sources for ' + name + ': ' + other.local + ' and ' + source.local);
    if (other) return;
    plugins.set(name, source);
    await visit(source.manifest, resolve(workspace, source.local), !!source.member);
  }
  async function visit(manifest: Manifest, directory: string, developmentRoot: boolean) {
    for (const { map } of policy.pickBuckets(manifest, developmentRoot)) {
      for (const [name, dep] of Object.entries(map)) {
        if (!dep.local) continue;
        await add(name, resolve(directory, dep.local));
      }
    }
  }
  await visit(workspaces?.manifest ?? root, workspace, true);
  for (const member of workspaces?.members ?? []) {
    if (member.manifest.kind === 'plugin' && plugins.get(member.manifest.name)?.local !== member.path)
      await add(member.manifest.name, resolve(workspace, member.path));
  }
  return plugins;
}

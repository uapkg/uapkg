import fs from 'node:fs';
import path from 'node:path';
import { discoverEntries, prepareLifecycleEntry, runLifecycleEntry } from '@uapkg/lifecycle';
import type { WorkspaceContext } from '@uapkg/package-manifest';
import { CheckoutPathSchema, defaultPluginInstallPath } from '@uapkg/package-manifest-schema';
import type { PackManifest, PackOptions } from '#pack/contracts/PackTypes.ts';

export async function runPrepack(
  pluginRoot: string,
  manifest: PackManifest,
  options: PackOptions,
  workspaceRoot = pluginRoot,
): Promise<boolean> {
  if (manifest.kind === 'shard') return false;
  const entry = discoverEntries(pluginRoot, manifest, ['prepack']).prepack;
  if (!entry || options.dryRun || options.ignoreScripts) return false;
  const selector = manifest.lifecycle?.runtime?.node;
  let nodeExecutable = options.nodeExecutable;
  if (selector && !nodeExecutable) {
    if (!options.resolveNode)
      throw new Error('The prepack hook requests Node ' + selector + ' but no runtime resolver was provided.');
    nodeExecutable = await options.resolveNode(selector, workspaceRoot);
  }
  await runLifecycleEntry({
    kind: 'prepack',
    entry,
    packageRoot: pluginRoot,
    workspaceRoot,
    workDir: pluginRoot,
    nodeExecutable,
  });
  return true;
}

/** Never traverse installed packages or include uapkg's workstation-specific files. */
export function excludedPackagePaths(
  root: string,
  manifest: PackManifest,
  workspace?: WorkspaceContext,
): (file: string) => boolean {
  const paths = new Set([
    '.git',
    'node_modules',
    'uapkg.lock',
    '.uapkg/integration-ownership.json',
    '.uapkg/config.json',
    '.uapkg/state',
    'Plugins/uapkg/.shards',
    'Plugins/uapkg/UapkgShardRules',
  ]);
  if (workspace) {
    const physical = fs.realpathSync(root);
    for (const member of workspace.members) {
      const rel = path.relative(physical, member.directory);
      if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
        paths.add(rel.split(path.sep).join('/'));
    }
  }
  function excludeDependency(name: string, source: unknown) {
    paths.add(defaultPluginInstallPath(name));
    if (source && typeof source === 'object' && 'path' in source && typeof source.path === 'string') {
      paths.add(path.posix.normalize(source.path).replace(/\/$/, ''));
    }
  }
  for (const bucket of [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies]) {
    for (const [name, declaration] of Object.entries(bucket ?? {})) excludeDependency(name, declaration);
  }
  const lock = path.join(root, 'uapkg.lock');
  if (fs.existsSync(lock)) {
    const data = JSON.parse(fs.readFileSync(lock, 'utf8'));
    for (const [name, value] of Object.entries(data.packages ?? {})) {
      excludeDependency(name, value && typeof value === 'object' && 'git' in value ? value.git : undefined);
    }
    for (const entry of Object.values(data.shards ?? {})) {
      if (entry && typeof entry === 'object' && 'path' in entry && typeof entry.path === 'string')
        paths.add(path.posix.normalize(entry.path).replace(/\/$/, ''));
    }
    // A manifest may have switched to published dependencies since the last install.
    // Keep previous in-tree checkouts private without touching external source directories.
    for (const entry of [...Object.values(data.packages ?? {}), ...Object.values(data.shards ?? {})]) {
      if (!entry || typeof entry !== 'object' || !('local' in entry)) continue;
      const local = CheckoutPathSchema.safeParse(entry.local);
      if (!local.success) continue;
      const folder = path.posix.normalize(local.data).replace(/\/$/, '');
      if (folder !== '.' && folder !== '..' && !folder.startsWith('../')) paths.add(folder);
    }
  }
  const excluded = process.platform === 'win32' ? new Set([...paths].map((file) => file.toLowerCase())) : paths;
  return (file) => {
    const segments = (process.platform === 'win32' ? file.toLowerCase() : file).split('/');
    while (segments.length) {
      if (excluded.has(segments.join('/'))) return true;
      segments.pop();
    }
    return false;
  };
}

export async function releaseEntryFiles(
  root: string,
  manifest: PackManifest,
  excluded: (file: string) => boolean,
): Promise<Set<string>> {
  const files = new Set<string>();
  const entries = Object.values(discoverEntries(root, manifest));
  if (manifest.kind === 'shard' && entries.length)
    throw new Error('Shards cannot declare lifecycle or integration entries.');
  for (const entry of entries) {
    const bundle = await prepareLifecycleEntry(root, entry);
    for (const file of bundle.files) {
      if (excluded(file)) throw new Error('Lifecycle entry uses an excluded workspace file: ' + file);
      files.add(file);
    }
  }
  return files;
}

import { realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { stateDirectoryExists } from '@uapkg/common';
import type { Lockfile, Manifest, ProjectManifest } from '@uapkg/package-manifest-schema';
import { readLocalPackage, type WorkspaceContext } from '@uapkg/package-manifest';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import type { DiskStateEntry } from '#installer/core/DiskStateInspector.ts';

export function assertVendorMounts(entries: ReadonlyMap<string, DiskStateEntry>) {
  for (const [name, entry] of entries) {
    if (entry.local?.mount)
      throw new Error(
        'Vendoring ' +
          name +
          ' requires a plugin mount. Move the checkout under Plugins/ or add its in-project parent to AdditionalPluginDirectories.',
      );
  }
}

/** Check the declared paths as well as the canonical lock paths. A link can point back inside the same checkout. */
export async function assertVendorSources(
  workspace: string,
  manifest: ProjectManifest,
  lock: Lockfile,
  context?: WorkspaceContext,
) {
  for (const [name, override] of Object.entries(manifest.overrides ?? {})) {
    if (override.link)
      throw new Error(
        'Vendoring cannot include temporary links. Run "uapkg unlink ' +
          name +
          '" or use an in-project local: dependency.',
      );
  }
  const root = await realpath(workspace);
  async function localPath(name: string, path: string) {
    if (!containsPath(root, path) || path === root)
      throw new Error(
        'Cannot vendor external local dependency ' +
          name +
          '. Move its source into this project or use a registry or Git dependency.',
      );
    let current = root;
    for (const part of relative(root, path).split(sep)) {
      current = resolve(current, part);
      if (!(await stateDirectoryExists(current, false)))
        throw new Error('Missing vendored local dependency ' + name + ' at ' + current);
    }
  }
  async function declarations(owner: Manifest, directory: string, development: boolean) {
    for (const bucket of [
      owner.dependencies,
      owner.peerDependencies,
      owner.shards,
      development ? owner.devDependencies : undefined,
    ]) {
      for (const [name, source] of Object.entries(bucket ?? {})) {
        if (source.local) await localPath(name, resolve(directory, source.local));
      }
    }
  }
  await declarations(manifest, root, true);
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!entry.local) continue;
    const directory = resolve(root, entry.local);
    await localPath(name, directory);
    const pkg = await readLocalPackage(root, entry.local, name, 'plugin', context);
    await declarations(pkg.manifest, directory, !!pkg.member);
  }
  for (const entry of Object.values(lock.shards ?? {})) {
    if (!entry.local) continue;
    const directory = resolve(root, entry.local);
    await localPath(entry.name, directory);
    const pkg = await readLocalPackage(root, entry.local, entry.name, 'shard', context);
    await declarations(pkg.manifest, directory, false);
  }
}

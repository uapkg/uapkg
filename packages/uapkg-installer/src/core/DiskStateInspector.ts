import { containsPath, workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { safeJsonParse } from '@uapkg/common';
import type { InstallPath, PackageName, PackageVersion } from '@uapkg/common-schema';
import { DiagnosticBag, type Result } from '@uapkg/diagnostics';
import { localPlugins, readLocalPackage, type WorkspaceContext } from '@uapkg/package-manifest';
import { type Lockfile, type Manifest, ManifestSchema } from '@uapkg/package-manifest-schema';
import { LocalPluginLinks, type PluginSwitchEffect } from '#installer/core/LocalPluginLinks.ts';
import { DownloadFailure } from '#installer/core/PackageDownloader.ts';
import { PluginLinkDuplicateError, PluginLinkVisibility } from '#installer/core/PluginLinkVisibility.ts';
import {
  activeOverride,
  checkPluginShards,
  pluginInstallPath,
  type LocalPluginTarget,
} from '#installer/core/LocalPluginCheckout.ts';
import { describeSwitchEffects, switchRequiresForce } from '#installer/core/PluginSwitchPreview.ts';
import {
  inspectLocalPlugin,
  localMounts,
  pluginSearchRoots,
  type LocalMount,
  type LocalPlugin,
} from '#installer/core/LocalPluginMounts.ts';

/**
 * What we found at a given install path on disk.
 */
export interface DiskStateEntry {
  readonly path: InstallPath;
  readonly exists: boolean;
  readonly hasManifest: boolean;
  readonly installedName?: PackageName;
  readonly installedVersion?: PackageVersion;
  readonly restoreIdentity?: string;
  readonly checkout?: {
    local: string;
    descriptor: string;
    installedPath: string;
    linked: boolean;
    tracked: boolean;
    needsSync: boolean;
  };
  readonly local?: LocalPlugin;
}

/**
 * Determines the current on-disk state of every package referenced in a
 * lockfile. Temporary links also inspect Unreal's search roots for duplicates.
 * Discovery is read-only and never confers ownership of a visible plugin.
 */
export class DiskStateInspector {
  constructor(private readonly mode: 'activate' | 'read' = 'activate') {}

  async inspect(
    manifestRoot: string,
    lockfile: Lockfile,
    manifest?: Manifest,
    force = false,
    previewLink?: (
      target: LocalPluginTarget,
      local: string,
      effects: PluginSwitchEffect[],
    ) => ReturnType<LocalPluginLinks['link']>,
    mounts?: ReadonlyMap<PackageName, LocalMount>,
    workspaces?: WorkspaceContext,
    links = new LocalPluginLinks(new PluginLinkVisibility(manifestRoot)),
  ): Promise<Result<Map<PackageName, DiskStateEntry>>> {
    const result = new Map<PackageName, DiskStateEntry>();
    const bag = new DiagnosticBag();
    let sources, roots;
    if (Object.values(lockfile.packages).some((entry) => entry.local)) {
      try {
        mounts ??= await localMounts(manifestRoot);
        roots = await pluginSearchRoots(manifestRoot, manifest?.kind === 'project' && manifest.vendor === true);
        sources = manifest && (await localPlugins(manifestRoot, manifest, workspaces));
      } catch (error) {
        bag.addError('INSTALL_PATH_INVALID', String(error), { workspace: manifestRoot });
        return bag.toFailure();
      }
    }

    // Membership alone never mounts a plugin. Index explicit uses once, including
    // those declared by transitive local plugins outside the workspace.
    const referenced = new Set<string>();
    if (workspaces && sources) {
      for (const owner of [workspaces.manifest, ...Array.from(sources.values(), (pkg) => pkg.manifest)]) {
        for (const bucket of [owner.dependencies, owner.peerDependencies]) {
          if (!bucket) continue;
          for (const [name, declaration] of Object.entries(bucket)) if (declaration.local) referenced.add(name);
        }
      }
    }
    for (const [pkgName, entry] of Object.entries(lockfile.packages)) {
      const relPath = pluginInstallPath(pkgName, lockfile, manifest);
      try {
        const name = pkgName as PackageName;
        const mount = mounts?.get(name);
        const link = activeOverride(manifest, pkgName, entry)?.link;
        if (entry.local) {
          if (link || (manifest?.kind === 'project' && manifest.patchedDependencies?.[pkgName])) {
            throw new Error(`Local dependency ${pkgName} cannot be patched or linked. Edit its checkout directly.`);
          }
          const resolved = sources?.get(pkgName);
          const pkg = sources ? resolved : await readLocalPackage(manifestRoot, entry.local, pkgName, 'plugin');
          if (!pkg)
            throw new Error(`Local dependency ${pkgName} is missing from the project's local dependency graph.`);
          const dependencies = pkg.manifest.dependencies ?? {};
          const peers = pkg.manifest.peerDependencies ?? {};
          if (
            Object.keys(peers).some((child) => !Object.hasOwn(entry.dependencies ?? {}, child)) ||
            Object.keys(dependencies).some(
              (child) => !Object.hasOwn(entry.dependencies ?? {}, child) && !Object.hasOwn(entry.shards ?? {}, child),
            ) ||
            Object.entries(entry.dependencies ?? {}).some(
              ([child, version]) =>
                (!Object.hasOwn(dependencies, child) && !Object.hasOwn(peers, child)) ||
                lockfile.packages[child as PackageName]?.version !== version,
            )
          ) {
            throw new Error(`Dependencies for local plugin ${pkgName} do not match uapkg.lock. Run "uapkg install".`);
          }
          const project = await realpath(manifestRoot);
          const declared =
            resolved &&
            [...resolved.declaredPaths].find((path) =>
              roots!.some((root) => containsPath(root, resolve(project, path))),
            );
          const local = await inspectLocalPlugin(
            manifestRoot,
            relPath,
            entry,
            pkg,
            roots!,
            mount,
            declared,
            !pkg.member || referenced.has(pkgName),
          );
          if (!local.mount && (!pkg.member || referenced.has(pkgName)) && !containsPath(project, local.source))
            bag.addWarning(
              'PLUGIN_LINK_VISIBLE',
              'Unreal already discovers the external checkout for ' +
                pkgName +
                ' at ' +
                local.installedPath +
                '. Build products here can be shared across projects. Remove the manual search path or alias to use an isolated mount.',
              { packageName: pkgName },
            );
          if (previewLink && local.recoverIdentity)
            bag.addInfo('PLUGIN_MOUNT_RECOVERY', 'Would restore the local plugin mount receipt at ' + relPath + '.', {
              packageName: pkgName,
              path: relPath,
              dryRun: true,
            });
          if (entry.shards)
            await checkPluginShards(
              await realpath(manifestRoot),
              local.source,
              pkg.manifest,
              entry,
              lockfile,
              manifest,
            );
          result.set(name, {
            path: relPath,
            exists: local.current,
            hasManifest: true,
            installedName: name,
            installedVersion: entry.version,
            local,
          });
          continue;
        }
        if (link) {
          if (mount)
            throw new Error(`Remove the previous local dependency ${pkgName} before using a development link.`);
          const target = {
            workspace: manifestRoot,
            name: pkgName,
            lockfile,
            installPath: relPath,
            manifest,
            force,
            automatic: true,
          };
          const effects: PluginSwitchEffect[] = [];
          const found = previewLink
            ? await previewLink(target, link, effects)
            : await links.inspect(target, link, this.mode);
          if (previewLink && found.recoverIdentity)
            bag.addInfo('PLUGIN_LINK_RECOVERY', 'Would restore the development link receipt at ' + relPath + '.', {
              packageName: pkgName,
              path: relPath,
              dryRun: true,
            });
          if (switchRequiresForce(effects)) {
            const impact = describeSwitchEffects(pkgName, effects).join('\n');
            const data = { packageName: pkgName, path: relPath, dryRun: true, requiresForce: true, effects };
            if (!force)
              bag.addError('PLUGIN_LINK_FAILED', `Linking ${pkgName} requires --force. With --force:\n${impact}`, data);
            else bag.addInfo('PLUGIN_LINK_FORCE_PREVIEW', `Linking ${pkgName} with --force:\n${impact}`, data);
          }
          result.set(pkgName as PackageName, {
            path: relPath,
            exists: true,
            hasManifest: false,
            installedName: pkgName as PackageName,
            installedVersion: entry.version,
            checkout: {
              local: link,
              descriptor: found.descriptor,
              installedPath: found.destination,
              linked: found.linked,
              tracked: found.tracked,
              needsSync: found.needsSync,
            },
          });
          continue;
        }
        if (mount && relative(resolve(manifestRoot, mount.path), resolve(manifestRoot, relPath)) === '') {
          // Switching back to a managed release. The verified mount is retired only after source verification.
          result.set(name, { path: relPath, exists: false, hasManifest: false });
          continue;
        }
        const restore = await links.pendingRestore(
          {
            workspace: manifestRoot,
            name: pkgName,
            lockfile,
            installPath: relPath,
            manifest,
          },
          !!previewLink,
        );
        if (restore) {
          if (restore.warning) bag.add(restore.warning);
          result.set(name, { path: relPath, exists: false, hasManifest: false, restoreIdentity: restore.identity });
          continue;
        }
        const absPath = await workspaceInstallPath(manifestRoot, relPath);
        result.set(pkgName as PackageName, await this.inspectOne(absPath, relPath));
      } catch (err) {
        if (err instanceof DownloadFailure) {
          bag.mergeArray(err.diagnostics);
          continue;
        }
        if (err instanceof PluginLinkDuplicateError) {
          bag.add(err.diagnostic);
          continue;
        }
        bag.addError('INSTALL_PATH_INVALID', String(err), { name: pkgName, path: relPath });
        return bag.toFailure();
      }
    }

    return bag.toResult(result);
  }

  private async inspectOne(absPath: string, relPath: InstallPath): Promise<DiskStateEntry> {
    let exists = false;
    try {
      const st = await stat(absPath);
      exists = st.isDirectory();
    } catch {
      exists = false;
    }

    if (!exists) {
      return { path: relPath, exists: false, hasManifest: false };
    }

    const manifestPath = join(absPath, 'uapkg.json');
    let raw: string;
    try {
      raw = await readFile(manifestPath, 'utf-8');
    } catch {
      return { path: relPath, exists: true, hasManifest: false };
    }

    const parsed = safeJsonParse<unknown>(raw, manifestPath);
    if (!parsed.ok) {
      return { path: relPath, exists: true, hasManifest: false };
    }

    const validated = ManifestSchema.safeParse(parsed.value);
    if (!validated.success) {
      return { path: relPath, exists: true, hasManifest: false };
    }

    return {
      path: relPath,
      exists: true,
      hasManifest: true,
      installedName: validated.data.name as PackageName,
      installedVersion: validated.data.version as PackageVersion,
    };
  }
}

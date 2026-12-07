import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { safeJsonParse } from '@uapkg/common';
import type { InstallPath, PackageName, PackageVersion } from '@uapkg/common-schema';
import { DiagnosticBag, type Result } from '@uapkg/diagnostics';
import { type Lockfile, type Manifest, ManifestSchema } from '@uapkg/package-manifest-schema';
import { LocalPluginLinks, type PluginSwitchEffect } from '#installer/core/LocalPluginLinks.ts';
import { pluginInstallPath, type LocalPluginTarget } from '#installer/core/LocalPluginCheckout.ts';
import { describeSwitchEffects, switchRequiresForce } from '#installer/core/PluginSwitchPreview.ts';

/**
 * What we found at a given install path on disk.
 */
export interface DiskStateEntry {
  readonly path: InstallPath;
  readonly exists: boolean;
  readonly hasManifest: boolean;
  readonly installedName?: PackageName;
  readonly installedVersion?: PackageVersion;
  readonly checkout?: { local: string; descriptor: string; installedPath: string };
}

/**
 * Determines the current on-disk state of every package referenced in a
 * lockfile. Scoped to lockfile entries only — files outside the lockfile's
 * install paths are never touched or enumerated.
 *
 * This is the entry point that makes the installer non-destructive: we only
 * know about paths we already own.
 */
export class DiskStateInspector {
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
  ): Promise<Result<Map<PackageName, DiskStateEntry>>> {
    const result = new Map<PackageName, DiskStateEntry>();
    const bag = new DiagnosticBag();

    for (const [pkgName, entry] of Object.entries(lockfile.packages)) {
      const relPath = pluginInstallPath(pkgName, lockfile, manifest);
      try {
        const local =
          manifest?.kind === 'project' && manifest.overrides && Object.hasOwn(manifest.overrides, pkgName)
            ? manifest.overrides[pkgName]?.local
            : undefined;
        if (local) {
          const target = { workspace: manifestRoot, name: pkgName, lockfile, installPath: relPath, manifest, force };
          const effects: PluginSwitchEffect[] = [];
          const found = previewLink
            ? await previewLink(target, local, effects)
            : await new LocalPluginLinks().inspect(target, local);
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
            checkout: { local, descriptor: found.descriptor, installedPath: found.destination },
          });
          continue;
        }
        const absPath = await workspaceInstallPath(manifestRoot, relPath);
        result.set(pkgName as PackageName, await this.inspectOne(absPath, relPath));
      } catch (err) {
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

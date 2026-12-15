import type { InstallPath, PackageName } from '@uapkg/common-schema';
import { createSafetyPathNotProjectManifestDiagnostic, type DiagnosticBag } from '@uapkg/diagnostics';
import { defaultPluginInstallPath, type Dependency, type Manifest } from '@uapkg/package-manifest-schema';

/**
 * Result of resolving the final install path for a single dependency.
 */
export interface ResolvedInstallPath {
  readonly name: PackageName;
  readonly path: InstallPath;
  /** True when the dependency's declared `path` override was ignored. */
  readonly overridden: boolean;
}

/**
 * Decides where each dependency is installed, relative to the manifest root.
 *
 * Rules:
 *  - Project overrides take precedence over dependency paths.
 *  - A dependency's `path` override is honored **only** on project-kind manifests.
 *  - On plugin-kind manifests, any declared `path` is ignored and a
 *    `SAFETY_PATH_NOT_PROJECT_MANIFEST` warning is emitted. The default
 *    `Plugins/uapkg/<name>` location is used.
 */
export class InstallPathResolver {
  /** An explicit project destination, before falling back to a locked Git path or the default. */
  static projectPathFor(manifest: Manifest | undefined, name: string, selector = name): InstallPath | undefined {
    if (manifest?.kind !== 'project') return undefined;
    if (manifest.overrides && Object.hasOwn(manifest.overrides, selector) && manifest.overrides[selector]?.path)
      return manifest.overrides[selector].path;
    for (const bucket of [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies]) {
      if (bucket && Object.hasOwn(bucket, name) && bucket[name]?.path) return bucket[name].path;
    }
    return undefined;
  }

  /**
   * Resolve the install path for a single dependency.
   *
   * Writes at most one warning to `bag`.
   */
  resolve(manifest: Manifest, depName: string, dep: Dependency, bag: DiagnosticBag): ResolvedInstallPath {
    const name = depName as PackageName;
    if (manifest.kind !== 'project' && dep.path !== undefined) {
      const fallback = this.defaultPathFor(depName);
      bag.add(createSafetyPathNotProjectManifestDiagnostic(manifest.name, depName, dep.path, fallback));
      return { name, path: fallback, overridden: true };
    }

    const path = InstallPathResolver.projectPathFor(manifest, depName) ?? dep.path ?? this.defaultPathFor(depName);
    return { name, path, overridden: false };
  }

  defaultPathFor(depName: string): InstallPath {
    return defaultPluginInstallPath(depName);
  }
}

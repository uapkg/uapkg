import type { Dependency, Manifest } from '@uapkg/package-manifest-schema';

/**
 * Policy codifying the uapkg rule:
 *
 *   `devDependencies` apply at development roots. These include the
 *   top-level manifest and every explicitly configured workspace plugin.
 *
 * Transitive `devDependencies` of installed packages are never resolved or
 * installed. This mirrors npm and cargo.
 */
export class DevDependencyPolicy {
  /**
   * @param manifest The manifest being walked.
   * @param isRoot Whether this package is a development root.
   * @returns The set of dependency buckets to walk for this node.
   */
  pickBuckets(
    manifest: Manifest,
    isRoot: boolean,
  ): Array<{ bucket: 'dependencies' | 'devDependencies' | 'peerDependencies'; map: Record<string, Dependency> }> {
    const out: Array<{
      bucket: 'dependencies' | 'devDependencies' | 'peerDependencies';
      map: Record<string, Dependency>;
    }> = [];
    if (manifest.dependencies) out.push({ bucket: 'dependencies', map: manifest.dependencies });
    if (isRoot && manifest.devDependencies) out.push({ bucket: 'devDependencies', map: manifest.devDependencies });
    if (manifest.peerDependencies) out.push({ bucket: 'peerDependencies', map: manifest.peerDependencies });
    return out;
  }

  /**
   * Should a transitive child's `devDependencies` be walked? Always false.
   */
  includeTransitiveDev(): boolean {
    return false;
  }
}

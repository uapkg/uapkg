import { normalizeDependencyDeclaration, type Dependency, type Manifest } from '@uapkg/package-manifest-schema';
import type { DependencyBucket, ManifestInstallOptions } from '@uapkg/package-manifest';

export type PackageOperationName = 'install' | 'add' | 'update' | 'remove';

export type PatchPolicyOptions = Pick<ManifestInstallOptions, 'ignorePatchFailures' | 'allowUnusedPatches'>;

export function findDeclaredDependency(
  manifest: Manifest,
  name: string,
): { bucket: DependencyBucket; dependency: Dependency } | undefined {
  for (const bucket of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const entries = manifest[bucket];
    if (entries && Object.hasOwn(entries, name)) {
      return { bucket, dependency: normalizeDependencyDeclaration(entries[name]) };
    }
  }
  return undefined;
}

/** Format the command shown to users who want to retry with the release-age check disabled. */
export function releaseAgeOverrideCommand(
  command: PackageOperationName,
  args: readonly string[] = [],
  patches: PatchPolicyOptions = {},
): string {
  const quote = (value: string) => (/^[A-Za-z0-9_@./:^*+-]+$/.test(value) ? value : JSON.stringify(value));
  return [
    'uapkg',
    command,
    ...args.filter((arg) => arg !== '--ignore-release-age'),
    ...(patches.allowUnusedPatches ? ['--allow-unused-patches'] : []),
    ...(patches.ignorePatchFailures ? ['--ignore-patch-failures'] : []),
    '--ignore-release-age',
  ]
    .map(quote)
    .join(' ');
}

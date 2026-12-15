import { normalizeDependencyDeclaration, type Dependency, type Manifest } from '@uapkg/package-manifest-schema';
import type { DependencyBucket, ManifestInstallOptions } from '@uapkg/package-manifest';
import { formatRetryCommand } from '@uapkg/lifecycle';
import policy from '#cli/update-policy.json' with { type: 'json' };

export type PackageOperationName = 'install' | 'add' | 'update' | 'remove';

export type PatchPolicyOptions = Pick<ManifestInstallOptions, 'ignorePatchFailures' | 'allowUnusedPatches'>;

export function findDeclaredDependency(
  manifest: Manifest,
  name: string,
  shard = false,
): { bucket: DependencyBucket; dependency: Dependency } | undefined {
  const buckets: DependencyBucket[] = shard ? ['shards'] : ['dependencies', 'devDependencies', 'peerDependencies'];
  for (const bucket of buckets) {
    const entries: Record<string, Dependency> | undefined = manifest[bucket];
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
  invocation?: readonly string[],
): string {
  const original = invocation ?? [
    command,
    ...args,
    ...(patches.allowUnusedPatches ? ['--allow-unused-patches'] : []),
    ...(patches.ignorePatchFailures ? ['--ignore-patch-failures'] : []),
  ];
  const end = original.indexOf('--');
  const options = end < 0 ? original : original.slice(0, end);
  const retry: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i]!;
    const equals = arg.indexOf('=');
    const option = (equals < 0 ? arg : arg.slice(0, equals)).replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
    if (option === '--min-release-age') {
      if (equals < 0) i++;
    } else if (option === '--ignore-release-age') {
      if (equals < 0 && (options[i + 1] === 'true' || options[i + 1] === 'false')) i++;
    } else if (option !== '--no-ignore-release-age') {
      retry.push(arg);
      if (equals < 0 && policy.valueOptions.includes(option) && i + 1 < options.length) retry.push(options[++i]!);
    }
  }
  retry.push('--min-release-age=0');
  if (end >= 0) retry.push(...original.slice(end));
  return formatRetryCommand(retry);
}

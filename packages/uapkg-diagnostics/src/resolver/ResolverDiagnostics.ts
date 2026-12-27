import type { DiagnosticBase } from '#diagnostics/base/Diagnostic.ts';
import type { LockfileSource } from '#diagnostics/manifest/ManifestDiagnostics.ts';

// ---------------------------------------------------------------------------
// Resolver diagnostic codes
// ---------------------------------------------------------------------------

interface ConflictRequirement {
  readonly consumer: string;
  readonly range: string;
  readonly peer?: boolean;
  readonly override?: string;
}

/** A single plugin version must satisfy all of its consumers. */
export type VersionConflictDiagnostic = DiagnosticBase<
  'VERSION_CONFLICT',
  {
    readonly packageName: string;
    readonly versions: readonly string[];
    readonly registry: string;
    readonly requirements?: readonly ConflictRequirement[];
    readonly rejectedVersion?: string;
  }
>;

/** A dependency cycle was detected. */
export type CircularDepDiagnostic = DiagnosticBase<
  'CIRCULAR_DEP',
  {
    readonly path: readonly string[];
  }
>;

/** The registry being searched has no entry for the requested package. */
export type PackageNotFoundDiagnostic = DiagnosticBase<
  'PACKAGE_NOT_FOUND',
  {
    readonly packageName: string;
    readonly registry?: string;
  }
>;

/** The resolved package kind conflicts with its consumer or source. */
export type PackageKindMismatchDiagnostic = DiagnosticBase<
  'PACKAGE_KIND_MISMATCH',
  {
    readonly packageName: string;
    readonly actualKind: 'plugin' | 'shard';
    readonly chain?: readonly string[];
  }
>;

/** No published version satisfies the requested range. */
export type VersionNotFoundDiagnostic = DiagnosticBase<
  'VERSION_NOT_FOUND',
  {
    readonly packageName: string;
    readonly versionRange: string;
    readonly registry: string;
    readonly availableVersions: readonly string[];
  }
>;

/** Matching published versions excluded by the project's release-age policy. */
export interface ReleaseAgeBlockedData {
  readonly packageName: string;
  readonly registry: string;
  readonly ranges: readonly string[];
  readonly minimumReleaseAge: string;
  readonly candidates: readonly { version: string; publishedAt: number }[];
  readonly overrideCommand: string;
}

export type ReleaseAgeBlockedDiagnostic = DiagnosticBase<'RELEASE_AGE_BLOCKED', ReleaseAgeBlockedData>;

function formatUnixTime(seconds: number | bigint): string {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? `Unix timestamp ${seconds}` : date.toISOString();
}

export function createReleaseAgeBlockedDiagnostic(
  data: ReleaseAgeBlockedData,
  minimumAgeSeconds?: number,
): ReleaseAgeBlockedDiagnostic {
  const message = [
    `Cannot resolve package "${data.packageName}" from registry "${data.registry}".`,
    `These versions match ${data.ranges.join(' and ')} and are still within the ${data.minimumReleaseAge} cooldown.`,
  ];
  let first = data.candidates[0];
  for (const candidate of data.candidates) {
    message.push(`  ${candidate.version}  published ${formatUnixTime(candidate.publishedAt)}`);
    if (candidate.publishedAt < first.publishedAt) first = candidate;
  }
  if (first && minimumAgeSeconds !== undefined) {
    const eligibleAt = BigInt(first.publishedAt) + BigInt(minimumAgeSeconds);
    message.push(`Version ${first.version} reaches the minimum release age first, at ${formatUnixTime(eligibleAt)}.`);
  }
  return {
    level: 'error',
    code: 'RELEASE_AGE_BLOCKED',
    message: message.join('\n'),
    hint: `To allow newer releases for this command, run ${data.overrideCommand}`,
    data,
  };
}

/** Same package name required from two different registries. */
export type RegistryNameCollisionDiagnostic = DiagnosticBase<
  'REGISTRY_NAME_COLLISION',
  {
    readonly packageName: string;
    readonly registries: readonly string[];
  }
>;

/** A project override was selected outside an incoming version range. */
export type OverrideRangeMismatchDiagnostic = DiagnosticBase<
  'OVERRIDE_RANGE_MISMATCH',
  { packageName: string; version: string; selector: string; consumer: string; range: string }
>;

interface FrozenDependency {
  readonly packageName: string;
  readonly locked: LockfileSource;
  readonly requested: LockfileSource;
}

export type ResolverDiagnostic =
  | DiagnosticBase<'LOCKFILE_PACKAGE_MISSING', Omit<FrozenDependency, 'locked'>>
  | DiagnosticBase<'LOCKFILE_SOURCE_MISMATCH', FrozenDependency>
  | DiagnosticBase<'LOCKFILE_VERSION_MISMATCH', FrozenDependency>
  | DiagnosticBase<
      'GIT_VERSION_CONFLICT',
      {
        packageName: string;
        url: string;
        subdirectory?: string;
        branch?: string;
        commit: string;
        version?: string;
        ranges: string[];
        peers?: { consumer: string; range: string }[];
      }
    >
  | DiagnosticBase<'LOCAL_VERSION_CONFLICT', { packageName: string; path: string; version: string; ranges: string[] }>
  | OverrideRangeMismatchDiagnostic
  | DiagnosticBase<'GIT_PACKAGE_NAME_MISMATCH', { packageName: string }>
  | DiagnosticBase<'GIT_SOURCE_FAILED', { packageName: string }>
  | DiagnosticBase<
      'EXPERIMENTAL_FEATURE_REQUIRED',
      { feature: string; parent: string; dependency: string; path: string[] }
    >
  | DiagnosticBase<'EXPERIMENTAL_FEATURE_ENABLED', { feature: string; packages: string[] }>
  | DiagnosticBase<'EXPERIMENTAL_SETTING_IGNORED', { feature: string; packageName: string; path: string }>
  | DiagnosticBase<'SOURCE_RESOLUTION_FAILED', { reason: string }>
  | PackageKindMismatchDiagnostic
  | DiagnosticBase<'SOURCE_COLLISION', { packageName: string; sources: string[] }>
  | VersionConflictDiagnostic
  | CircularDepDiagnostic
  | PackageNotFoundDiagnostic
  | VersionNotFoundDiagnostic
  | ReleaseAgeBlockedDiagnostic
  | RegistryNameCollisionDiagnostic;

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

export function createVersionConflictDiagnostic(
  packageName: string,
  versions: readonly string[],
  registry: string,
  requirements?: readonly ConflictRequirement[],
  rejectedVersion?: string,
): VersionConflictDiagnostic {
  const message = [
    rejectedVersion
      ? `Cannot use ${packageName} ${rejectedVersion} from registry "${registry}" with these requirements.`
      : `Version conflict for "${packageName}" in registry "${registry}".`,
  ];
  for (const { consumer, range, peer, override } of requirements ?? []) {
    const source = override ? ` (override "${override}")` : '';
    message.push(`  ${consumer} requires ${packageName} ${range}${peer ? ' as a peer dependency' : ''}${source}.`);
  }
  if (!requirements) message.push(`  Conflicting versions are ${versions.join(' and ')}.`);
  return {
    level: 'error',
    code: 'VERSION_CONFLICT',
    message: message.join('\n'),
    hint: 'Choose compatible dependency requirements or use a project override.',
    data: {
      packageName,
      versions,
      registry,
      ...(requirements && { requirements }),
      ...(rejectedVersion && { rejectedVersion }),
    },
  };
}

export function createCircularDepDiagnostic(path: readonly string[]): CircularDepDiagnostic {
  return {
    level: 'error',
    code: 'CIRCULAR_DEP',
    message: `Circular dependency detected: ${path.join(' → ')}.`,
    hint: 'Break the cycle by removing or restructuring the dependency.',
    data: { path },
  };
}

export function createPackageNotFoundDiagnostic(packageName: string, registry?: string): PackageNotFoundDiagnostic {
  return {
    level: 'error',
    code: 'PACKAGE_NOT_FOUND',
    message: registry
      ? `Package "${packageName}" not found in registry "${registry}".`
      : `Package "${packageName}" not found in the registry.`,
    hint: 'Verify the package name and ensure the registry is up-to-date.',
    data: { packageName, registry },
  };
}

export function createPackageKindMismatchDiagnostic(
  packageName: string,
  actualKind: 'plugin' | 'shard',
  chain?: readonly string[],
): PackageKindMismatchDiagnostic {
  const context = chain && chain.length > 1 ? ` (required by ${chain.slice(0, -1).join(' → ')})` : '';
  return {
    level: 'error',
    code: 'PACKAGE_KIND_MISMATCH',
    message: `The package source identifies "${packageName}" as a ${actualKind}${context}.`,
    hint:
      actualKind === 'shard'
        ? 'Declare shards in "dependencies". Check peer dependencies and overrides.'
        : 'A shard can depend only on other shards. Check the source, alias and any overrides.',
    data: { packageName, actualKind, ...(chain ? { chain } : {}) },
  };
}

export function createVersionNotFoundDiagnostic(
  packageName: string,
  versionRange: string,
  registry: string,
  availableVersions: readonly string[],
): VersionNotFoundDiagnostic {
  return {
    level: 'error',
    code: 'VERSION_NOT_FOUND',
    message: `No version of "${packageName}" in registry "${registry}" satisfies "${versionRange}".`,
    hint: `Available versions: ${availableVersions.length > 0 ? availableVersions.join(', ') : '(none)'}.`,
    data: { packageName, versionRange, registry, availableVersions },
  };
}

export function createRegistryNameCollisionDiagnostic(
  packageName: string,
  registries: readonly string[],
): RegistryNameCollisionDiagnostic {
  return {
    level: 'error',
    code: 'REGISTRY_NAME_COLLISION',
    message: `Package "${packageName}" is required from multiple registries: [${registries.join(', ')}].`,
    hint: 'A package name must resolve from a single registry.',
    data: { packageName, registries },
  };
}

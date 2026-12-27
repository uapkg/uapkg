import type { AssetHash, InstallPath, PackageName, PackageVersion, RegistryName } from '@uapkg/common-schema';
import type { LockDependency, Manifest } from '@uapkg/package-manifest-schema';
import type { RegistryPackageKind, RegistryVersion } from '@uapkg/registry-schema';

/**
 * The kind of change the installer will perform for a single package.
 */
export type InstallActionType = 'add' | 'update' | 'remove' | 'unchanged';

interface ObservedPackage {
  readonly registryId: string;
  readonly package: string;
  readonly version: string;
}

export type InstallPackageObservation = ObservedPackage &
  (
    | { readonly type: 'package.download' }
    | {
        readonly type: 'package.install';
        readonly dependencyType: 'direct' | 'transitive';
        readonly cacheHit: boolean;
      }
  );

/**
 * A single planned action — fully self-describing so the executor does not
 * need to re-query the lockfile or registry at execution time.
 */
export interface InstallAction {
  readonly type: InstallActionType;
  readonly git?: LockDependency['git'];
  /** Source only. Neither this path nor a mount's target belongs to the installer. */
  readonly local?: string;
  readonly packageName: PackageName;
  readonly path: InstallPath;
  /** Target version (for add / update / unchanged). */
  readonly targetVersion?: PackageVersion;
  /** Previously installed version (for update / remove). */
  readonly currentVersion?: PackageVersion;
  readonly registry?: RegistryName;
  readonly integrity?: AssetHash;
  /** Byte size of the .tgz asset, if known from the registry manifest. */
  readonly sizeBytes?: number;
  /** Asset download URL for add / update. */
  readonly downloadUrl?: string;
  /** Registry version record used for claims verification (add / update). */
  readonly registryEntry?: RegistryVersion;
  /** The registry package's kind applies to every version. */
  readonly packageKind?: RegistryPackageKind;
  /** Immutable registry type from the projected registry metadata, when known. */
  readonly registryType?: 'public' | 'private';
}

/**
 * Summary counts for the whole plan.
 */
export interface InstallSummary {
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly totalBytes: number;
}

/**
 * The full plan returned by `InstallPlanner.plan()`. Safe to serialize
 * (e.g. for `--dry-run --json`).
 */
export interface InstallPlan {
  readonly actions: readonly InstallAction[];
  readonly summary: InstallSummary;
}

/** Terminal status of one package after a verification-gated install. */
export type PackageInstallStatus =
  | 'prepared'
  | 'installed'
  | 'failed'
  | 'skipped_no_verified_parent'
  | 'removed'
  | 'removal_deferred'
  | 'unchanged';

export interface PackageInstallOutcome {
  readonly packageName: PackageName;
  readonly status: PackageInstallStatus;
}

/** A reachable release activated by this installer, bound to the configured registry source and archive. */
export interface VerifiedRelease {
  /** Unique to this physical activation; grants remain bound to registry and release identity. */
  readonly activationId: string;
  readonly git?: LockDependency['git'];
  readonly patch?: LockDependency['patch'];
  readonly packageName: string;
  readonly registry: string;
  readonly registryId: string;
  readonly version: string;
  readonly integrity: AssetHash;
  readonly installedPath: string;
  readonly archivePath: string;
  readonly dependencies: readonly string[];
}

/**
 * Verification can continue across independent branches. Project changes commit as a group.
 */
export interface InstallReport {
  readonly transaction?: 'unchanged' | 'rolled_back' | 'committed';
  /** Verified additions/updates withheld because a required operation failed. */
  readonly prepared?: readonly PackageName[];
  /** Packages reachable through actual project edges. Member-only installs cannot run host integrations. */
  readonly hostDependencies?: readonly string[];
  /** Physical developer-owned plugin, link and shard source directories protected from workspace edits. */
  readonly localSources?: readonly string[];
  /** Packages activated from pristine upstream after a patch conflict. */
  readonly ignoredPatchFailures?: readonly string[];
  /** Project-relative paths of entries preserved when activating local links. */
  readonly preservedPaths?: readonly string[];
  readonly linkedPlugins?: readonly {
    packageName: PackageName;
    descriptor: string;
    installedPath: string;
    registryId: string;
  }[];
  readonly verifiedReleases: readonly VerifiedRelease[];
  readonly plan: InstallPlan;
  readonly outcomes: readonly PackageInstallOutcome[];
  /** Packages newly installed (verified add/update actions). */
  readonly installed: readonly PackageName[];
  /** Packages whose download/verification/extraction failed. */
  readonly failed: readonly PackageName[];
  /** Packages left uninstalled because no verified parent required them. */
  readonly skipped: readonly PackageName[];
  /** Verified or retained packages whose dependency closure is incomplete. */
  readonly incompleteClosure: readonly PackageName[];
  /** Owned package directories retained until the complete dependency graph is available. */
  readonly deferredRemovals: readonly PackageName[];
}

/**
 * Options accepted by {@link Installer}. Concurrency is NOT accepted here —
 * the installer reads `network.maxConcurrentDownloads` from config.
 */
export interface InstallerOptions {
  /** Publish deferred project files only once all required outputs are ready. */
  readonly commitFiles?: import('@uapkg/package-manifest').ManifestInstallReport['commitFiles'];
  readonly workspaces?: import('@uapkg/package-manifest').WorkspaceContext;
  readonly manifest?: Manifest;
  readonly frozen?: boolean;
  readonly ignorePatchFailures?: boolean;
  /** Offer a one-run bypass when the invoking command supports it. */
  readonly suggestIgnorePatchFailures?: boolean;
  /** Absolute path to the directory containing `uapkg.json`. */
  readonly manifestRoot: string;
  /** If true, safety policies emit `SAFETY_OVERRIDDEN_BY_FORCE` instead of failing. */
  readonly force?: boolean;
  /** If true, the plan is produced but no IO is performed. */
  readonly dryRun?: boolean;
  /**
   * Direct dependency names declared by the trusted root manifest. These seed
   * the verification-gated traversal: a package is eligible only when a root
   * or an already verified parent requires it. When omitted, every lockfile
   * entry is treated as a trusted root request.
   */
  readonly rootDependencies?: readonly string[];
}

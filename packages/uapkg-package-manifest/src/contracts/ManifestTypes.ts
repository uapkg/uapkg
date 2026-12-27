import type { PackageName } from '@uapkg/common-schema';
import type { Dependency, LockDependency, Lockfile, Manifest, ProjectOverride } from '@uapkg/package-manifest-schema';
import type { Result } from '@uapkg/diagnostics';
import type { PackageRegistryManifest } from '@uapkg/registry-core';
import type { DependencyBucket } from '#package-manifest/core/DependencyMutator.ts';

/** Options shared by manifest operations. */
export interface ManifestOperationOptions {
  /** Root directory containing `uapkg.json`. */
  readonly manifestRoot: string;
}

/** Result from adding or removing a dependency. */
export interface DependencyChangeResult {
  readonly manifest: Manifest;
  readonly lockfile: Lockfile;
}

/** A resolved node in the dependency graph. */
export interface PackageNode {
  readonly experimental?: Manifest['experimental'];
  readonly name: string;
  readonly version: string;
  readonly registry: string;
  readonly integrity: string;
  readonly gitTree?: string;
  readonly local?: string;
  readonly override?: string;
  readonly overrideInputs?: Record<string, string>;
  readonly shards?: Record<string, Dependency>;
  readonly git?: LockDependency['git'];
  readonly gitSelectors?: LockDependency['gitSelectors'];
  readonly dependencies: ReadonlyMap<string, PackageNode>;
}

/** Options for the Resolver. */
export interface ResolverOptions {
  readonly workspaces?: import('#package-manifest/workspaces/Workspace.ts').WorkspaceContext;
  readonly member?: string;
  readonly allMembers?: boolean;
  readonly workspace?: string;
  /** Verified registry record already read to determine the dependency kind for an add. */
  readonly prefetchedPackage?: {
    readonly registry: string;
    readonly name: string;
    readonly manifest: PackageRegistryManifest;
  };
  /** Registry context for Git dependencies declared at the project root. */
  readonly gitDefaultRegistry?: string;
  /** Overrides to apply before resolution (from project manifest). */
  readonly overrides?: Record<string, ProjectOverride>;
  /** If true, use lockfile and skip fresh resolution. */
  readonly frozen?: boolean;
  readonly previousLockfile?: Lockfile | null;
  /** Omit to reuse compatible locked versions. Pass an empty list to update all packages, or name the packages to update. */
  readonly updateTargets?: readonly string[];
  readonly recursive?: boolean;
  /** Packages the user explicitly added that appear in neither the original manifest nor the previous lockfile. */
  readonly newRoots?: readonly string[];
  /** Exact versions requested on the command line. */
  readonly requiredVersions?: Readonly<Record<string, string>>;
  readonly ignoreReleaseAge?: boolean;
  readonly minimumReleaseAge?: string;
  /** Defaults to true. Set to false to exempt packages introduced exclusively by a new add. */
  readonly applyReleaseAgeToNewPackages?: boolean;
  readonly nowMs?: number;
  readonly overrideCommand?: string;
}

export interface HeldBackRelease {
  readonly name: string;
  readonly registry: string;
  readonly selectedVersion: string;
  readonly blockedVersion: string;
  /** The dependency release that must reach the minimum age before this package can update, if any. */
  readonly blockedDependency?: { readonly name: string; readonly version: string };
  /** Publication time of the release causing the hold, in Unix seconds. */
  readonly publishedAt: number;
  readonly eligibleInSeconds: number;
}

export interface ManifestInstallReport {
  readonly workspaces?: import('#package-manifest/workspaces/Workspace.ts').WorkspaceContext;
  readonly manifest: Manifest;
  readonly previousLockfile: Lockfile | null;
  readonly lockfile: Lockfile;
  readonly heldBack: readonly HeldBackRelease[];
  readonly minimumReleaseAge: string;
  /** Save the final lock, omitting patch pins for packages installed after an ignored patch failure. */
  readonly commitFiles?: (
    ignoredPatchFailures?: readonly string[],
    shardTransaction?: string,
    vendor?: (lock: Lockfile) => import('#package-manifest/io/ManifestInstallWriter.ts').VendorJournalEdit,
  ) => Promise<Result<void>>;
}

export interface ManifestInstallOptions extends ResolverOptions {
  /** Plan in memory without recovering interrupted writes or committing project files. */
  readonly preview?: boolean;
  readonly deferGitWrites?: boolean;
  /** The project has a previous vendor inventory to retire on successful installation. */
  readonly deferVendorWrites?: boolean;
  /** Keep even registry-only edits private until the installer publishes the full graph. */
  readonly deferProjectWrites?: boolean;
  /** Warn for a valid patch whose exact target is absent from the resolved graph. */
  readonly allowUnusedPatches?: boolean;
  /** Defer patch metadata until the installer reports any failures it ignored. */
  readonly ignorePatchFailures?: boolean;
  /** The manifest as it was before `add`, `update`, or `remove` changed its dependencies. */
  readonly originalManifest?: Manifest;
  readonly stagedManifest?: Manifest;
  /** Replace the temporary wildcard for a new bare add with a caret range based on the resolved version. */
  readonly bareAdd?: { readonly name: PackageName; readonly bucket: DependencyBucket; readonly pin: boolean };
}

/** The result of dependency resolution. */
export interface ResolvedGraph {
  readonly rootShardDependencies?: Record<string, Dependency>;
  readonly experimental?: Manifest['experimental'];
  /** Project-owned member roots and catalog pins, distinct from enabling a plugin. */
  readonly workspaces?: Lockfile['workspaces'];
  readonly shardGraph?: Pick<Lockfile, 'shards' | 'rootShards'> & {
    owners: Record<string, Record<string, string>>;
    memberIds?: Record<string, string>;
  };
  readonly heldBack: readonly HeldBackRelease[];
  /** One node per unique (registry + name + version). */
  readonly nodes: ReadonlyMap<string, PackageNode>;
  /** Direct dependencies of the root manifest. */
  readonly roots: readonly PackageNode[];
}

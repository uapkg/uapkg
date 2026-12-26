// ---------------------------------------------------------------------------
// @uapkg/package-manifest-schema â€” public API
// ---------------------------------------------------------------------------

// Lockfile schemas
export {
  type LockShard,
  LockShardSchema,
  type LockDependency,
  LockDependencySchema,
} from '#package-manifest-schema/lockfile/LockDependencySchema.ts';
export {
  type Lockfile,
  LockfileSchema,
  PATCHED_LOCKFILE_VERSION,
  SOURCE_LOCKFILE_VERSION,
  WORKSPACE_LOCKFILE_VERSION,
  type LockedWorkspaces,
  LockedWorkspacesSchema,
} from '#package-manifest-schema/lockfile/LockfileSchema.ts';
export { type BaseManifest, BaseManifestSchema } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
export {
  PLUGIN_MOUNT_MARKER,
  pluginMountName,
  unrealBuildArtifact,
} from '#package-manifest-schema/manifest/PluginMount.ts';
export {
  LifecycleSchema,
  IntegrationEntrySchema,
  CapabilitySchema,
  type Capability,
  type ReleasePermission,
  ReleasePermissionSchema,
} from '#package-manifest-schema/manifest/Lifecycle.ts';
// Manifest schemas
export {
  type Dependency,
  type DependencyDeclaration,
  defaultPluginInstallPath,
  SHARD_INDEX_PATH,
  SHARD_RUNTIME_PATH,
  SHARD_MANAGED_PATHS,
  DependencyDeclarationSchema,
  DependencyLongSchema,
  DependencySchema,
  ShardDependencySchema,
  PublishedShardDependencySchema,
  DependencyShortSchema,
  GitDependencySchema,
  LocalDependencySchema,
  CatalogDependencySchema,
  CatalogEntrySchema,
  WorkspaceDependencySchema,
  CheckoutPathSchema,
  PublishedDependencyDeclarationSchema,
  LOCAL_CHECKOUT_SCOPE_ERROR,
  normalizeDependencyDeclaration,
  normalizeDependencyRecord,
  toDependencyDeclaration,
  toDependencyRecordDeclaration,
} from '#package-manifest-schema/manifest/DependencySchema.ts';
export {
  expandWorkspaceManifest,
  resolveCatalogDependency,
} from '#package-manifest-schema/manifest/WorkspaceManifest.ts';
export { type ManifestKind, ManifestKindSchema } from '#package-manifest-schema/manifest/ManifestKind.ts';
export {
  type Manifest,
  ManifestSchema,
  PublishedManifestSchema,
  PublishedPluginManifestSchema,
  PublishedShardManifestSchema,
} from '#package-manifest-schema/manifest/ManifestSchema.ts';
export {
  type ShardManifest,
  ShardManifestSchema,
  validateShardFiles,
  isShardSourceFile,
} from '#package-manifest-schema/manifest/ShardManifestSchema.ts';
export { validateShardCpp, scanShardCpp, type ShardToken } from '#package-manifest-schema/manifest/ShardCpp.ts';
export {
  isReflectionHeader,
  validateReflectionHeaders,
  reflectionInclude,
  reflectionPath,
  type ShardReflection,
} from '#package-manifest-schema/experimental/runtime-reflection/Parser.ts';
export {
  type PluginManifest,
  PluginManifestSchema,
  PluginOverridesSchema,
} from '#package-manifest-schema/manifest/PluginManifestSchema.ts';
export {
  type ProjectManifest,
  ProjectManifestSchema,
} from '#package-manifest-schema/manifest/ProjectManifestSchema.ts';
export { type Publish, PublishSchema } from '#package-manifest-schema/manifest/PublishSchema.ts';
export {
  splitOverrideSelector,
  OverrideSelectorSchema,
  type ProjectOverride,
  ProjectOverrideSchema,
  resolverOverrides,
  serializeProjectOverride,
} from '#package-manifest-schema/manifest/ProjectOverride.ts';
export {
  type LockedPatch,
  LockedPatchSchema,
  patchSelector,
  splitPatchSelector,
} from '#package-manifest-schema/manifest/ProjectPatch.ts';

export { effectiveShardBuild, ignoredExperimentSettings } from '#package-manifest-schema/manifest/ShardBuildSchema.ts';
export * from '#package-manifest-schema/experimental/Authorization.ts';

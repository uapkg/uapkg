// ---------------------------------------------------------------------------
// @uapkg/package-manifest-schema — public API
// ---------------------------------------------------------------------------

// Lockfile schemas
export { type LockDependency, LockDependencySchema } from '#package-manifest-schema/lockfile/LockDependencySchema.ts';
export {
  type Lockfile,
  LockfileSchema,
  PATCHED_LOCKFILE_VERSION,
} from '#package-manifest-schema/lockfile/LockfileSchema.ts';
export { type BaseManifest, BaseManifestSchema } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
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
  DependencyDeclarationSchema,
  DependencyLongSchema,
  DependencySchema,
  DependencyShortSchema,
  GitDependencySchema,
  LOCAL_CHECKOUT_SCOPE_ERROR,
  normalizeDependencyDeclaration,
  normalizeDependencyRecord,
  toDependencyDeclaration,
  toDependencyRecordDeclaration,
} from '#package-manifest-schema/manifest/DependencySchema.ts';
export { type ManifestKind, ManifestKindSchema } from '#package-manifest-schema/manifest/ManifestKind.ts';
export { type Manifest, ManifestSchema } from '#package-manifest-schema/manifest/ManifestSchema.ts';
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

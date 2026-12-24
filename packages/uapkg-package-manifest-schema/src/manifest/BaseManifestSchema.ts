import { ExperimentalSchema, PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { DependencySchema, PeerDependencySchema } from '#package-manifest-schema/manifest/DependencySchema.ts';
import {
  IntegrationEntrySchema,
  LifecycleSchema,
  PermissionsSchema,
} from '#package-manifest-schema/manifest/Lifecycle.ts';
import { ManifestKindSchema } from '#package-manifest-schema/manifest/ManifestKind.ts';
import { PublishSchema } from '#package-manifest-schema/manifest/PublishSchema.ts';

export const dependencyName = PackageNameSchema.transform((name): string => name);
const dependencies = z.record(dependencyName, DependencySchema).optional();

/**
 * Fields shared by all manifest kinds.
 *
 * Loose: unknown top-level members are preserved so read-modify-write
 * commands do not strip fields this build does not understand, and newer
 * optional manifest fields never fail an older client.
 */
export const BaseManifestSchema = z.looseObject({
  name: PackageNameSchema,
  experimental: ExperimentalSchema.optional(),
  version: PackageVersionSchema,
  kind: ManifestKindSchema,
  permissions: PermissionsSchema.optional(),
  integration: IntegrationEntrySchema.optional(),
  lifecycle: LifecycleSchema.optional(),
  scripts: z
    .record(
      z.string().regex(/\S/, 'Expected a nonempty script name'),
      z.string().regex(/\S/, 'Expected a nonempty script command'),
    )
    .optional(),
  private: z.boolean().optional(),
  publish: PublishSchema.optional(),
  dependencies,
  // The manifest otherwise preserves unknown fields. Never silently skip package requirements.
  shards: z.never().optional(),
  devDependencies: z.never({ error: 'Declare packages in "dependencies".' }).optional(),
  devModules: z.never({ error: 'Declare module requirements in Unreal build rules.' }).optional(),
  peerDependencies: z.record(dependencyName, PeerDependencySchema).optional(),
});

export type BaseManifest = z.infer<typeof BaseManifestSchema>;

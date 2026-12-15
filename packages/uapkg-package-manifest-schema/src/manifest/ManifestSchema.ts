import { PackageNameSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import {
  normalizeDependencyDeclaration,
  PublishedDependencyDeclarationSchema,
} from '#package-manifest-schema/manifest/DependencySchema.ts';
import { PluginManifestSchema } from '#package-manifest-schema/manifest/PluginManifestSchema.ts';
import { ProjectManifestSchema } from '#package-manifest-schema/manifest/ProjectManifestSchema.ts';
import { ShardManifestSchema } from '#package-manifest-schema/manifest/ShardManifestSchema.ts';

export const ManifestSchema = z.discriminatedUnion('kind', [
  ProjectManifestSchema,
  PluginManifestSchema,
  ShardManifestSchema,
]);

export type Manifest = z.infer<typeof ManifestSchema>;

const publishedSource = PublishedDependencyDeclarationSchema.transform(normalizeDependencyDeclaration);
const publishedDependencies = z.record(PackageNameSchema, publishedSource).optional();
const publishedShards = z
  .record(
    PackageNameSchema,
    publishedSource.refine((source) => !source.path, 'Shards have no install path override.'),
  )
  .optional();

/** A remote plugin cannot enlist a checkout on the consumer's machine. */
export const PublishedPluginManifestSchema = PluginManifestSchema.extend({
  dependencies: publishedDependencies,
  devDependencies: publishedDependencies,
  peerDependencies: publishedDependencies,
  shards: publishedShards,
});
export const PublishedShardManifestSchema = ShardManifestSchema.extend({ shards: publishedShards });

/** Before package kinds were introduced, all archives were plugins. */
export const PublishedManifestSchema = z.preprocess(
  (input) =>
    input && typeof input === 'object' && !Array.isArray(input) && !Object.hasOwn(input, 'kind')
      ? { ...input, kind: 'plugin' }
      : input,
  z.discriminatedUnion('kind', [PublishedPluginManifestSchema, PublishedShardManifestSchema]),
);

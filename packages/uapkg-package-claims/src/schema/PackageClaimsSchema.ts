import {
  ExperimentalSchema,
  GitBranchSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  GitUrlSchema,
  PackageNameSchema,
  PackageVersionSchema,
  RegistryNameSchema,
  ShardAliasSchema,
  VersionRangeSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';

/** A dependency claim in the canonical published-claims representation. */
export const ClaimedDependencySchema = z
  .object({
    version: VersionRangeSchema,
    alias: ShardAliasSchema.optional(),
    registry: RegistryNameSchema.optional(),
    git: GitUrlSchema.optional(),
    branch: GitBranchSchema.optional(),
    commit: GitCommitSchema.optional(),
    subdirectory: GitSubdirectorySchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.git
        ? value.version === '*' && !value.registry && !(value.branch && value.commit)
        : !value.branch && !value.commit && !value.subdirectory,
    'Git source fields require a Git URL, no registry, version "*", and at most one of branch or commit.',
  );

type ClaimedDependencyRecord = Record<string, z.output<typeof ClaimedDependencySchema>>;
type ClaimedDependencyRecordInput = Record<string, z.input<typeof ClaimedDependencySchema>>;

// Retain ergonomic string-keyed TypeScript records while keeping the shared
// PackageNameSchema as the executable key schema for OpenAPI/JSON Schema.
const ClaimedDependencyRecordSchema = z.record(PackageNameSchema, ClaimedDependencySchema) as unknown as z.ZodType<
  ClaimedDependencyRecord,
  ClaimedDependencyRecordInput
>;

/**
 * The normalized mandatory publication-claims core.
 *
 * The request-facing claims contract is strict: only explicitly versioned
 * claim members can cross the admission boundary.
 */
export const PackageClaimsSchema = z
  .object({
    name: PackageNameSchema,
    version: PackageVersionSchema,
    kind: z.enum(['plugin', 'shard']).optional(),
    experimental: ExperimentalSchema.optional(),
    private: z.boolean(),
    dependencies: ClaimedDependencyRecordSchema,
    peerDependencies: ClaimedDependencyRecordSchema.refine(
      (peers) => Object.values(peers).every((dep) => !dep.alias),
      'A plugin peer cannot declare a shard alias.',
    ),
  })
  .strict()
  .refine(
    (claims) => claims.kind !== 'shard' || !Object.keys(claims.peerDependencies).length,
    'A shard can depend only on other shards.',
  );

export type ClaimedDependency = z.infer<typeof ClaimedDependencySchema>;
export type PackageClaims = z.infer<typeof PackageClaimsSchema>;

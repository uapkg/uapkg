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

const claimedShard = ClaimedDependencySchema.safeExtend({ alias: ShardAliasSchema.optional() });
const claimedShards = z.record(PackageNameSchema, claimedShard) as unknown as z.ZodType<
  Record<string, z.output<typeof claimedShard>>,
  Record<string, z.input<typeof claimedShard>>
>;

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
    shards: claimedShards.optional(),
    private: z.boolean(),
    dependencies: ClaimedDependencyRecordSchema,
    devDependencies: ClaimedDependencyRecordSchema,
    peerDependencies: ClaimedDependencyRecordSchema,
  })
  .strict()
  .refine(
    (claims) =>
      claims.kind !== 'shard' ||
      [claims.dependencies, claims.devDependencies, claims.peerDependencies].every(
        (bucket) => !Object.keys(bucket).length,
      ),
    'A shard can depend only on other shards.',
  );

export type ClaimedDependency = z.infer<typeof ClaimedDependencySchema>;
export type PackageClaims = z.infer<typeof PackageClaimsSchema>;

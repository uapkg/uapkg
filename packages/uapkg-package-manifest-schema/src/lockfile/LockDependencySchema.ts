import {
  ExperimentalSchema,
  AssetHashSchema,
  GitBranchSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  GitTreeSchema,
  GitUrlSchema,
  InstallPathSchema,
  PackageNameSchema,
  PackageVersionSchema,
  RegistryNameSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';
import { OverrideSelectorSchema } from '#package-manifest-schema/manifest/ProjectOverride.ts';
import { LockedPatchSchema } from '#package-manifest-schema/manifest/ProjectPatch.ts';

export const ShardIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * A locked (resolved) dependency entry in `uapkg.lock`.
 */
export const LockDependencySchema = z.object({
  version: PackageVersionSchema,
  experimental: ExperimentalSchema.optional(),
  registry: RegistryNameSchema,
  integrity: AssetHashSchema,
  // Relative to the workspace. For these entries integrity covers resolution metadata only.
  local: z
    .string()
    .min(1)
    .regex(/^(?!\/)[^\\:\p{Cc}]+$/u)
    .optional(),
  shards: z.record(PackageNameSchema, ShardIdSchema).optional(),
  gitTree: GitTreeSchema.optional(),
  patch: LockedPatchSchema.optional(),
  override: OverrideSelectorSchema.optional(),
  // Pin the original version used to match each incoming requirement, even after replacement.
  overrideInputs: z.record(z.string(), PackageVersionSchema).optional(),
  git: z
    .object({
      url: GitUrlSchema,
      branch: GitBranchSchema.optional(),
      subdirectory: GitSubdirectorySchema.optional(),
      commit: GitCommitSchema,
      requestedCommit: GitCommitSchema.optional(),
      plain: z.boolean().optional(),
      descriptor: z.string().min(1).optional(),
      path: InstallPathSchema.optional(),
    })
    .strict()
    .refine((value) => !(value.branch && value.requestedCommit), 'Specify a branch or requested commit, not both.')
    .refine(
      (value) => !value.requestedCommit || value.requestedCommit.toLowerCase() === value.commit.toLowerCase(),
      'The Git commit must match the explicitly requested revision.',
    )
    .optional(),
  dependencies: z
    .record(
      PackageNameSchema.transform((name): string => name),
      z.string(),
    )
    .optional(),
});

export const LockShardSchema = LockDependencySchema.omit({ dependencies: true })
  .extend({
    name: PackageNameSchema,
    path: InstallPathSchema.optional(),
    gitSelectors: z.array(z.string().min(1)).nonempty().optional(),
  })
  .strict();
export type LockShard = z.infer<typeof LockShardSchema>;

export type LockDependency = z.infer<typeof LockDependencySchema>;

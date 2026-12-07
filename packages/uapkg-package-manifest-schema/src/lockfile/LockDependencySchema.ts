import {
  AssetHashSchema,
  GitBranchSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  GitTreeSchema,
  GitUrlSchema,
  InstallPathSchema,
  PackageVersionSchema,
  RegistryNameSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';
import { LockedPatchSchema } from '#package-manifest-schema/manifest/ProjectPatch.ts';

/**
 * A locked (resolved) dependency entry in `uapkg.lock`.
 */
export const LockDependencySchema = z.object({
  version: PackageVersionSchema,
  registry: RegistryNameSchema,
  integrity: AssetHashSchema,
  gitTree: GitTreeSchema.optional(),
  patch: LockedPatchSchema.optional(),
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
    .optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
});

export type LockDependency = z.infer<typeof LockDependencySchema>;

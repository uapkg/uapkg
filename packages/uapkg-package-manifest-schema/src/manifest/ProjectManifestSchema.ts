import { CliVersionSelectorSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { BaseManifestSchema } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
import { ProjectOverrideSchema } from '#package-manifest-schema/manifest/ProjectOverride.ts';
import { ProjectPatchesSchema } from '#package-manifest-schema/manifest/ProjectPatch.ts';

/**
 * Project manifest — the root `uapkg.json` for a project.
 *
 * Projects MAY specify `overrides` to pin transitive dependency versions.
 */
export const ProjectManifestSchema = BaseManifestSchema.extend({
  kind: z.literal('project'),
  /** CLI version or tracked alias selected by the native launcher for this project. */
  uapkgVersion: CliVersionSelectorSchema.optional(),
  overrides: z.record(z.string(), ProjectOverrideSchema).optional(),
  patchedDependencies: ProjectPatchesSchema.optional(),
  dev: z
    .object({
      harness: z.unknown().optional(),
    })
    .optional(),
});

export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

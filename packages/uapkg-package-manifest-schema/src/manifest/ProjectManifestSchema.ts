import { CliVersionSelectorSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { BaseManifestSchema, dependencyName } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
import { CatalogEntrySchema, CatalogNameSchema } from '#package-manifest-schema/manifest/DependencySchema.ts';
import { OverrideSelectorSchema, ProjectOverrideSchema } from '#package-manifest-schema/manifest/ProjectOverride.ts';
import { ProjectPatchesSchema } from '#package-manifest-schema/manifest/ProjectPatch.ts';

const catalog = z.record(dependencyName, CatalogEntrySchema);
const memberPattern = z.string().refine((value) => {
  const pattern = value.replace(/^!/, '');
  return (
    pattern.trim().length > 0 &&
    !pattern.startsWith('/') &&
    !/[\\:\p{Cc}]/u.test(pattern) &&
    !pattern.split('/').includes('..')
  );
}, 'Use a relative workspace pattern inside the project, such as "Plugins/Game/*".');

/**
 * Project manifest — the root `uapkg.json` for a project.
 *
 * Projects MAY specify `overrides` to pin transitive dependency versions.
 */
export const ProjectManifestSchema = BaseManifestSchema.extend({
  kind: z.literal('project'),
  mount: z.never({ error: 'Set mount only on a plugin.' }).optional(),
  shardType: z.never({ error: 'Set shardType only on a shard.' }).optional(),
  build: z.never({ error: 'Set build only on a shard.' }).optional(),
  /** Include a portable native build and a verified source inventory in the checkout. */
  vendor: z.boolean().optional(),
  workspaces: z.array(memberPattern).optional(),
  catalog: catalog.optional(),
  catalogs: z
    .record(
      CatalogNameSchema.refine((name) => name !== 'default', 'Use catalog for the default catalog.'),
      catalog,
    )
    .optional(),
  /** CLI version or tracked alias selected by the native launcher for this project. */
  uapkgVersion: CliVersionSelectorSchema.optional(),
  overrides: z.record(OverrideSelectorSchema, ProjectOverrideSchema).optional(),
  patchedDependencies: ProjectPatchesSchema.optional(),
  dev: z
    .object({
      harness: z.unknown().optional(),
    })
    .optional(),
});

export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

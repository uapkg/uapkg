import { z } from 'zod';
import { BaseManifestSchema } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';

/** Project-wide dependency overrides cannot be supplied by a plugin artifact. */
export const PluginOverridesSchema = z.object({
  overrides: z.never({ error: 'Overrides are not allowed in plugin manifests' }).optional(),
  patchedDependencies: z
    .never({
      error: "Move patchedDependencies to the project's uapkg.json. Store the .patch files in that project.",
    })
    .optional(),
});

/**
 * Plugin manifest — `uapkg.json` for a plugin package.
 *
 * Plugins MUST NOT have `overrides`.
 */
export const PluginManifestSchema = BaseManifestSchema.extend({
  ...PluginOverridesSchema.shape,
  kind: z.literal('plugin'),
  uapkgVersion: z.never().optional(),
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

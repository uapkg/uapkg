import { z } from 'zod';
import { BaseManifestSchema, dependencyName } from '#package-manifest-schema/manifest/BaseManifestSchema.ts';
import { DependencySchema, PeerDependencySchema } from '#package-manifest-schema/manifest/DependencySchema.ts';
import { PluginMountSchema } from '#package-manifest-schema/manifest/PluginMount.ts';

/** Project-wide dependency overrides cannot be supplied by a plugin artifact. */
export const PluginOverridesSchema = z.object({
  overrides: z.never({ error: 'Overrides are not allowed in plugin manifests' }).optional(),
  patchedDependencies: z
    .never({
      error: "Move patchedDependencies to the project's uapkg.json. Store the .patch files in that project.",
    })
    .optional(),
});

const pluginDependencies = z
  .record(
    dependencyName,
    DependencySchema.refine(
      (source) => !source.local || !source.path,
      'Only the root project can set an install path for a local dependency.',
    ),
  )
  .optional();

/**
 * Plugin manifest — `uapkg.json` for a plugin package.
 *
 * Plugins MUST NOT have `overrides`.
 */
export const PluginManifestSchema = BaseManifestSchema.extend({
  ...PluginOverridesSchema.shape,
  kind: z.literal('plugin'),
  mount: PluginMountSchema.optional(),
  shardType: z.never({ error: 'Set shardType only on a shard.' }).optional(),
  build: z.never({ error: 'Set build only on a shard.' }).optional(),
  vendor: z.never({ error: 'Set vendor only in the root project manifest.' }).optional(),
  workspaces: z.never({ error: 'Declare workspaces only in the root project manifest.' }).optional(),
  catalog: z.never({ error: 'Define the default catalog only in the root project manifest.' }).optional(),
  catalogs: z.never({ error: 'Define named catalogs only in the root project manifest.' }).optional(),
  dependencies: pluginDependencies,
  peerDependencies: z
    .record(
      dependencyName,
      PeerDependencySchema.refine(
        (source) => !source.local || !source.path,
        'Only the root project can set an install path for a local dependency.',
      ),
    )
    .optional(),
  uapkgVersion: z.never().optional(),
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

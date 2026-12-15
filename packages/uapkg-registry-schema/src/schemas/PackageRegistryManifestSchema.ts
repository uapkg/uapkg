import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import { PackageSourceSchema } from '#registry-schema/schemas/PackageSourceSchema.ts';
import type { RegistryType } from '#registry-schema/schemas/RegistryMetaSchema.ts';
import { RegistryVersionSchema } from '#registry-schema/schemas/RegistryVersionSchema.ts';

export const RegistryPackageKindSchema = z.enum(['plugin', 'shard']);
export type RegistryPackageKind = z.infer<typeof RegistryPackageKindSchema>;

/**
 * The top-level package registry manifest — one per package in the registry repo.
 *
 * File layout: `packages/{first-letter}/{package-name}.json` for unscoped
 * names and `packages/@{scope}/{package-name}.json` for scoped names.
 * Unknown optional members are tolerated rather than rejected so newer
 * records do not break older clients.
 */
export const PackageRegistryManifestSchema = z
  .object({
    name: PackageNameSchema,
    // Existing records describe plugins. All versions share the package's kind.
    kind: RegistryPackageKindSchema.default('plugin'),
    packageSource: PackageSourceSchema,
    versions: z.record(PackageVersionSchema, RegistryVersionSchema),
  })
  .superRefine((manifest, context) => {
    if (manifest.kind !== 'shard') return;
    for (const [version, entry] of Object.entries(manifest.versions)) {
      for (const bucket of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        if (Object.keys(entry[bucket] ?? {}).length) {
          context.addIssue({
            code: 'custom',
            path: ['versions', version, bucket],
            message: 'A shard can depend only on other shards.',
          });
        }
      }
    }
  });

/**
 * Add the trusted registry-type policy to the structural package schema.
 * Public registry versions must identify their source Git tree; private
 * registry versions may omit it.
 */
export function createPackageRegistryManifestSchema(registryType: RegistryType) {
  return PackageRegistryManifestSchema.superRefine((manifest, context) => {
    if (registryType !== 'public') return;
    for (const [version, entry] of Object.entries(manifest.versions)) {
      if (entry.gitTree !== undefined) continue;
      context.addIssue({
        code: 'custom',
        path: ['versions', version, 'gitTree'],
        message: 'Public registry versions must include gitTree.',
      });
    }
  });
}

/** Writers can omit kind for plugin records. Readers normalize it when parsing. */
export type PackageRegistryManifest = Omit<z.infer<typeof PackageRegistryManifestSchema>, 'kind'> & {
  kind?: RegistryPackageKind;
};

import { z } from 'zod';
import { OrgNameSchema } from '#common-schema/primitives/OrgName.ts';
import { PACKAGE_NAME_MAX_LENGTH, PackageNameSchema } from '#common-schema/primitives/PackageName.ts';
import { VersionRangeSchema } from '#common-schema/primitives/VersionRange.ts';

/**
 * Parsed CLI package specifier.
 *
 * Grammar: `(@<org>/)?<name>(@<range>)?`
 *
 * Examples:
 *   - `awesome-pkg`                              → { name: "awesome-pkg" }
 *   - `awesome-pkg@^1.0.0`                       → { name, range }
 *   - `@myorg/awesome-pkg`                       → { org, name }
 *   - `@myorg/awesome-pkg@^1.0.0`                → { org, name, range }
 */
export const PackageSpecSchema = z
  .object({
    org: OrgNameSchema.optional(),
    name: PackageNameSchema,
    range: VersionRangeSchema.optional(),
  })
  .strict()
  .refine(
    ({ org, name }) => !org || org.length + name.length + 2 <= PACKAGE_NAME_MAX_LENGTH,
    'Package name including the scope must be at most 214 characters',
  );

export type PackageSpec = z.infer<typeof PackageSpecSchema>;

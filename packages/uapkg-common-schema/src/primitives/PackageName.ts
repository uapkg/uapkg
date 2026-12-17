import { z } from 'zod';
import type { Brand } from '#common-schema/brand/Brand.ts';

/**
 * Branded type for a uapkg package name.
 * Unscoped (`my-package`) or scoped (`@owner/my-package`); each segment is
 * lowercase alphanumeric, optionally separated by single hyphens.
 */
export type PackageName = Brand<string, 'PackageName'>;

export const PACKAGE_NAME_SEGMENT = '[a-z0-9]+(?:-[a-z0-9]+)*';
export const PACKAGE_NAME_MAX_LENGTH = 214;

export const PackageNameSchema = z
  .string()
  .max(PACKAGE_NAME_MAX_LENGTH, 'Package name must be at most 214 characters')
  .regex(
    new RegExp(`^(?:@${PACKAGE_NAME_SEGMENT}/)?${PACKAGE_NAME_SEGMENT}$`),
    'Use lowercase letters and digits with single hyphens only between them. Scoped names use @owner/package',
  )
  .brand('PackageName');

/** True when the package name uses the `@owner/package` scoped form. */
export function isScopedPackageName(name: string): boolean {
  return name.startsWith('@');
}

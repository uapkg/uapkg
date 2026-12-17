import { z } from 'zod';
import type { Brand } from '#common-schema/brand/Brand.ts';
import { PACKAGE_NAME_SEGMENT } from '#common-schema/primitives/PackageName.ts';

/**
 * Branded type for a scoped-organization name (the `@org` in `@org/pkg`).
 * Uses the same segment grammar as the package name.
 */
export type OrgName = Brand<string, 'OrgName'>;

export const OrgNameSchema = z
  .string()
  .regex(
    new RegExp(`^${PACKAGE_NAME_SEGMENT}$`),
    'Use lowercase letters and digits with single hyphens only between them',
  )
  .brand('OrgName');

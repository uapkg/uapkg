import { PackageNameSchema, PackageVersionSchema, VersionRangeSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import {
  type Dependency,
  CheckoutPathSchema,
  checkoutPathError,
  normalizeDependencyDeclaration,
  PinnedSourceSchema,
  toDependencyDeclaration,
} from '#package-manifest-schema/manifest/DependencySchema.ts';

/** The first @ of a scoped package belongs to its name. */
export function splitOverrideSelector(selector: string) {
  const at = selector.lastIndexOf('@');
  const name = PackageNameSchema.safeParse(at > 0 ? selector.slice(0, at) : selector);
  if (!name.success) return;
  if (at <= 0) return { name: name.data };
  const range = selector.slice(at + 1);
  if (!range.trim() || range.trim() !== range || /[\r\n]/.test(range) || !VersionRangeSchema.safeParse(range).success)
    return;
  return { name: name.data, range, exact: PackageVersionSchema.safeParse(range).success };
}

export const OverrideSelectorSchema = z
  .string()
  .refine(
    (key) => !!splitOverrideSelector(key),
    'Use a package name with an optional version or range, such as common, common@1.2.3 or @team/common@^2.',
  );

export interface ProjectOverride extends Dependency {
  readonly link?: string;
  /** A checkout with no underlying pin must not introduce a resolver root. */
  readonly linkOnly?: true;
}

function linkOnly(link: string): ProjectOverride {
  return { link, linkOnly: true, version: VersionRangeSchema.parse('*') };
}

const pin = PinnedSourceSchema.transform(normalizeDependencyDeclaration);

export const ProjectOverrideSchema: z.ZodType<ProjectOverride> = z.union(
  [
    pin,
    z
      .string()
      .startsWith('link:')
      .transform((value) => value.slice('link:'.length))
      .pipe(CheckoutPathSchema)
      .transform(linkOnly),
    z.looseObject({ link: CheckoutPathSchema }).transform(({ link, ...declaration }, context): ProjectOverride => {
      if (Object.keys(declaration).length === 0) return linkOnly(link);
      const parsed = pin.safeParse(declaration);
      if (!parsed.success) {
        context.addIssue({ code: 'custom', message: parsed.error.issues.map((issue) => issue.message).join('; ') });
        return z.NEVER;
      }
      return { ...parsed.data, link };
    }),
  ],
  {
    error: ({ input }) =>
      (typeof input === 'string' && input.startsWith('local:')) ||
      (input && typeof input === 'object' && 'local' in input)
        ? 'Use "link:../Mesh" in overrides or "local:../Mesh" in dependencies.'
        : input && typeof input === 'object' && 'link' in input
          ? checkoutPathError
          : undefined,
  },
);

export function resolverOverrides(overrides?: Record<string, ProjectOverride>): Record<string, Dependency> | undefined {
  if (!overrides) return undefined;
  return Object.fromEntries(Object.entries(overrides).filter(([, override]) => !override.linkOnly));
}

export function serializeProjectOverride(override: ProjectOverride) {
  if (!override.link) return toDependencyDeclaration(override);
  if (override.linkOnly) return `link:${override.link}`;
  const source = toDependencyDeclaration(override);
  return { ...(typeof source === 'string' ? { version: source } : source), link: override.link };
}

import { VersionRangeSchema } from '@uapkg/common-schema';
import { z } from 'zod';
import {
  type Dependency,
  DependencySchema,
  toDependencyDeclaration,
} from '#package-manifest-schema/manifest/DependencySchema.ts';

export interface ProjectOverride extends Dependency {
  readonly local?: string;
  /** A checkout with no underlying pin must not introduce a resolver root. */
  readonly localOnly?: true;
}

const checkoutPathError = 'Use the path from uapkg.json to the plugin folder, such as "../Mesh". Use forward slashes.';
const localPath = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !/[\\:\p{Cc}]/u.test(path), checkoutPathError);

export const ProjectOverrideSchema: z.ZodType<ProjectOverride> = z.union(
  [
    DependencySchema,
    z.looseObject({ local: localPath }).transform(({ local, ...declaration }, context): ProjectOverride => {
      if (Object.keys(declaration).length === 0)
        return { local, localOnly: true, version: VersionRangeSchema.parse('*') };
      const parsed = DependencySchema.safeParse(declaration);
      if (!parsed.success) {
        context.addIssue({ code: 'custom', message: parsed.error.issues.map((issue) => issue.message).join('; ') });
        return z.NEVER;
      }
      return { ...parsed.data, local };
    }),
  ],
  {
    error: ({ input }) =>
      input && typeof input === 'object' && 'local' in input && !localPath.safeParse(input.local).success
        ? checkoutPathError
        : undefined,
  },
);

export function resolverOverrides(overrides?: Record<string, ProjectOverride>): Record<string, Dependency> | undefined {
  if (!overrides) return undefined;
  return Object.fromEntries(Object.entries(overrides).filter(([, override]) => !override.localOnly));
}

export function serializeProjectOverride(override: ProjectOverride) {
  if (!override.local) return toDependencyDeclaration(override);
  if (override.localOnly) return { local: override.local };
  const source = toDependencyDeclaration(override);
  return { ...(typeof source === 'string' ? { version: source } : source), local: override.local };
}

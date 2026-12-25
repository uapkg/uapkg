import {
  DEFAULT_REGISTRY_ALIAS,
  GitBranchSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  GitUrlSchema,
  InstallPathSchema,
  RegistryNameSchema,
  ShardAliasSchema,
  VersionRangeSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';

/**
 * A dependency entry stored inside a registry version.
 *
 * A registry name is optional and defaults to the declaring registry.
 */
export const RegistryDependencyLongSchema = z
  .object({
    version: VersionRangeSchema,
    registry: RegistryNameSchema.optional(),
  })
  .strict();

export const RegistryDependencyShortSchema = VersionRangeSchema;

export const RegistryGitDependencySchema = z
  .object({
    git: GitUrlSchema,
    version: z.literal('*').optional(),
    branch: GitBranchSchema.optional(),
    commit: GitCommitSchema.optional(),
    subdirectory: GitSubdirectorySchema.optional(),
  })
  .strict()
  .refine((value) => !(value.branch && value.commit), 'Specify a branch or commit, not both.');

const peerDeclaration = z.union([
  RegistryDependencyShortSchema,
  RegistryGitDependencySchema,
  RegistryDependencyLongSchema,
]);

export const RegistryDependencyDeclarationSchema = z.union([
  RegistryDependencyShortSchema,
  RegistryGitDependencySchema.safeExtend({ alias: ShardAliasSchema.optional() }),
  RegistryDependencyLongSchema.safeExtend({ alias: ShardAliasSchema.optional() }),
]);

export interface RegistryDependency {
  readonly version: z.infer<typeof VersionRangeSchema>;
  readonly alias?: string;
  readonly registry?: z.infer<typeof RegistryNameSchema>;
  readonly git?: z.infer<typeof GitUrlSchema>;
  readonly branch?: string;
  readonly commit?: string;
  readonly subdirectory?: z.infer<typeof InstallPathSchema>;
}

export type RegistryDependencyDeclaration = z.infer<typeof RegistryDependencyDeclarationSchema>;
export const RegistryPeerDependencySchema = peerDeclaration.transform(normalizeRegistryDependencyDeclaration);

export const RegistryDependencySchema = RegistryDependencyDeclarationSchema.transform((input) =>
  normalizeRegistryDependencyDeclaration(input),
);

export function normalizeRegistryDependencyDeclaration(
  input: RegistryDependencyDeclaration | RegistryDependency,
): RegistryDependency {
  if (typeof input === 'string') {
    return { version: input };
  }

  const alias = input.alias !== undefined ? { alias: input.alias } : {};
  if ('git' in input && input.git !== undefined)
    return {
      version: VersionRangeSchema.parse('*'),
      git: input.git,
      ...alias,
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.commit !== undefined ? { commit: input.commit } : {}),
      ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}),
    };

  const registryInput = input as RegistryDependency;
  return {
    version: registryInput.version,
    ...alias,
    registry: registryInput.registry === DEFAULT_REGISTRY_ALIAS ? undefined : registryInput.registry,
  };
}

export function toRegistryDependencyDeclaration(input: RegistryDependency): RegistryDependencyDeclaration {
  const alias = input.alias !== undefined ? { alias: input.alias } : {};
  if (input.git !== undefined)
    return {
      git: input.git,
      ...alias,
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.commit !== undefined ? { commit: input.commit } : {}),
      ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}),
    };
  if (!input.registry && !input.alias) return input.version;
  return {
    version: input.version,
    ...alias,
    ...(input.registry !== undefined ? { registry: input.registry } : {}),
  };
}

export function normalizeRegistryDependencyRecord(
  input?: Record<string, RegistryDependencyDeclaration | RegistryDependency>,
): Record<string, RegistryDependency> | undefined {
  if (!input) return undefined;

  const out: Record<string, RegistryDependency> = {};
  for (const [name, dep] of Object.entries(input)) {
    out[name] = normalizeRegistryDependencyDeclaration(dep);
  }
  return out;
}

export function toRegistryDependencyRecordDeclaration(
  input?: Record<string, RegistryDependency>,
): Record<string, RegistryDependencyDeclaration> | undefined {
  if (!input) return undefined;

  const out: Record<string, RegistryDependencyDeclaration> = {};
  for (const [name, dep] of Object.entries(input)) {
    out[name] = toRegistryDependencyDeclaration(dep);
  }
  return out;
}

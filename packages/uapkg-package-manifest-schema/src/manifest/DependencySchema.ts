import {
  DEFAULT_REGISTRY_ALIAS,
  type InstallPath,
  InstallPathSchema,
  type RegistryName,
  RegistryNameSchema,
  GitUrlSchema,
  GitBranchSchema,
  GitCommitSchema,
  GitSubdirectorySchema,
  VersionRangeSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';

export const LOCAL_CHECKOUT_SCOPE_ERROR =
  "Remove local from this dependency and keep its version or Git source. To use a plugin folder, set overrides.<package>.local in the project's uapkg.json.";

/** Default destination relative to the manifest root, including any package scope. */
export function defaultPluginInstallPath(name: string): InstallPath {
  return InstallPathSchema.parse(`Plugins/uapkg/${name}`);
}

/**
 * A dependency intent entry in `uapkg.json`.
 *
 * - `version`  — semver range (branded)
 * - `registry` — logical registry name (branded); ABSENT means the dependency
 *                inherits the containing registry (or the user's configured
 *                default registry at a project root). An explicit `"default"`
 *                normalizes to absence.
 * - `path`     — OPTIONAL install path relative to manifest root.
 *                Only meaningful on **project** manifests; on plugin manifests
 *                a warning (`SAFETY_PATH_NOT_PROJECT_MANIFEST`) is emitted by
 *                the installer and the default path (`Plugins/uapkg/<name>`) is used.
 */
export const DependencyLongSchema = z
  .looseObject({
    version: VersionRangeSchema,
    registry: RegistryNameSchema.optional(),
    path: InstallPathSchema.optional(),
    local: z.never({ error: LOCAL_CHECKOUT_SCOPE_ERROR }).optional(),
  })
  .refine((value) => !Object.hasOwn(value, 'git'), 'Git declarations cannot be combined with registry version fields.');

export const DependencyShortSchema = VersionRangeSchema;

/** Git source declarations have no implicit semver requirement. */
export const GitDependencySchema = z
  .object({
    git: GitUrlSchema,
    branch: GitBranchSchema.optional(),
    commit: GitCommitSchema.optional(),
    subdirectory: GitSubdirectorySchema.optional(),
    path: InstallPathSchema.optional(),
  })
  .strict()
  .refine((value) => !(value.branch && value.commit), 'Specify a branch or commit, not both.');

export const DependencyDeclarationSchema = z.union([DependencyShortSchema, GitDependencySchema, DependencyLongSchema], {
  error: ({ input }) =>
    input && typeof input === 'object' && Object.hasOwn(input, 'local') ? LOCAL_CHECKOUT_SCOPE_ERROR : undefined,
});

export type DependencyDeclaration = z.infer<typeof DependencyDeclarationSchema>;

export interface Dependency {
  readonly version: z.infer<typeof VersionRangeSchema>;
  /** Absent means inherited/default; only explicit non-default aliases persist. */
  readonly registry?: RegistryName;
  readonly path?: z.infer<typeof InstallPathSchema>;
  readonly git?: z.infer<typeof GitUrlSchema>;
  readonly branch?: string;
  readonly commit?: string;
  readonly subdirectory?: z.infer<typeof InstallPathSchema>;
}

export const DependencySchema = DependencyDeclarationSchema.transform((input) => normalizeDependencyDeclaration(input));

/**
 * Convert either dependency declaration style into canonical full form.
 * An omitted registry and an explicit `"default"` both normalize to absence.
 */
export function normalizeDependencyDeclaration(input: DependencyDeclaration | Dependency): Dependency {
  if (typeof input === 'string') {
    return {
      version: input,
    };
  }

  if ('git' in input && input.git !== undefined) {
    const source = input as Dependency;
    return {
      version: VersionRangeSchema.parse('*'),
      git: source.git,
      ...(source.branch !== undefined ? { branch: source.branch } : {}),
      ...(source.commit !== undefined ? { commit: source.commit } : {}),
      ...(source.subdirectory !== undefined ? { subdirectory: source.subdirectory } : {}),
      ...(source.path !== undefined ? { path: source.path } : {}),
    };
  }

  const registryInput = input as Dependency;
  const registry = registryInput.registry === DEFAULT_REGISTRY_ALIAS ? undefined : registryInput.registry;
  return {
    version: registryInput.version,
    ...(registry !== undefined ? { registry } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
  };
}

/**
 * Convert a canonical dependency into declaration form, preferring short form
 * when no extra metadata would be lost.
 */
export function toDependencyDeclaration(input: Dependency): DependencyDeclaration {
  const normalized = normalizeDependencyDeclaration(input);

  if (normalized.git !== undefined) {
    return {
      git: normalized.git,
      ...(normalized.branch !== undefined ? { branch: normalized.branch } : {}),
      ...(normalized.commit !== undefined ? { commit: normalized.commit } : {}),
      ...(normalized.subdirectory !== undefined ? { subdirectory: normalized.subdirectory } : {}),
      ...(normalized.path !== undefined ? { path: normalized.path } : {}),
    };
  }

  if (normalized.registry === undefined && normalized.path === undefined) {
    return normalized.version;
  }

  if (normalized.registry === undefined) {
    return {
      version: normalized.version,
      path: normalized.path,
    };
  }

  return {
    version: normalized.version,
    registry: normalized.registry,
    path: normalized.path,
  };
}

export function normalizeDependencyRecord(
  input?: Record<string, DependencyDeclaration | Dependency>,
): Record<string, Dependency> | undefined {
  if (!input) return undefined;

  const out: Record<string, Dependency> = {};
  for (const [name, dep] of Object.entries(input)) {
    out[name] = normalizeDependencyDeclaration(dep);
  }
  return out;
}

export function toDependencyRecordDeclaration(
  input?: Record<string, Dependency>,
): Record<string, DependencyDeclaration> | undefined {
  if (!input) return undefined;

  const out: Record<string, DependencyDeclaration> = {};
  for (const [name, dep] of Object.entries(input)) {
    out[name] = toDependencyDeclaration(dep);
  }
  return out;
}

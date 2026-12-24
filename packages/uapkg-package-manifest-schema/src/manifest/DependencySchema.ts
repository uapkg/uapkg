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
  ShardAliasSchema,
  VersionRangeSchema,
} from '@uapkg/common-schema';
import { z } from 'zod';

export const LOCAL_CHECKOUT_SCOPE_ERROR =
  'Distributed packages cannot use local dependencies or links. Use a registry version or a Git source.';

export const checkoutPathError =
  'Use the path from uapkg.json to the package folder, such as "../Mesh". Use forward slashes.';
export const CheckoutPathSchema = z
  .string()
  .regex(/\S/, checkoutPathError)
  .refine((path) => !path.startsWith('/') && !/[\\:\p{Cc}]/u.test(path), checkoutPathError);

const localSourceError = 'Use "local:../Mesh" or { "local": "../Mesh" } without a version, registry or Git source.';
export const LocalDependencySchema = z.union([
  z
    .string()
    .startsWith('local:')
    .refine((spec) => CheckoutPathSchema.safeParse(spec.slice('local:'.length)).success)
    .transform((spec) => spec as `local:${string}`),
  z.strictObject({ local: CheckoutPathSchema, path: InstallPathSchema.optional() }),
]);

/** Default destination relative to the manifest root, including any package scope. */
export function defaultPluginInstallPath(name: string): InstallPath {
  return InstallPathSchema.parse(`Plugins/uapkg/${name}`);
}

/** Never install packages or store patches in generated trees or their navigation link. */
export const SHARD_INDEX_PATH = 'Source/UapkgIndex';
export const SHARD_RUNTIME_PATH = 'Source/UapkgShardRuntime';
export const SHARD_MANAGED_PATHS = Object.freeze([
  'Plugins/uapkg/.shards',
  'Plugins/uapkg/UapkgShardRules',
  '.uapkg/bindings',
  '.uapkg/vendor.json',
  '.uapkg/preserved',
  SHARD_INDEX_PATH,
  SHARD_RUNTIME_PATH,
]);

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
const registryDeclaration = z
  .looseObject({
    version: VersionRangeSchema,
    registry: RegistryNameSchema.optional(),
    path: InstallPathSchema.optional(),
    local: z.never({ error: localSourceError }).optional(),
    link: z.never({ error: 'Use link only in project overrides.' }).optional(),
    catalog: z.never({ error: 'Use the "catalog:" protocol as a string.' }).optional(),
    workspace: z.never({ error: 'Use the "workspace:" protocol as a string.' }).optional(),
  })
  .refine((value) => !Object.hasOwn(value, 'git'), 'Git declarations cannot be combined with registry version fields.');

export const DependencyLongSchema = registryDeclaration.safeExtend({
  alias: z.never({ error: 'Only shard dependencies support C++ aliases.' }).optional(),
});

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

const portable = [DependencyShortSchema, GitDependencySchema, DependencyLongSchema] as const;

export const WorkspaceDependencySchema = z
  .string()
  .startsWith('workspace:')
  .refine((value) => {
    const range = value.slice('workspace:'.length);
    return (
      range === '^' ||
      range === '~' ||
      (range.trim() === range && !/[\r\n]/.test(range) && VersionRangeSchema.safeParse(range).success)
    );
  }, 'Use workspace:* or a workspace version range.')
  .transform((value) => value as `workspace:${string}`);

export const CatalogNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid catalog name.');
export const CatalogDependencySchema = z
  .string()
  .startsWith('catalog:')
  .refine(
    (value) => value === 'catalog:' || CatalogNameSchema.safeParse(value.slice('catalog:'.length)).success,
    'Use catalog: or a named catalog such as catalog:legacy.',
  )
  .transform((value) => value as `catalog:${string}`);

// Keep source declarations intact for manifest serialization and expand only when referenced.
export const CatalogEntrySchema = z
  .union([...portable, WorkspaceDependencySchema])
  .refine(
    (entry) => typeof entry === 'string' || !entry.path,
    'Set install paths on the project, outside the catalog.',
  );

function isSource(input: unknown, key: string): boolean {
  return typeof input === 'string'
    ? input.startsWith(`${key}:`)
    : !!input && typeof input === 'object' && Object.hasOwn(input, key);
}

export const PinnedSourceSchema = z.union(portable);

/** Archives and remote Git checkouts cannot name files on the consumer's machine. */
const publishedSource = z
  .unknown()
  .refine((input) => !isSource(input, 'local') && !isSource(input, 'link'), LOCAL_CHECKOUT_SCOPE_ERROR)
  .refine(
    (input) => !isSource(input, 'catalog') && !isSource(input, 'workspace'),
    'Distributed packages cannot reference a workspace or catalog. Run "uapkg pack" in the source workspace.',
  );
export const PublishedDependencyDeclarationSchema = publishedSource.pipe(PinnedSourceSchema);

function dependencyError({ input }: { input: unknown }) {
  return isSource(input, 'local')
    ? localSourceError
    : isSource(input, 'link')
      ? 'Use link only in project overrides.'
      : isSource(input, 'workspace')
        ? 'Use workspace:* or a workspace version range.'
        : isSource(input, 'catalog')
          ? 'Use catalog: or a named catalog such as catalog:legacy.'
          : undefined;
}

const peerDeclaration = z.union(
  [...portable, LocalDependencySchema, WorkspaceDependencySchema, CatalogDependencySchema],
  { error: dependencyError },
);

// An alias belongs to the consuming edge, never a catalog, override or plugin dependency.
const aliasedPortable = [
  registryDeclaration.safeExtend({ alias: ShardAliasSchema }),
  GitDependencySchema.safeExtend({ alias: ShardAliasSchema }),
] as const;
export const DependencyDeclarationSchema = z.union(
  [
    ...peerDeclaration.options,
    ...aliasedPortable,
    z.strictObject({ local: CheckoutPathSchema, alias: ShardAliasSchema }),
    z.strictObject({ version: z.union([WorkspaceDependencySchema, CatalogDependencySchema]), alias: ShardAliasSchema }),
  ],
  { error: dependencyError },
);
export type DependencyDeclaration = z.infer<typeof DependencyDeclarationSchema>;

export interface Dependency {
  readonly version: z.infer<typeof VersionRangeSchema>;
  /** An explicit C++ namespace alias for a shard in this consumer. */
  readonly alias?: string;
  /** Absent means inherited/default; only explicit non-default aliases persist. */
  readonly registry?: RegistryName;
  readonly path?: z.infer<typeof InstallPathSchema>;
  /** A manifest-relative, developer-owned source, never a managed install destination. */
  readonly local?: string;
  /** Explicit workspace selectors. An empty catalog name selects the default catalog. */
  readonly workspace?: string;
  readonly catalog?: string;
  readonly git?: z.infer<typeof GitUrlSchema>;
  readonly branch?: string;
  readonly commit?: string;
  readonly subdirectory?: z.infer<typeof InstallPathSchema>;
}

export const PeerDependencySchema = peerDeclaration.transform(normalizeDependencyDeclaration);
export const DependencySchema = DependencyDeclarationSchema.transform(normalizeDependencyDeclaration).refine(
  (source) => !(source.path && source.alias),
  'A shard alias cannot include a plugin install path.',
);
export const ShardDependencySchema = DependencySchema.refine(
  (source) => !source.path,
  'Shards have no install path override.',
);
export const PublishedPackageDependencySchema = publishedSource
  .pipe(z.union([...portable, ...aliasedPortable]))
  .transform(normalizeDependencyDeclaration);
export const PublishedShardDependencySchema = PublishedPackageDependencySchema.refine(
  (source) => !source.path,
  'Shards have no install path override.',
);

/**
 * Convert either dependency declaration style into canonical full form.
 * An omitted registry and an explicit `"default"` both normalize to absence.
 */
export function normalizeDependencyDeclaration(input: DependencyDeclaration | Dependency): Dependency {
  if (typeof input === 'string') {
    if (input.startsWith('workspace:'))
      return { version: VersionRangeSchema.parse('*'), workspace: input.slice('workspace:'.length) };
    if (input.startsWith('catalog:'))
      return { version: VersionRangeSchema.parse('*'), catalog: input.slice('catalog:'.length) };
    if (input.startsWith('local:'))
      return { version: VersionRangeSchema.parse('*'), local: input.slice('local:'.length) };
    return {
      version: input as Dependency['version'],
    };
  }

  if (
    ('catalog' in input && typeof input.catalog === 'string') ||
    ('workspace' in input && typeof input.workspace === 'string')
  )
    return input as Dependency;

  const alias = 'alias' in input && input.alias !== undefined ? { alias: input.alias } : {};
  if ('local' in input && typeof input.local === 'string') {
    return {
      version: VersionRangeSchema.parse('*'),
      local: input.local,
      ...alias,
      ...('path' in input && input.path ? { path: input.path } : {}),
    };
  }

  if ('git' in input && input.git !== undefined) {
    const source = input as Dependency;
    return {
      version: VersionRangeSchema.parse('*'),
      git: source.git,
      ...alias,
      ...(source.branch !== undefined ? { branch: source.branch } : {}),
      ...(source.commit !== undefined ? { commit: source.commit } : {}),
      ...(source.subdirectory !== undefined ? { subdirectory: source.subdirectory } : {}),
      ...(source.path !== undefined ? { path: source.path } : {}),
    };
  }

  if (
    'version' in input &&
    typeof input.version === 'string' &&
    (input.version.startsWith('workspace:') || input.version.startsWith('catalog:'))
  )
    return { ...normalizeDependencyDeclaration(input.version), ...alias };
  const registryInput = input as Dependency;
  const registry = registryInput.registry === DEFAULT_REGISTRY_ALIAS ? undefined : registryInput.registry;
  return {
    version: registryInput.version,
    ...alias,
    ...(registry !== undefined ? { registry } : {}),
    ...(registryInput.path !== undefined ? { path: registryInput.path } : {}),
  };
}

/**
 * Convert a canonical dependency into declaration form, preferring short form
 * when no extra metadata would be lost.
 */
export function toDependencyDeclaration(input: Dependency): DependencyDeclaration {
  const normalized = normalizeDependencyDeclaration(input);
  const { alias } = normalized;

  if (normalized.catalog !== undefined || normalized.workspace !== undefined) {
    const version =
      normalized.catalog !== undefined
        ? (`catalog:${normalized.catalog}` as const)
        : (`workspace:${normalized.workspace}` as const);
    return alias ? { version, alias } : version;
  }

  if (normalized.local !== undefined) {
    if (alias) return { local: normalized.local, alias };
    return normalized.path ? { local: normalized.local, path: normalized.path } : `local:${normalized.local}`;
  }

  if (normalized.git !== undefined) {
    return {
      git: normalized.git,
      ...(alias ? { alias } : {}),
      ...(normalized.branch !== undefined ? { branch: normalized.branch } : {}),
      ...(normalized.commit !== undefined ? { commit: normalized.commit } : {}),
      ...(normalized.subdirectory !== undefined ? { subdirectory: normalized.subdirectory } : {}),
      ...(normalized.path !== undefined ? { path: normalized.path } : {}),
    };
  }

  if (alias)
    return { version: normalized.version, alias, ...(normalized.registry && { registry: normalized.registry }) };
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

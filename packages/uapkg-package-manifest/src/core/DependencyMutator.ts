import {
  type Dependency,
  type Manifest,
  type ProjectManifest,
  ProjectOverrideSchema,
  normalizeDependencyDeclaration,
} from '@uapkg/package-manifest-schema';

/**
 * Which dependency bucket a mutation targets.
 */
export type DependencyBucket = 'dependencies' | 'devDependencies' | 'peerDependencies' | 'shards';

/**
 * Options controlling `addDependency`.
 */
export interface AddDependencyOptions {
  readonly bucket?: DependencyBucket;
  readonly public?: boolean;
  /**
   * When true AND the manifest is a project, the dependency is also written
   * to `overrides`, pinning the exact version across the tree.
   */
  readonly pin?: boolean;
}

export interface RemoveDependencyResult {
  readonly manifest: Manifest;
  readonly removed: boolean;
}

function stripVisibility(rule: { publicShards?: string[]; privateShards?: string[] }, name: string) {
  for (const field of ['privateShards', 'publicShards'] as const) {
    if (!rule[field]?.includes(name)) continue;
    rule[field] = rule[field].filter((entry) => entry !== name);
    if (!rule[field].length) delete rule[field];
  }
}

/**
 * Pure, immutable mutations of a `Manifest`.
 *
 * Responsibilities:
 *  - Return a *new* `Manifest` value; never mutate the input.
 *  - Know nothing about IO — `PackageManifest` composes with `ManifestWriter`.
 *
 * All inputs are already Zod-validated by callers (reader layer).
 */
export class DependencyMutator {
  /**
   * Add or replace a dependency. When `options.pin` and the manifest is a
   * project, the same entry is mirrored into `overrides`.
   */
  addDependency(manifest: Manifest, name: string, dep: Dependency, options: AddDependencyOptions = {}): Manifest {
    const declaration = normalizeDependencyDeclaration(dep);
    const bucket: DependencyBucket = options.bucket ?? 'dependencies';
    const alias = bucket === 'shards' ? (declaration.alias ?? manifest.shards?.[name]?.alias) : undefined;
    const next: Manifest = {
      ...manifest,
      [bucket]: { ...manifest[bucket], [name]: alias ? { ...declaration, alias } : declaration },
    } as Manifest;

    if (bucket === 'shards' && next.kind === 'shard') {
      if (!Object.hasOwn(manifest.shards ?? {}, name)) {
        const field = options.public ? 'publicShards' : 'privateShards';
        next.build = { ...next.build, [field]: [...(next.build?.[field] ?? []), name] };
      } else if (options.public && next.build) {
        // Promote existing declarations in place. Never broaden their target filters.
        const build = structuredClone(next.build);
        for (const rule of [build, ...(build.conditions ?? [])]) {
          if (!rule.privateShards?.includes(name)) continue;
          stripVisibility(rule, name);
          (rule.publicShards ??= []).push(name);
        }
        next.build = build;
      }
    }
    if (options.pin && next.kind === 'project') {
      return this.setPin(next, name, declaration);
    }

    return next;
  }

  /**
   * Remove a dependency from every bucket. If the manifest is a project, the
   * matching `overrides` entry (if any) is also removed.
   */
  removeDependency(manifest: Manifest, name: string, shard = false): RemoveDependencyResult {
    let removed = false;

    const stripFromBucket = (bucket: DependencyBucket) => {
      const existing: Record<string, Dependency> | undefined = manifest[bucket];
      if (!existing || !Object.hasOwn(existing, name)) return existing;
      const { [name]: _removed, ...rest } = existing;
      removed = true;
      return Object.keys(rest).length === 0 ? undefined : rest;
    };

    const next: Manifest = shard
      ? ({ ...manifest, shards: stripFromBucket('shards') } as Manifest)
      : ({
          ...manifest,
          dependencies: stripFromBucket('dependencies'),
          devDependencies: stripFromBucket('devDependencies'),
          peerDependencies: stripFromBucket('peerDependencies'),
        } as Manifest);

    if (removed && shard && next.kind === 'shard' && next.build) {
      const build = structuredClone(next.build);
      stripVisibility(build, name);
      if (build.conditions) {
        for (const rule of build.conditions) stripVisibility(rule, name);
        build.conditions = build.conditions.filter((rule) =>
          Object.values(rule).some((value) => Array.isArray(value) && value.length),
        );
        if (!build.conditions.length) delete build.conditions;
      }
      if (Object.values(build).some((value) => Array.isArray(value) && value.length)) next.build = build;
      else delete next.build;
    }
    if (next.kind === 'project') {
      const project = next as ProjectManifest;
      const otherKind = shard
        ? [project.dependencies, project.devDependencies, project.peerDependencies]
        : [project.shards];
      if (otherKind.some((map) => map && Object.hasOwn(map, name))) return { manifest: next, removed };
      if (project.overrides && Object.hasOwn(project.overrides, name)) {
        const { [name]: _overridden, ...restOverrides } = project.overrides;
        removed = true;
        return {
          manifest: {
            ...project,
            overrides: Object.keys(restOverrides).length === 0 ? undefined : restOverrides,
          } as Manifest,
          removed,
        };
      }
    }

    return { manifest: next, removed };
  }

  /**
   * Set or clear an override pin on a project manifest. No-op on plugin manifests.
   */
  setPin(manifest: Manifest, name: string, dep: Dependency | null): Manifest {
    if (manifest.kind !== 'project') return manifest;
    const project = manifest as ProjectManifest;
    if (dep === null) {
      if (!project.overrides || !Object.hasOwn(project.overrides, name)) return manifest;
      const { [name]: removed, ...rest } = project.overrides;
      if (removed.link) rest[name] = ProjectOverrideSchema.parse({ link: removed.link });
      return {
        ...project,
        overrides: Object.keys(rest).length === 0 ? undefined : rest,
      } as Manifest;
    }

    const { alias: _alias, ...declaration } = normalizeDependencyDeclaration(dep);
    return {
      ...project,
      overrides: {
        ...project.overrides,
        [name]: {
          ...declaration,
          ...(project.overrides?.[name]?.link ? { link: project.overrides[name].link } : {}),
        },
      },
    } as Manifest;
  }
}

import { PackageVersionSchema, VersionRangeSchema } from '@uapkg/common-schema';
import { satisfies } from 'semver';
import { normalizeDependencyDeclaration, type Dependency } from '#package-manifest-schema/manifest/DependencySchema.ts';
import type { Manifest } from '#package-manifest-schema/manifest/ManifestSchema.ts';

interface Member {
  /** Portable path from the root project to the member directory. */
  readonly path: string;
  readonly original: Manifest;
}

interface Workspace {
  readonly original: Manifest;
  readonly members: readonly Member[];
}

export function resolveCatalogDependency(project: Manifest, name: string, catalogName: string): Dependency {
  if (project.kind !== 'project') throw new Error('Catalog references require a workspace project.');
  const catalog =
    !catalogName || catalogName === 'default'
      ? project.catalog
      : project.catalogs && Object.hasOwn(project.catalogs, catalogName)
        ? project.catalogs[catalogName]
        : undefined;
  if (!catalog || !Object.hasOwn(catalog, name)) {
    throw new Error(`No catalog:${catalogName} entry for "${name}" in the root project manifest.`);
  }
  return normalizeDependencyDeclaration(catalog[name]!);
}

/** Both paths are normalized, workspace-relative directories with forward slashes. */
function relativeMemberPath(owner: string, destination: string) {
  const from = owner ? owner.split('/') : [];
  const to = destination.split('/');
  let shared = 0;
  while (shared < from.length && from[shared] === to[shared]) shared++;
  return '../'.repeat(from.length - shared) + to.slice(shared).join('/');
}

function memberVersion(member: Manifest, range: string) {
  if (range === '*') return member.version;
  if (range === '^' || range === '~') return range + member.version;
  const exact = PackageVersionSchema.safeParse(range);
  if (exact.success ? member.version !== exact.data : !satisfies(member.version, range)) {
    throw new Error(`Expected ${member.name}@workspace:${range}, found ${member.version}.`);
  }
  return range;
}

// The immutable member list is shared across all expansions for one discovery pass.
const indexes = new WeakMap<readonly Member[], Map<string, Member>>();

/**
 * Resolve through the declaring manifest only. Keep authored selectors on the
 * resolver's copy for provenance. The packing copy must be entirely portable.
 */
export function expandWorkspaceManifest<T extends Manifest>(
  original: T,
  context: Workspace,
  mode: 'resolve' | 'pack',
): T {
  let members = indexes.get(context.members);
  if (!members) {
    members = new Map(context.members.map((member) => [member.original.name, member]));
    indexes.set(context.members, members);
  }
  const owner = original.kind === 'project' ? '' : members.get(original.name)?.path;
  const result = { ...original };
  for (const field of ['dependencies', 'peerDependencies'] as const) {
    const declarations = original[field];
    if (!declarations) continue;
    const expanded = { ...declarations };
    for (const [name, declaration] of Object.entries(declarations)) {
      if (declaration.catalog === undefined && declaration.workspace === undefined) continue;
      if (owner === undefined) throw new Error(`"${original.name}" is not a declared workspace member.`);
      const source =
        declaration.catalog === undefined
          ? declaration
          : resolveCatalogDependency(context.original, name, declaration.catalog);
      let dependency = source;
      if (source.workspace !== undefined) {
        const target = members.get(name);
        if (!target) throw new Error(`${original.name} requires missing workspace package "${name}".`);
        const kind =
          original.kind === 'shard' || declaration.alias
            ? 'shard'
            : field === 'peerDependencies'
              ? 'plugin'
              : target.original.kind;
        if (target.original.kind !== kind) {
          throw new Error(`${original.name} requires workspace ${kind} "${name}", found a ${target.original.kind}.`);
        }
        if (target.path === owner) throw new Error(`Workspace package "${name}" cannot depend on itself.`);
        const published = memberVersion(target.original, source.workspace);
        dependency =
          mode === 'pack'
            ? { version: VersionRangeSchema.parse(published) }
            : {
                version: VersionRangeSchema.parse(target.original.version),
                local: relativeMemberPath(owner, target.path),
                workspace: source.workspace,
              };
      }
      expanded[name] = {
        ...dependency,
        ...(declaration.alias && { alias: declaration.alias }),
        ...(mode === 'resolve' && declaration.catalog !== undefined && { catalog: declaration.catalog }),
      };
    }
    result[field] = expanded;
  }
  return result;
}

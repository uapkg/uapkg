import { sha256Prefixed, stableStringify } from '@uapkg/common';
import {
  LockedWorkspacesSchema,
  type Dependency,
  type LockedWorkspaces,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import type { ResolvedGraph } from '#package-manifest/contracts/ManifestTypes.ts';
import type { WorkspaceContext } from '#package-manifest/workspaces/Workspace.ts';

/** A qualified override is matched once per catalog entry, regardless of
 * which manifest first consumes that entry. */
export function catalogInputKey(catalog: string, name: string): string {
  return 'catalog:' + JSON.stringify([catalog || 'default', name]);
}

/** Store only catalog entries actually traversed. Their inputs and selections
 * are both significant, even if an edit still accepts the previous version. */
export function workspaceLock(context: WorkspaceContext, graph: ResolvedGraph): LockedWorkspaces {
  const project = context.original;
  if (project.kind !== 'project') throw new Error('Workspace configuration must be declared by the root project.');
  const members: Record<string, unknown> = Object.create(null);
  const catalogs: Record<string, Record<string, unknown>> = Object.create(null);
  const plugins = new Map([...graph.nodes.values()].map((node) => [node.name, node]));
  const shards = graph.shardGraph;
  const buckets = ['dependencies', 'devDependencies', 'peerDependencies', 'shards'] as const;
  function edges(manifest: Manifest, shardEdges: Record<string, string> | undefined) {
    const edges: Record<string, Record<string, string>> = {};
    for (const bucket of buckets) {
      for (const [name, dependency] of Object.entries<Dependency>(manifest[bucket] ?? {})) {
        const shardId = bucket === 'shards' ? shardEdges?.[name] : undefined;
        const version = bucket === 'shards' ? shards?.shards?.[shardId ?? '']?.version : plugins.get(name)?.version;
        if (!version) throw new Error('Missing workspace dependency ' + name + ' for ' + manifest.name);
        (edges[bucket] ??= {})[name] = shardId ?? version;
        if (dependency.catalog === undefined) continue;
        const key = dependency.catalog || 'default';
        const entries = (catalogs[key] ??= Object.create(null));
        const input = key === 'default' ? catalog?.[name] : named?.[key]?.[name];
        entries[name] = { declaration: input, version, ...(shardId ? { shardId } : {}) };
      }
    }
    return edges;
  }
  const catalog = project.catalog;
  const named = project.catalogs;
  edges(context.manifest, shards?.rootShards);
  for (const { path, manifest } of context.members) {
    const { name, kind, version } = manifest;
    const shardId = kind === 'shard' ? shards?.memberIds?.[name] : undefined;
    const node = shardId ? shards?.shards?.[shardId] : plugins.get(name);
    if (!node || node.local !== path) throw new Error('Workspace source mismatch for ' + name);
    const shardEdges = shardId ? shards?.shards?.[shardId]?.shards : shards?.owners[name];
    members[name] = {
      path,
      kind,
      version,
      integrity: node.integrity,
      ...(shardId ? { shardId } : {}),
      ...edges(manifest, shardEdges),
    };
  }
  const root = sha256Prefixed(stableStringify(Object.fromEntries(buckets.map((bucket) => [bucket, project[bucket]]))));
  return LockedWorkspacesSchema.parse({ root, members, catalogs });
}

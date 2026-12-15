import type { PackageName, PackageVersion } from '@uapkg/common-schema';
import type { PackageNode, ResolvedGraph } from '#package-manifest/contracts/ManifestTypes.ts';

/**
 * One ancestor chain showing *why* a package is present in the graph.
 * Ordered root → target.
 */
export interface WhyPath {
  readonly path: readonly {
    readonly name: PackageName;
    readonly version: PackageVersion;
    readonly local?: string;
    readonly kind?: 'shard';
    readonly git?: { readonly commit: string; readonly plain?: boolean };
  }[];
}

/**
 * Full `uapkg why <name>` result.
 */
export interface WhyResult {
  readonly target: PackageName;
  readonly paths: readonly WhyPath[];
  readonly foundAsRoot: boolean;
}

/**
 * Walk a resolved dependency graph to enumerate every path from a root node
 * down to the target package. Pure — no IO, no shared state.
 */
export class WhyGraph {
  explain(graph: ResolvedGraph, target: PackageName, member?: string, allMembers = false): WhyResult {
    const paths: WhyPath[] = [];
    let foundAsRoot = false;

    const selected = member !== undefined || allMembers;
    const direct = selected ? undefined : graph.shardGraph?.rootShards;
    const directIds = new Set(Object.values(direct ?? {}));
    const roots = new Set(selected ? [] : graph.roots);
    for (const root of roots) {
      if (root.name === target) foundAsRoot = true;
    }
    // Dormant members are independent development roots. Keep their names in
    // dependency chains without reporting them as project declarations.
    const plugins = new Map([...graph.nodes.values()].map((node) => [node.name, node]));
    for (const [name, entry] of Object.entries(graph.workspaces?.members ?? {})) {
      if (member !== undefined && name !== member) continue;
      const node = plugins.get(name);
      if (entry.kind === 'plugin' && node) roots.add(node);
      if (entry.shardId && !directIds.has(entry.shardId))
        this.shardPaths(graph, { [name]: entry.shardId }, target, [], paths);
    }
    for (const root of roots) this.walk(root, target, [], paths, graph);

    if (direct && Object.hasOwn(direct, target)) foundAsRoot = true;
    this.shardPaths(graph, direct, target, [], paths);
    return { target, paths, foundAsRoot };
  }

  private shardPaths(
    graph: ResolvedGraph,
    edges: Record<string, string> | undefined,
    target: string,
    stack: WhyPath['path'],
    out: WhyPath[],
  ) {
    for (const id of Object.values(edges ?? {})) {
      const entry = graph.shardGraph?.shards?.[id];
      if (!entry) continue;
      const path = [
        ...stack,
        {
          name: entry.name,
          version: entry.version,
          kind: 'shard' as const,
          ...(entry.local ? { local: entry.local } : {}),
          ...(entry.git ? { git: { commit: entry.git.commit } } : {}),
        },
      ];
      if (entry.name === target) out.push({ path });
      this.shardPaths(graph, entry.shards, target, path, out);
    }
  }

  private walk(
    node: PackageNode,
    target: PackageName,
    stack: { name: PackageName; version: PackageVersion; git?: { commit: string; plain?: boolean } }[],
    out: WhyPath[],
    graph: ResolvedGraph,
  ): void {
    const nextStack = [
      ...stack,
      {
        name: node.name as PackageName,
        version: node.version as PackageVersion,
        ...(node.local ? { local: node.local } : {}),
        ...(node.git ? { git: { commit: node.git.commit, ...(node.git.plain ? { plain: true } : {}) } } : {}),
      },
    ];

    this.shardPaths(graph, graph.shardGraph?.owners[node.name], target, nextStack, out);
    if (node.name === target) {
      out.push({ path: nextStack });
      // Do not descend into a target child in the same chain — we've explained it.
      return;
    }

    for (const child of node.dependencies.values()) {
      // Cycle guard — a node cannot appear twice in the same path.
      if (nextStack.some((e) => e.name === child.name && e.version === child.version)) continue;
      this.walk(child, target, nextStack, out, graph);
    }
  }
}

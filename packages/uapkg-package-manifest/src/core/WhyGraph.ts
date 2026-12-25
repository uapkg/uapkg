import type { PackageName, PackageVersion } from '@uapkg/common-schema';
import type { LockShard } from '@uapkg/package-manifest-schema';
import type { PackageNode, ResolvedGraph } from '#package-manifest/contracts/ManifestTypes.ts';

const MAX_PATHS = 50;

interface WhyEntry {
  readonly name: PackageName;
  readonly version: PackageVersion;
  readonly kind: 'plugin' | 'shard';
  /** Key in the lockfile's packages or shards map. */
  readonly id: string;
  readonly source: 'registry' | 'git' | 'local' | 'workspace';
  readonly registry?: string;
  readonly local?: string;
  readonly git?: { readonly commit: string; readonly plain?: boolean };
}

/** One ancestor chain, ordered from root to target. */
export interface WhyPath {
  readonly path: readonly WhyEntry[];
}

export interface WhyResult {
  readonly target: PackageName;
  readonly paths: readonly WhyPath[];
  /** Exact decimal count, including paths omitted from the sample. */
  readonly totalPaths: string;
  readonly truncated: boolean;
  readonly foundAsRoot: boolean;
}

interface Vertex {
  readonly entry: WhyEntry;
  readonly children: Vertex[];
  readonly parents: Vertex[];
  pending: number;
  root: boolean;
  count: bigint;
}

/** Follow only reachable parents. Keep an explicit stack for deep chains. */
function* pathsTo(target: Vertex): Generator<WhyPath> {
  const stack = [{ node: target, next: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === 0 && frame.node.root) {
      yield { path: stack.map(({ node }) => node.entry).reverse() };
    }
    const parent = frame.node.parents[frame.next++];
    if (parent) stack.push({ node: parent, next: 0 });
    else stack.pop();
  }
}

/** Count prefixes in topological order, then sample across matching instances. */
function explainPaths(vertices: Vertex[], target: PackageName, foundAsRoot: boolean): WhyResult {
  const ready = vertices.filter((v) => v.pending === 0);
  const samples = new Set<Generator<WhyPath>>();
  let total = 0n;
  for (const node of ready) {
    if (node.root) node.count++;
    if (node.count && node.entry.name === target) {
      total += node.count;
      if (samples.size < MAX_PATHS) samples.add(pathsTo(node));
    }
    for (const child of node.children) {
      if (node.count) {
        child.count += node.count;
        child.parents.push(node);
      }
      if (--child.pending === 0) ready.push(child);
    }
  }

  const paths: WhyPath[] = [];
  while (samples.size && paths.length < MAX_PATHS) {
    for (const sample of samples) {
      const result = sample.next();
      if (result.done) samples.delete(sample);
      else paths.push(result.value);
      if (paths.length === MAX_PATHS) break;
    }
  }
  return { target, paths, totalPaths: total.toString(), truncated: total > paths.length, foundAsRoot };
}

export class WhyGraph {
  explain(graph: ResolvedGraph, target: PackageName, member?: string, allMembers = false): WhyResult {
    const members = graph.workspaces?.members;
    const vertices: Vertex[] = [];
    function vertex(kind: WhyEntry['kind'], id: string, item: PackageNode | LockShard): Vertex {
      const { name, version, git, local, registry } = item;
      const entry: WhyEntry = {
        name: name as PackageName,
        version: version as PackageVersion,
        kind,
        id,
        ...(local
          ? { source: members?.[name]?.path === local ? 'workspace' : 'local', local }
          : git
            ? { source: 'git', git: { commit: git.commit, ...(git.plain ? { plain: true } : {}) } }
            : { source: 'registry', registry }),
      };
      const node: Vertex = { entry, children: [], parents: [], pending: 0, root: false, count: 0n };
      vertices.push(node);
      return node;
    }

    // Plugins are unique by name. Shards with the same name and version can
    // have different origins, so key them by their resolved IDs throughout.
    const plugins = new Map<string, Vertex>();
    const shards = new Map<string, Vertex>();
    const resolved = graph.shardGraph;
    for (const item of graph.nodes.values()) plugins.set(item.name, vertex('plugin', item.name, item));
    for (const [id, item] of Object.entries(resolved?.shards ?? {})) shards.set(id, vertex('shard', id, item));

    function attach(parent: Vertex, child: Vertex) {
      parent.children.push(child);
      child.pending++;
    }
    for (const item of graph.nodes.values()) {
      const parent = plugins.get(item.name)!;
      for (const dep of item.dependencies.values()) attach(parent, plugins.get(dep.name)!);
      for (const id of Object.values(resolved?.owners[item.name] ?? {})) attach(parent, shards.get(id)!);
    }
    for (const [id, item] of Object.entries(resolved?.shards ?? {})) {
      for (const dep of Object.values(item.shards ?? {})) attach(shards.get(id)!, shards.get(dep)!);
    }

    let foundAsRoot = false;
    if (member === undefined && !allMembers) {
      for (const root of graph.roots) {
        plugins.get(root.name)!.root = true;
        if (root.name === target) foundAsRoot = true;
      }
      for (const id of Object.values(resolved?.rootShards ?? {})) {
        const root = shards.get(id)!;
        root.root = true;
        if (root.entry.name === target) foundAsRoot = true;
      }
    }
    // Members participate as roots, even when dormant. A member also
    // directly declared by the project contributes just one root path.
    for (const [name, item] of Object.entries(members ?? {})) {
      if (member !== undefined && name !== member) continue;
      const root = item.shardId ? shards.get(item.shardId) : plugins.get(name);
      if (root) root.root = true;
    }
    return explainPaths(vertices, target, foundAsRoot);
  }
}

import { authorizeDependency, type Manifest } from '@uapkg/package-manifest-schema';
import type { ResolvedGraph, PackageNode } from '#package-manifest/contracts/ManifestTypes.ts';

// Keep one link per active edge. Copying the full path into each suspended visit
// retains a quadratic number of names on a long chain.
export interface DependencyPath {
  readonly name: string;
  readonly parent?: DependencyPath;
  readonly experimental?: Manifest['experimental'];
}

export function pathNames(path: DependencyPath | undefined) {
  const names: string[] = [];
  for (let step = path; step; step = step.parent) names.push(step.name);
  return names.reverse();
}

/** Authorize the chosen graph without silently selecting an older version.
 * Keep a shortest path to each plugin for errors. Still authorize every incoming edge.
 */
export function authorizePluginGraph(manifest: Manifest, graph: ResolvedGraph, members: readonly string[]) {
  const paths = new Map<string, DependencyPath>();
  const root: DependencyPath = { name: manifest.name, experimental: manifest.experimental };
  const queue: PackageNode[] = [];
  function visit(parent: DependencyPath, child: PackageNode) {
    const path = { name: child.name, experimental: child.experimental, parent };
    authorizeDependency(parent, child, () => pathNames(path));
    if (paths.has(child.name)) return;
    paths.set(child.name, path);
    queue.push(child);
  }
  for (const child of graph.roots) visit(root, child);
  const names = new Set(members);
  for (const child of graph.nodes.values()) if (names.has(child.name)) visit(root, child);
  for (const node of queue) {
    for (const child of node.dependencies.values()) visit(paths.get(node.name)!, child);
  }
  return paths;
}

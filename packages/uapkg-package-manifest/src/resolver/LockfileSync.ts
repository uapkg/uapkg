import { experimentClaims } from '@uapkg/common-schema';
import { SOURCE_LOCKFILE_VERSION, WORKSPACE_LOCKFILE_VERSION } from '@uapkg/package-manifest-schema';
import type { LockDependency, Lockfile } from '@uapkg/package-manifest-schema';
import type { PackageNode, ResolvedGraph } from '#package-manifest/contracts/ManifestTypes.ts';

/**
 * Produces a `Lockfile` from a resolved dependency graph.
 */
export class LockfileSync {
  /** Build a lockfile from the resolved graph. */
  buildLockfile(graph: ResolvedGraph, previous?: Lockfile | null): Lockfile {
    const packages: Record<string, LockDependency> = {};

    for (const node of graph.nodes.values()) {
      const key = node.name;
      const shards = graph.shardGraph?.owners[key];
      packages[key] = { ...this.nodeToLockEntry(node), ...(shards ? { shards } : {}) };
    }

    return {
      ...experimentClaims(graph),
      lockfileVersion: graph.workspaces
        ? WORKSPACE_LOCKFILE_VERSION
        : graph.shardGraph || Object.values(packages).some((entry) => entry.local)
          ? SOURCE_LOCKFILE_VERSION
          : 1,
      ...(graph.workspaces ? { workspaces: graph.workspaces } : {}),
      ...(graph.shardGraph?.rootShards ? { rootShards: graph.shardGraph.rootShards } : {}),
      ...(graph.shardGraph?.shards ? { shards: graph.shardGraph.shards } : {}),
      ...(previous?.lifecycleRuntimes ? { lifecycleRuntimes: previous.lifecycleRuntimes } : {}),
      packages: packages as Lockfile['packages'],
    };
  }

  private nodeToLockEntry(node: PackageNode): LockDependency {
    const childDeps: Record<string, string> = {};
    for (const [name, child] of node.dependencies) {
      childDeps[name] = child.version;
    }

    return {
      ...experimentClaims(node),
      version: node.version,
      ...(node.override ? { override: node.override } : {}),
      ...(node.overrideInputs ? { overrideInputs: node.overrideInputs } : {}),
      registry: node.registry,
      integrity: node.integrity,
      ...(node.local ? { local: node.local } : {}),
      ...(node.gitTree !== undefined ? { gitTree: node.gitTree } : {}),
      ...(node.gitSelectors ? { gitSelectors: node.gitSelectors } : {}),
      ...(node.git !== undefined ? { git: node.git } : {}),
      dependencies: Object.keys(childDeps).length > 0 ? childDeps : undefined,
    } as LockDependency;
  }
}

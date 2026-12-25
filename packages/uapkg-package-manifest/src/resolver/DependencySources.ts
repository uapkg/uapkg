import type { PackageName } from '@uapkg/common-schema';
import type { Dependency, LockDependency } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import type { ResolverOptions } from '#package-manifest/contracts/ManifestTypes.ts';
import {
  acquireGitSource,
  type GitSource,
  type GitSourceSnapshot,
  type GitShardSnapshot,
} from '#package-manifest/git/GitSource.ts';
import { readRegistryPackage } from '#package-manifest/resolver/RegistryPackage.ts';
import type { LocalPackage } from '#package-manifest/resolver/LocalPackage.ts';

export function gitSelector(source: { branch?: string; commit?: string }) {
  return source.commit ? 'commit:' + source.commit.toLowerCase() : source.branch ? 'branch:' + source.branch : 'HEAD';
}

export function matchesPluginPin(
  entry: LockDependency | undefined,
  url: string,
  subdirectory: string | undefined,
  selector: string,
) {
  const git = entry?.git;
  return (
    !!git &&
    git.url === url &&
    git.subdirectory === subdirectory &&
    (!selector.startsWith('commit:') || selector === 'commit:' + git.commit.toLowerCase()) &&
    (entry.gitSelectors?.includes(selector) ??
      gitSelector({ branch: git.branch, commit: git.requestedCommit }) === selector)
  );
}

// Keep peer constraints separate even when the same plugin also appears in dependencies.
// Both root manifests and selected releases must contribute every requirement.
export function dependencyRequirements(owner: {
  dependencies?: Record<string, Dependency>;
  peerDependencies?: Record<string, Dependency>;
}) {
  return [
    ...Object.entries(owner.dependencies ?? {}).map(([name, dep]) => ({ name, dep, peer: false })),
    ...Object.entries(owner.peerDependencies ?? {}).map(([name, dep]) => ({ name, dep, peer: true })),
  ].sort((left, right) => left.name.localeCompare(right.name, 'en'));
}

/** One source lookup per solve. Classification and selection must see the same record or Git revision. */
export class DependencySources {
  private readonly records = new Map<string, ReturnType<typeof readRegistryPackage>>();
  private readonly snapshots = new Map<string, Promise<GitSourceSnapshot | GitShardSnapshot>>();
  readonly checkouts = new Map<string, LocalPackage>();
  constructor(
    private readonly core: RegistryCore,
    private readonly options: ResolverOptions,
  ) {}

  registry(registry: string, name: string) {
    const key = JSON.stringify([registry, name]);
    let record = this.records.get(key);
    if (!record) {
      record = readRegistryPackage(this.core, registry, name, this.options.prefetchedPackage);
      this.records.set(key, record);
    }
    return record;
  }

  git(request: GitSource, expectedIntegrity?: string) {
    const key = JSON.stringify([request.url, request.branch, request.commit, request.subdirectory, expectedIntegrity]);
    let snapshot = this.snapshots.get(key);
    if (!snapshot) {
      snapshot = acquireGitSource(request, { kind: 'auto', expectedIntegrity });
      this.snapshots.set(key, snapshot);
    }
    return snapshot;
  }

  async isShard(name: string, dep: Dependency, registry: string, localPlugin: boolean, parent?: string) {
    if (dep.local) return !localPlugin;
    if (localPlugin) return false;
    if (!dep.git) {
      const record = await this.registry(registry, name);
      // Leave missing records to the plugin solver, where an override or a different
      // parent version can still satisfy the requirement.
      return record.ok && record.value.kind === 'shard';
    }
    // Never probe a moving Git branch before checking a matching lock pin.
    const lock = this.options.previousLockfile;
    const id = parent
      ? lock?.packages[parent as PackageName]?.shards?.[name as PackageName]
      : lock?.rootShards?.[name as PackageName];
    const shard = id ? lock?.shards?.[id] : undefined;
    if (this.options.frozen && (shard?.overrideInputs || lock?.packages[name as PackageName]?.overrideInputs))
      return !!shard;
    const selector = gitSelector(dep);
    if (
      shard?.git?.url === dep.git &&
      shard.git.subdirectory === dep.subdirectory &&
      shard.gitSelectors?.includes(selector)
    )
      return true;
    if (matchesPluginPin(lock?.packages[name as PackageName], dep.git, dep.subdirectory, selector)) return false;
    if (this.options.frozen) throw new Error('Git declaration for ' + name + ' differs from uapkg.lock.');
    const source = await this.git({
      url: dep.git,
      branch: dep.branch,
      commit: dep.commit,
      subdirectory: dep.subdirectory,
    });
    return source.manifest?.kind === 'shard';
  }
}

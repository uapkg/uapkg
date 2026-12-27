import { sha256 } from '@uapkg/common';
import type { Diagnostic, Result } from '@uapkg/diagnostics';
import {
  createCircularDepDiagnostic,
  createDiagnostic,
  createPackageKindMismatchDiagnostic,
  createRegistryNameCollisionDiagnostic,
  createVersionConflictDiagnostic,
  createVersionNotFoundDiagnostic,
  fail,
} from '@uapkg/diagnostics';
import type { Dependency, LockDependency } from '@uapkg/package-manifest-schema';
import { DEFAULT_REGISTRY_ALIAS } from '@uapkg/common-schema';
import {
  exactDeclaredVersion,
  explicitMinimumVersion,
  releaseAgeEligible,
  SemverSelectionPolicy,
  type PackageRegistryManifest,
  type RegistryCore,
  type RegistryVersion,
} from '@uapkg/registry-core';
import semver from 'semver';
import { OverrideSelection } from '#package-manifest/resolver/OverrideSelection.ts';
import {
  frozenGitMismatch,
  frozenMismatch,
  gitLocation,
  gitVersionConflict,
} from '#package-manifest/resolver/DependencyDiagnostics.ts';
import type { LocalPackage } from '#package-manifest/resolver/LocalPackage.ts';
import {
  dependencyRequirements,
  DependencySources,
  gitSelector,
  matchesPluginPin,
} from '#package-manifest/resolver/DependencySources.ts';
import { catalogInputKey } from '#package-manifest/resolver/WorkspaceLock.ts';
import type { ResolverOptions } from '#package-manifest/contracts/ManifestTypes.ts';
import type { GitSourceSnapshot } from '#package-manifest/git/GitSource.ts';

export interface GitRequirement {
  readonly url: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly subdirectory?: string;
  readonly path?: string;
}

export interface Requirement {
  /** Declarations are classified before applying overrides or intersecting plugin ranges. */
  readonly declaration?: Dependency;
  readonly peer?: boolean;
  readonly shardOnly?: boolean;
  readonly name: string;
  /** Owning development root. Absent for project-scoped requirements. */
  readonly member?: string;
  readonly catalog?: string;
  readonly local?: boolean;
  readonly registry: string;
  readonly range: string;
  readonly root: string;
  readonly newTree: boolean;
  readonly direct: boolean;
  readonly parent?: string;
  readonly source?: GitRequirement;
  /** False when the declaration itself has no semver requirement. */
  readonly semver?: boolean;
  /** Keep the declaration for diagnostics even when a project override replaces it. */
  readonly selector?: string;
  readonly originalRange?: string;
  readonly input?: { key: string; version: string };
}

export interface PackageDemand {
  readonly selector?: string;
  readonly key: string;
  readonly name: string;
  readonly registry: string;
  readonly requirements: readonly Requirement[];
  readonly source?: GitRequirement;
}

export interface SearchSolution {
  readonly shardEdges: Map<string, Record<string, Dependency>>;
  readonly assignments: ReadonlyMap<string, string>;
  readonly demands: ReadonlyMap<string, PackageDemand>;
  readonly edges: ReadonlyMap<string, readonly string[]>;
}

interface SearchFailure {
  readonly diagnostics: readonly Diagnostic[];
  readonly involved: ReadonlySet<string>;
  /** This trial assignment was rejected, but the demand still has viable candidates. */
  readonly provisional?: boolean;
}
type SearchOutcome = { readonly solution: SearchSolution } | SearchFailure;

export function versionEntries(manifest: PackageRegistryManifest): Record<string, RegistryVersion> {
  return manifest.versions as Record<string, RegistryVersion>;
}

export function packageIdentity(registry: string, name: string, source?: GitRequirement): string {
  return JSON.stringify([
    registry,
    name,
    source ? [source.url, source.branch ?? null, source.commit ?? null, source.subdirectory ?? null] : null,
  ]);
}

/**
 * Chooses one published version of each package for the whole project. If two
 * packages depend on package `mesh`, they must both accept the same version of `mesh`.
 *
 * Project overrides replace matching requirements before the search intersects
 * the ranges. Original ranges are retained for warnings on the winning graph.
 *
 * After each choice, the search follows the dependencies of the selected releases
 * again to see which packages need each plugin. If the project turns off the
 * cooldown for new packages, a dependency introduced solely by a new add can
 * use a recent release. A dependency shared with an existing package still
 * follows the minimum release age policy.
 */
export class ResolutionSearch {
  private readonly policy = new SemverSelectionPolicy();
  private readonly manifests = new Map<string, Promise<Result<PackageRegistryManifest>>>();
  private readonly gitSnapshots = new Map<string, GitSourceSnapshot>();
  private readonly providers = new Map<string, Requirement>();
  private readonly previous = new Map<string, LockDependency>();
  private readonly potentialDependencies = new Map<string, ReadonlySet<string> | null>();
  private readonly candidateCache = new Map<string, readonly string[]>();
  private readonly targetedRoots: ReadonlySet<string>;
  private readonly baselineVersions = new Map<string, string>();
  private readonly multipleRootRanges = new Set<string>();
  private readonly catalogRefresh = new Set<string>();
  public rejectedForAge = false;
  public exploredStates = 0;
  public repairBudget = Number.POSITIVE_INFINITY;

  constructor(
    registryCore: RegistryCore,
    readonly roots: readonly Requirement[],
    private readonly options: ResolverOptions,
    private readonly minimumAgeMs: number,
    private readonly nowMs: number,
    readonly locals: ReadonlyMap<string, LocalPackage> = new Map(),
    private readonly overrides = new OverrideSelection(options.overrides),
    private readonly sources = new DependencySources(registryCore, options),
    private readonly project = 'The project',
  ) {
    for (const [name, entry] of Object.entries(options.previousLockfile?.packages ?? {})) {
      if (entry.local === locals.get(name)?.local) this.previous.set(packageIdentity(entry.registry, name), entry);
    }
    for (const root of roots) {
      if (!root.peer || root.source || root.local || root.declaration?.registry) this.providers.set(root.name, root);
    }
    this.targetedRoots = new Set(options.updateTargets);
    const seen = new Set<string>();
    const record = (name: string, member?: string, catalog?: string) => {
      const key = JSON.stringify([member, name]);
      if (seen.has(key)) this.multipleRootRanges.add(key);
      seen.add(key);
      if (catalog !== undefined && this.isUpdating({ name, member, root: name, direct: true }))
        this.catalogRefresh.add(catalogInputKey(catalog, name));
    };
    for (const item of roots) if (item.direct) record(item.name, item.member, item.catalog);
    for (const { manifest } of options.workspaces?.members ?? []) {
      for (const bucket of [manifest.dependencies, manifest.peerDependencies])
        for (const [name, dep] of Object.entries(bucket ?? {})) record(name, manifest.name, dep.catalog);
    }
  }

  async solve(ignoreAge: boolean, lockOnly = false, maximumCompatibleDowngrades = 0): Promise<SearchOutcome> {
    const failed = new Map<string, SearchFailure>();
    const search = async (assignments: ReadonlyMap<string, string>): Promise<SearchOutcome> => {
      this.exploredStates++;
      const closure = await this.closure(assignments);
      if ('diagnostics' in closure) return closure;
      const state = JSON.stringify(
        [...closure.demands.keys()].sort().map((key) => [key, assignments.get(key) ?? null]),
      );
      const remembered = failed.get(state);
      if (remembered) return remembered;
      const demands = [...closure.demands.values()].sort((left, right) => {
        return this.priority(left) - this.priority(right) || left.key.localeCompare(right.key, 'en');
      });
      let unresolved: { demand: PackageDemand; candidates: readonly string[] } | undefined;
      for (const demand of demands) {
        const manifest = await this.getManifest(demand);
        if (!manifest.ok) return { diagnostics: manifest.diagnostics, involved: this.parents(demand, closure.demands) };
        const candidates = this.candidates(demand, manifest.value, ignoreAge, lockOnly);
        const assigned = assignments.get(demand.key);
        if (candidates.length === 0 || (assigned !== undefined && !candidates.includes(assigned))) {
          const provisional = candidates.length > 0;
          const diagnostic = provisional
            ? createVersionConflictDiagnostic(
                demand.name,
                [assigned!, candidates[0]!],
                demand.registry,
                this.requirements(demand, closure.demands, assignments),
                assigned,
              )
            : this.conflict(demand, closure.demands, assignments, manifest.value);
          const failure = {
            diagnostics: [diagnostic],
            involved: this.parents(demand, closure.demands),
            provisional,
          };
          failed.set(state, failure);
          return failure;
        }
        if (assigned === undefined && !unresolved) unresolved = { demand, candidates };
      }
      if (!unresolved) {
        const downgraded: PackageDemand[] = [];
        for (const demand of demands) {
          const locked = this.previous.get(demand.key)?.version;
          const selected = assignments.get(demand.key)!;
          if (locked === undefined || !semver.lt(selected, locked)) continue;
          const manifest = await this.getManifest(demand);
          if (manifest.ok && Object.hasOwn(versionEntries(manifest.value), locked) && this.matches(demand, locked)) {
            downgraded.push(demand);
          }
        }
        if (downgraded.length > maximumCompatibleDowngrades) {
          // All version requirements can be met with these downgrades. Record how
          // many so the resolver can look for a solution that needs fewer.
          this.repairBudget = Math.min(this.repairBudget, downgraded.length);
          const involved = new Set<string>();
          for (const demand of downgraded) for (const key of this.parents(demand, closure.demands)) involved.add(key);
          const first = downgraded[0]!;
          return {
            diagnostics: [
              createVersionConflictDiagnostic(
                first.name,
                [assignments.get(first.key)!, this.previous.get(first.key)!.version],
                first.registry,
              ),
            ],
            involved,
          };
        }
        return {
          solution: { assignments, demands: closure.demands, edges: closure.edges, shardEdges: closure.shardEdges },
        };
      }
      let bestFailure: SearchFailure | undefined;
      const involved = new Set<string>();
      for (const version of unresolved.candidates) {
        const next = new Map(assignments);
        next.set(unresolved.demand.key, version);
        const outcome = await search(next);
        if ('solution' in outcome) return outcome;
        // A late dependency can rule out a preferred lock without ruling out
        // the package. Prefer the first actual blocker among explored branches.
        if (!bestFailure || (bestFailure.provisional && !outcome.provisional)) bestFailure = outcome;
        // If changing this package's version cannot affect the conflict, return
        // to the package choice that introduced it.
        if (
          !outcome.involved.has(unresolved.demand.key) &&
          !(await this.canAffect(unresolved.demand, outcome.involved))
        )
          return outcome;
        for (const key of outcome.involved) if (key !== unresolved.demand.key) involved.add(key);
      }
      for (const key of this.parents(unresolved.demand, closure.demands))
        if (key !== unresolved.demand.key) involved.add(key);
      // Every unresolved demand has at least one candidate. Preserve its best
      // explanation separately from the union of parents used for pruning.
      const failure = { ...bestFailure!, involved };
      failed.set(state, failure);
      return failure;
    };
    // Member source identities and versions are immutable during this solve.
    // Seed their assignments instead of branching through a single candidate
    // per workspace member on every backtracking attempt.
    const initial = new Map<string, string>();
    for (const [name, local] of this.locals)
      if (local.member) initial.set(packageIdentity(DEFAULT_REGISTRY_ALIAS, name), local.manifest.version);
    return search(initial);
  }

  async getManifest(
    demand: Pick<PackageDemand, 'key' | 'name' | 'registry' | 'source' | 'requirements'>,
  ): Promise<Result<PackageRegistryManifest>> {
    const existing = this.manifests.get(demand.key);
    if (existing) return existing;
    const local = this.locals.get(demand.name);
    if (local) {
      if (demand.source)
        return fail([
          createDiagnostic(
            'SOURCE_COLLISION',
            'error',
            'Cannot combine Git and local sources for ' + demand.name + '.',
            { packageName: demand.name, sources: [local.local, demand.source.url] },
          ),
        ]);
      const { manifest, integrity } = local;
      const entry = {
        meta: { publishedAt: 0 },
        private: true,
        releaseFiles: { package: { integrity: { hash: integrity, size: 0 } } },
        dependencies: manifest.dependencies,
        peerDependencies: manifest.peerDependencies,
        experimental: manifest.experimental,
      };
      const result: Result<PackageRegistryManifest> = {
        ok: true,
        value: { versions: { [manifest.version]: entry } } as unknown as PackageRegistryManifest,
        diagnostics: [],
      };
      this.manifests.set(demand.key, Promise.resolve(result));
      return result;
    }
    if (demand.source) {
      const result = this.gitManifest(demand);
      this.manifests.set(demand.key, result);
      return result;
    }
    const result = this.sources.registry(demand.registry, demand.name);
    this.manifests.set(demand.key, result);
    return result;
  }

  gitSnapshot(key: string): GitSourceSnapshot | undefined {
    return this.gitSnapshots.get(key);
  }

  private async gitManifest(
    demand: Pick<PackageDemand, 'key' | 'name' | 'registry' | 'source' | 'requirements'>,
  ): Promise<Result<PackageRegistryManifest>> {
    const source = demand.source!;
    const previous = this.previous.get(packageIdentity(demand.registry, demand.name));
    const old = previous?.git;
    const same = old && matchesPluginPin(previous, source.url, source.subdirectory, gitSelector(source));
    if (same && previous) this.previous.set(demand.key, previous);
    const updating = demand.requirements.some((item) => this.isUpdating(item));
    const useLock = same && (!updating || this.options.frozen);
    if (this.options.frozen && !useLock)
      return fail([frozenGitMismatch(demand.name, this.sources.lockedPlugin(demand.name), source, demand.registry)]);
    try {
      const snapshot = await this.sources.git(
        {
          url: source.url,
          branch: source.branch,
          subdirectory: source.subdirectory,
          commit: useLock ? old.commit : source.commit,
        },
        useLock ? previous!.integrity : undefined,
      );
      if (!('descriptorName' in snapshot)) return fail([createPackageKindMismatchDiagnostic(demand.name, 'shard')]);
      if (snapshot.manifest && snapshot.manifest.name !== demand.name)
        return fail([
          createDiagnostic(
            'GIT_PACKAGE_NAME_MISMATCH',
            'error',
            `Git source for "${demand.name}" declares "${snapshot.manifest.name}".`,
            { packageName: demand.name },
          ),
        ]);
      this.gitSnapshots.set(demand.key, snapshot);
      const version = snapshot.manifest?.version ?? '0.0.0';
      const entry = {
        meta: { publishedAt: 0 },
        private: false,
        releaseFiles: { package: { url: source.url, integrity: { hash: snapshot.integrity, size: 0 } } },
        dependencies: snapshot.manifest?.dependencies ?? {},
        peerDependencies: snapshot.manifest?.peerDependencies,
        experimental: snapshot.manifest?.experimental,
      };
      return {
        ok: true,
        value: { versions: { [version]: entry } } as unknown as PackageRegistryManifest,
        diagnostics: [],
      };
    } catch (error) {
      return fail([
        createDiagnostic(
          'GIT_SOURCE_FAILED',
          'error',
          `Could not acquire Git source for "${demand.name}": ${String(error)}`,
          { packageName: demand.name },
        ),
      ]);
    }
  }

  ageAllowed(demand: PackageDemand, version: string, entry: RegistryVersion): boolean {
    if (demand.source || this.locals.has(demand.name)) return true;
    if (this.options.ignoreReleaseAge || this.minimumAgeMs === 0 || this.options.frozen) return true;
    if (this.previous.get(demand.key)?.version === version) return true;
    if (this.requiredVersion(demand) === version) return true;
    if (
      demand.requirements.some(
        (requirement) =>
          (requirement.direct || requirement.selector) && exactDeclaredVersion(requirement.range) === version,
      )
    )
      return true;
    if (
      demand.requirements.some(
        (requirement) =>
          (requirement.direct || requirement.selector) && explicitMinimumVersion(requirement.range) === version,
      )
    )
      return true;
    if (
      this.options.applyReleaseAgeToNewPackages === false &&
      !this.previous.has(demand.key) &&
      demand.requirements.every((requirement) => requirement.newTree)
    )
      return true;
    return releaseAgeEligible(entry.meta.publishedAt, this.minimumAgeMs, this.nowMs);
  }

  async blockedReleases(demand: PackageDemand): Promise<readonly { version: string; publishedAt: number }[]> {
    const manifest = await this.getManifest(demand);
    if (!manifest.ok) return [];
    return this.candidates(demand, manifest.value, true, false)
      .filter(
        (version) =>
          this.matches(demand, version) && !this.ageAllowed(demand, version, versionEntries(manifest.value)[version]!),
      )
      .map((version) => ({ version, publishedAt: versionEntries(manifest.value)[version]!.meta.publishedAt }));
  }

  private requiredVersion(demand: PackageDemand): string | undefined {
    const versions = this.options.requiredVersions;
    if (!versions || !Object.hasOwn(versions, demand.name)) return;
    const version = versions[demand.name]!;
    // Respect the typed exact version within a compatible override range. A
    // conflicting project override wins over both the manifest and CLI range.
    if (
      demand.requirements.some((item) => item.direct) &&
      demand.requirements.every((item) => !item.selector || (!item.source && this.policy.matches(version, item.range)))
    )
      return version;
  }

  private matchesRequirement(requirement: Requirement, version: string): boolean {
    if (requirement.semver === false) return true;
    const exact = exactDeclaredVersion(requirement.range);
    return exact === undefined ? this.policy.matches(version, requirement.range) : version === exact;
  }

  private matches(demand: PackageDemand, version: string): boolean {
    if (
      demand.source &&
      !this.gitSnapshots.get(demand.key)?.manifest &&
      (this.requiredVersion(demand) !== undefined ||
        demand.requirements.some((r) => r.semver !== false || r.originalRange))
    )
      return false;
    const required = this.requiredVersion(demand);
    return (
      (required === undefined || version === required) &&
      demand.requirements.every((requirement) => this.matchesRequirement(requirement, version))
    );
  }

  private candidates(
    demand: PackageDemand,
    manifest: PackageRegistryManifest,
    ignoreAge: boolean,
    lockOnly: boolean,
  ): readonly string[] {
    const requirements = [
      ...new Set(
        demand.requirements.map((requirement) =>
          JSON.stringify([
            requirement.range,
            requirement.root,
            requirement.member,
            requirement.catalog,
            requirement.newTree,
            requirement.direct,
            requirement.selector,
            requirement.semver,
            requirement.originalRange,
          ]),
        ),
      ),
    ].sort();
    const key = JSON.stringify([demand.key, requirements, ignoreAge, lockOnly]);
    const cached = this.candidateCache.get(key);
    if (cached) return cached;
    const candidates = this.computeCandidates(demand, manifest, ignoreAge, lockOnly);
    this.candidateCache.set(key, candidates);
    return candidates;
  }

  private computeCandidates(
    demand: PackageDemand,
    manifest: PackageRegistryManifest,
    ignoreAge: boolean,
    lockOnly: boolean,
  ): string[] {
    if (manifest.kind === 'shard') return [];
    const locked = this.previous.get(demand.key)?.version;
    const ranges = demand.requirements.map((requirement) => requirement.range);
    const matches = (version: string): boolean => this.matches(demand, version);
    if (this.locals.has(demand.name)) {
      const version = this.locals.get(demand.name)!.manifest.version;
      return matches(version) && (!(this.options.frozen || lockOnly) || version === locked) ? [version] : [];
    }
    if (this.options.frozen || lockOnly)
      return locked !== undefined && Object.hasOwn(versionEntries(manifest), locked) && matches(locked) ? [locked] : [];
    let candidates = this.policy.rankCandidates(Object.keys(manifest.versions), ranges, locked).filter(matches);
    const compatibleLock = locked !== undefined && candidates.includes(locked);
    // Try older versions last. A package selected later may require an older
    // version even though the locked version fits the ranges seen so far.
    if (compatibleLock)
      candidates = [
        ...candidates.filter((version) => !semver.lt(version, locked)),
        ...candidates.filter((version) => semver.lt(version, locked)),
      ];
    if (!ignoreAge) {
      candidates = candidates.filter((version) => {
        const eligible = this.ageAllowed(demand, version, versionEntries(manifest)[version]!);
        if (!eligible) this.rejectedForAge = true;
        return eligible;
      });
    }
    const updating = demand.requirements.some((item) => this.isUpdating(item));
    if (compatibleLock && !updating) candidates = [locked, ...candidates.filter((version) => version !== locked)];
    return candidates;
  }

  private isUpdating(item: Pick<Requirement, 'name' | 'root' | 'direct' | 'member' | 'catalog'>): boolean {
    if (item.catalog !== undefined) return this.catalogRefresh.has(catalogInputKey(item.catalog, item.name));
    return (
      this.options.updateTargets !== undefined &&
      !this.options.frozen &&
      (this.options.allMembers ? !!item.member : this.options.member === item.member) &&
      (this.options.updateTargets.length === 0 || this.targetedRoots.has(item.root)) &&
      (item.direct || !!this.options.recursive || this.options.updateTargets.length === 0)
    );
  }

  /** Resolve selectors against the original candidate, never the replacement.
   * Retain that input across installs even when the replacement satisfies the
   * original range or the registry has gained another matching release. */
  private async applyOverride(item: Requirement): Promise<Requirement | SearchFailure> {
    const { name } = item;
    const key = packageIdentity(item.registry, name, item.source);
    let input: Requirement['input'];
    if (this.overrides.hasSelectors(name)) {
      // A bare add changes the root declaration from * to a caret after selection.
      // Other buckets may contribute distinct ranges, so keep those inputs separate.
      const catalog = item.catalog === undefined ? undefined : catalogInputKey(item.catalog, name);
      const direct = item.direct && !item.source && !this.multipleRootRanges.has(JSON.stringify([item.member, name]));
      const owner = direct ? (item.member ? 'plugin:' + item.member : 'root') : undefined;
      const signature =
        (!item.source && (catalog ?? owner)) ||
        sha256(JSON.stringify([key, item.range, item.root, catalog ?? item.parent]));
      const cacheKey = JSON.stringify([key, signature, this.isUpdating(item)]);
      const prior = this.sources.lockedPlugin(name);
      const locked = !this.isUpdating(item) && prior?.overrideInputs?.[signature];
      let version =
        this.baselineVersions.get(cacheKey) ??
        (locked && (item.source || this.policy.matches(locked, item.range)) ? locked : undefined);
      if (!version) {
        const base = { ...item, key, requirements: [item] };
        const manifest = await this.getManifest(base);
        const involved = new Set([key, ...(item.parent ? [item.parent] : [])]);
        if (!manifest.ok) return { diagnostics: manifest.diagnostics, involved };
        if (manifest.value.kind === 'shard')
          return { diagnostics: [createPackageKindMismatchDiagnostic(name, 'shard')], involved };
        version = this.candidates(base, manifest.value, false, false)[0];
        if (version) this.baselineVersions.set(cacheKey, version);
      }
      if (version) input = { key: signature, version };
    }
    const rule = this.overrides.select(name, input?.version);
    if (!rule) return item;
    const { selector, value } = rule;
    if (value.linkOnly) return selector === name ? item : { ...item, selector, input };
    return {
      ...item,
      selector,
      input,
      originalRange: item.semver === false ? undefined : item.range,
      range: value.version,
      registry: value.git
        ? (this.options.gitDefaultRegistry ?? DEFAULT_REGISTRY_ALIAS)
        : (value.registry ?? item.registry),
      source: value.git
        ? {
            url: value.git,
            branch: value.branch,
            commit: value.commit,
            subdirectory: value.subdirectory,
            path: value.path ?? item.source?.path,
          }
        : undefined,
      semver: !value.git,
    };
  }

  /** A bare peer supplies a range. Only the host chooses a different provider.
   * Keep the requesting edge, range and provenance for diagnostics and backtracking. */
  private bindPeer(item: Requirement): Requirement {
    if (!item.peer || item.source || item.local || item.declaration?.registry) return item;
    const provider = this.providers.get(item.name);
    if (!provider) return item;
    return {
      ...item,
      registry: provider.registry,
      source: provider.source,
      local: provider.local,
      declaration: provider.declaration ?? item.declaration,
    };
  }

  private async closure(assignments: ReadonlyMap<string, string>): Promise<
    | {
        shardEdges: Map<string, Record<string, Dependency>>;
        demands: ReadonlyMap<string, PackageDemand>;
        edges: ReadonlyMap<string, readonly string[]>;
      }
    | SearchFailure
  > {
    const demands = new Map<string, PackageDemand>();
    const requirements = new Map<string, Map<string, Requirement>>();
    const edges = new Map<string, Set<string>>();
    const expanded = new Set<string>();
    const shardEdges = new Map<string, Record<string, Dependency>>();
    const gitProviders = new Map<string, string>();
    const queue = [...this.roots];
    for (let index = 0; index < queue.length; index++) {
      const item = this.bindPeer(queue[index]!);
      // Plain ranges never silently acquire a workspace source. A plugin
      // cannot have a registry and a workspace provider in the same project.
      const local = this.locals.get(item.name);
      if (item.declaration) {
        const dep = item.declaration;
        const parent = item.parent ? demands.get(item.parent) : undefined;
        const involved = () => (parent ? this.parents(parent, demands) : new Set<string>());
        let shard: boolean;
        try {
          // An unconditional source replacement can be used without access to the original.
          const override = this.overrides.hasSelectors(item.name) ? undefined : this.overrides.select(item.name)?.value;
          const source = override && !override.linkOnly && !dep.local ? override : dep;
          const kind = await this.sources.isShard(
            item.name,
            source,
            source.registry ?? item.registry,
            !!local,
            parent?.name,
          );
          if (typeof kind !== 'boolean') return { diagnostics: [kind], involved: involved() };
          shard = kind;
        } catch (error) {
          return {
            diagnostics: [
              createDiagnostic(
                'GIT_SOURCE_FAILED',
                'error',
                'Could not acquire Git source for "' + item.name + '": ' + String(error),
                { packageName: item.name },
              ),
            ],
            involved: involved(),
          };
        }
        if (!shard && item.shardOnly)
          return { diagnostics: [createPackageKindMismatchDiagnostic(item.name, 'plugin')], involved: involved() };
        if (shard && item.peer)
          return { diagnostics: [createPackageKindMismatchDiagnostic(item.name, 'shard')], involved: involved() };
        if ((shard && dep.path) || (!shard && dep.alias)) {
          const reason = shard
            ? 'Shards have no install path. Use a project override for ' + item.name + '.'
            : 'C++ aliases are only available for shards. Remove alias from ' + item.name + '.';
          return {
            diagnostics: [createDiagnostic('SOURCE_RESOLUTION_FAILED', 'error', reason, { reason })],
            involved: involved(),
          };
        }
        if (shard) {
          const owner = item.parent ?? '';
          const edges = shardEdges.get(owner) ?? Object.create(null);
          edges[item.name] = dep;
          shardEdges.set(owner, edges);
          continue;
        }
      }
      if (local?.member && !item.local) {
        const parent = item.parent && demands.get(item.parent);
        const involved = new Set(parent ? this.parents(parent, demands) : []);
        return {
          diagnostics: [
            createDiagnostic(
              'SOURCE_COLLISION',
              'error',
              'Package "' +
                item.name +
                '" is provided by the workspace but ' +
                (parent ? parent.name : 'the project') +
                ' requests a different source. Use "workspace:*" for the member or change the workspace configuration.',
              { packageName: item.name, sources: [local.local, item.source?.url ?? item.registry] },
            ),
          ],
          involved,
        };
      }
      const requirement =
        this.overrides.has(item.name) && !this.locals.has(item.name) ? await this.applyOverride(item) : item;
      if ('diagnostics' in requirement) return requirement;
      const { registry, source } = requirement;
      let key = packageIdentity(registry, requirement.name, source);
      // Compare immutable snapshots before sharing a node. Keep each selector on its
      // incoming edge so frozen installs can reuse pins and updates can detect divergence.
      if (source) {
        const repo = JSON.stringify([registry, requirement.name, source.url, source.subdirectory]);
        const otherKey = gitProviders.get(repo);
        if (!otherKey) gitProviders.set(repo, key);
        else if (otherKey !== key) {
          const other = demands.get(otherKey)!;
          const current = { key, registry, name: requirement.name, source, requirements: [requirement] };
          for (const candidate of [other, current]) {
            const manifest = await this.getManifest(candidate);
            if (!manifest.ok) return { diagnostics: manifest.diagnostics, involved: this.parents(candidate, demands) };
          }
          const first = this.gitSnapshot(otherKey)!;
          const next = this.gitSnapshot(key)!;
          if (first.commit === next.commit && first.integrity === next.integrity) key = otherKey;
        }
      }
      const contribution = JSON.stringify([
        requirement.root,
        requirement.member,
        requirement.parent,
        requirement.range,
        requirement.direct,
        requirement.newTree,
        requirement.semver,
        requirement.originalRange,
        requirement.selector,
        requirement.input?.key,
        source && gitSelector(source),
      ]);
      const incoming = requirements.get(key) ?? new Map<string, Requirement>();
      if (incoming.has(contribution)) continue;
      incoming.set(contribution, requirement);
      requirements.set(key, incoming);
      const prior = demands.get(key);
      const previousSelector = prior?.selector ?? item.name;
      const nextSelector = requirement.selector ?? item.name;
      if (prior && previousSelector !== nextSelector) {
        const first = this.options.overrides?.[previousSelector];
        const second = this.options.overrides?.[nextSelector];
        if (first?.path !== second?.path || first?.link !== second?.link) {
          return {
            diagnostics: [
              createDiagnostic(
                'SOURCE_COLLISION',
                'error',
                `Selectors "${previousSelector}" and "${nextSelector}" require different links or destinations for the same plugin.`,
                { packageName: requirement.name, sources: [previousSelector, nextSelector] },
              ),
            ],
            involved: new Set([
              key,
              ...[...incoming.values()].flatMap((entry) => (entry.parent ? [entry.parent] : [])),
            ]),
          };
        }
      }
      const demand = {
        key,
        selector: prior?.selector ?? requirement.selector,
        name: requirement.name,
        registry,
        source: prior?.source ?? source,
        requirements: [...incoming.values()],
      };
      demands.set(key, demand);
      if (requirement.parent) {
        const children = edges.get(requirement.parent) ?? new Set<string>();
        children.add(key);
        edges.set(requirement.parent, children);
      }
      const version = assignments.get(key);
      if (!version) continue;
      const newTree = requirement.newTree && !this.previous.has(key);
      const expansion = local?.member ? key : JSON.stringify([key, requirement.root, requirement.member, newTree]);
      if (expanded.has(expansion)) continue;
      expanded.add(expansion);
      const manifest = await this.getManifest(demand);
      if (!manifest.ok) return { diagnostics: manifest.diagnostics, involved: this.parents(demand, demands) };
      const entry = versionEntries(manifest.value)[version];
      if (!entry)
        return {
          diagnostics: [this.conflict(demand, demands, assignments, manifest.value)],
          involved: this.parents(demand, demands),
        };
      const member = local?.member ? demand.name : requirement.member;
      for (const { name, dep, peer } of dependencyRequirements(entry)) {
        queue.push({
          name,
          declaration: dep,
          peer,
          registry:
            dep.registry ?? (local?.member && dep.git ? this.options.gitDefaultRegistry : undefined) ?? registry,
          range: dep.version,
          catalog: local?.member && 'catalog' in dep && typeof dep.catalog === 'string' ? dep.catalog : undefined,
          ...('local' in dep && dep.local ? { semver: false, local: true } : {}),
          ...(dep.git
            ? {
                source: { url: dep.git, branch: dep.branch, commit: dep.commit, subdirectory: dep.subdirectory },
                semver: false,
              }
            : {}),
          root: local?.member ? name : requirement.root,
          member,
          newTree: local?.member ? this.options.member === member && !!this.options.newRoots?.includes(name) : newTree,
          direct: !!local?.member,
          parent: key,
        });
      }
    }
    const registries = new Map<string, Set<string>>();
    for (const demand of demands.values()) {
      const aliases = registries.get(demand.name) ?? new Set<string>();
      aliases.add(
        demand.source
          ? `git:${demand.source.url}${demand.source.subdirectory ? '#' + demand.source.subdirectory : ''}${demand.source.branch ? '@' + demand.source.branch : ''}${demand.source.commit ? '@' + demand.source.commit : ''} (registry context ${demand.registry})`
          : `registry:${demand.registry}`,
      );
      registries.set(demand.name, aliases);
      if (aliases.size > 1) {
        const involved = new Set<string>();
        for (const other of demands.values())
          if (other.name === demand.name) {
            for (const key of this.parents(other, demands)) involved.add(key);
          }
        const trace = (entry: PackageDemand, seen = new Set<string>()): string => {
          if (seen.has(entry.key)) return entry.name;
          const parent = entry.requirements.find((item) => item.parent)?.parent;
          const ancestor = parent && demands.get(parent);
          if (!ancestor) return entry.name;
          return `${trace(ancestor, new Set([...seen, entry.key]))} → ${entry.name}`;
        };
        const chains = [...demands.values()]
          .filter((entry) => entry.name === demand.name)
          .map(
            (entry) => `${trace(entry)} (${entry.source ? `git:${entry.source.url}` : `registry:${entry.registry}`})`,
          )
          .sort();
        return {
          diagnostics: [
            demand.source || [...aliases].some((alias) => alias.startsWith('git:'))
              ? createDiagnostic(
                  'SOURCE_COLLISION',
                  'error',
                  `Package "${demand.name}" is required from multiple sources: ${[...aliases].sort().join(', ')}. Dependency chains: ${chains.join('; ')}.`,
                  { packageName: demand.name, sources: [...aliases].sort() },
                  'Choose one source with a project override.',
                )
              : createRegistryNameCollisionDiagnostic(
                  demand.name,
                  [...aliases].map((alias) => alias.slice('registry:'.length)).sort(),
                ),
          ],
          involved,
        };
      }
    }
    const complete = new Set<string>();
    const visit = (key: string, stack: readonly string[]): readonly string[] | undefined => {
      const index = stack.indexOf(key);
      if (index !== -1) return [...stack.slice(index), key];
      if (complete.has(key)) return undefined;
      for (const child of edges.get(key) ?? []) {
        const cycle = visit(child, [...stack, key]);
        if (cycle) return cycle;
      }
      complete.add(key);
      return undefined;
    };
    for (const key of demands.keys()) {
      const cycle = visit(key, []);
      if (cycle) {
        const involved = new Set<string>();
        for (const key of cycle)
          for (const ancestor of this.parents(demands.get(key)!, demands)) involved.add(ancestor);
        return {
          diagnostics: [createCircularDepDiagnostic(cycle.map((identity) => demands.get(identity)!.name))],
          involved,
        };
      }
    }
    return { demands, shardEdges, edges: new Map([...edges].map(([key, children]) => [key, [...children].sort()])) };
  }

  private priority(demand: PackageDemand): number {
    const targeted = demand.requirements.some((requirement) => this.targetedRoots.has(requirement.root));
    const directTarget = demand.requirements.some(
      (requirement) => requirement.direct && this.targetedRoots.has(requirement.root),
    );
    if (directTarget) return 0;
    if (targeted && (this.options.recursive || this.options.updateTargets?.length === 0)) return 1;
    return demand.requirements.some((item) => item.direct) ? 2 : 3;
  }

  private parents(demand: PackageDemand, demands: ReadonlyMap<string, PackageDemand>): ReadonlySet<string> {
    const involved = new Set<string>();
    const queue = [demand.key];
    for (let index = 0; index < queue.length; index++) {
      const key = queue[index]!;
      if (involved.has(key)) continue;
      involved.add(key);
      for (const requirement of demands.get(key)?.requirements ?? []) {
        if (requirement.parent !== undefined) queue.push(requirement.parent);
      }
    }
    return involved;
  }

  private async canAffect(demand: PackageDemand, involved: ReadonlySet<string>): Promise<boolean> {
    // A different release can introduce a dependency involved in the conflict.
    // Check the cached dependencies of every release before skipping alternatives.
    // If any registry metadata is missing, keep trying versions.
    let potential = this.potentialDependencies.get(demand.key);
    if (potential === undefined) {
      const reachable = new Set<string>();
      const queue: Pick<PackageDemand, 'key' | 'name' | 'registry'>[] = [demand];
      let unknown = false;
      for (let index = 0; index < queue.length; index++) {
        const current = queue[index]!;
        if (reachable.has(current.key)) continue;
        reachable.add(current.key);
        const cached = this.manifests.get(current.key);
        if (!cached) {
          unknown = true;
          break;
        }
        const manifest = await cached;
        if (!manifest.ok) {
          unknown = true;
          break;
        }
        for (const entry of Object.values(versionEntries(manifest.value))) {
          for (const { name, dep } of dependencyRequirements(entry)) {
            const registry = dep.registry ?? current.registry;
            queue.push({ key: packageIdentity(registry, name), registry, name });
          }
        }
      }
      potential = unknown ? null : reachable;
      this.potentialDependencies.set(demand.key, potential);
    }
    if (potential === null) return true;
    const names = new Set([...involved].map((key) => (JSON.parse(key) as [string, string])[1]));
    return [...potential].some((key) => involved.has(key) || names.has((JSON.parse(key) as [string, string])[1]));
  }

  private requirements(
    demand: PackageDemand,
    demands: ReadonlyMap<string, PackageDemand>,
    assignments: ReadonlyMap<string, string>,
  ) {
    const seen = new Set<string>();
    const origins = [];
    for (const item of demand.requirements) {
      const parent = item.parent && demands.get(item.parent);
      const consumer = parent ? `${parent.name}@${assignments.get(parent.key)}` : this.project;
      const requirement = {
        consumer,
        range: item.range,
        ...(item.peer && { peer: true }),
        ...(item.selector && { override: item.selector }),
      };
      // The same edge can be reached through more than one root.
      const key = JSON.stringify(requirement);
      if (seen.has(key)) continue;
      seen.add(key);
      origins.push(requirement);
    }
    const required = this.requiredVersion(demand);
    if (required && !origins.some((item) => item.range === required)) {
      origins.push({ consumer: 'The command', range: required });
    }
    return origins;
  }

  private conflict(
    demand: PackageDemand,
    demands: ReadonlyMap<string, PackageDemand>,
    assignments: ReadonlyMap<string, string>,
    manifest: PackageRegistryManifest,
  ): Diagnostic {
    if (manifest.kind === 'shard') return createPackageKindMismatchDiagnostic(demand.name, manifest.kind);
    const local = this.locals.get(demand.name);
    const git = this.gitSnapshots.get(demand.key);
    if (local || git) {
      const version = local?.manifest.version ?? git?.manifest?.version;
      const unmet = demand.requirements.filter((item) =>
        version === undefined ? item.semver !== false || item.originalRange : !this.matchesRequirement(item, version),
      );
      const rangeOf = (item: Requirement) => (version === undefined ? (item.originalRange ?? item.range) : item.range);
      const ranges = new Set(unmet.map(rangeOf));
      const required = this.requiredVersion(demand);
      if (required && required !== version) ranges.add(required);
      if (ranges.size && git && demand.source) {
        const peers = new Map<string, string>();
        for (const item of unmet) {
          const parent = item.peer && item.parent && demands.get(item.parent);
          if (parent) peers.set(parent.name, rangeOf(item));
        }
        return gitVersionConflict(
          demand.name,
          demand.source,
          git,
          [...ranges],
          [...peers].map(([consumer, range]) => ({ consumer, range })),
        );
      }
      if (ranges.size && local) {
        return createDiagnostic(
          'LOCAL_VERSION_CONFLICT',
          'error',
          `Local package "${demand.name}" at "${local.local}" has version ${version}, which does not satisfy ${[...ranges].join(' and ')}.`,
          { packageName: demand.name, path: local.local, version: local.manifest.version, ranges: [...ranges] },
          'Use a compatible checkout or update the dependency requirements.',
        );
      }
      if (this.options.frozen && local) {
        const previous = this.sources.lockedPlugin(demand.name);
        return frozenMismatch(
          demand.name,
          previous,
          { kind: 'local', path: local.local, version: local.manifest.version },
          previous?.local === local.local ? 'version' : 'source',
        );
      }
      if (this.options.frozen && git && demand.source) {
        return frozenMismatch(
          demand.name,
          this.sources.lockedPlugin(demand.name),
          { kind: 'git', ...gitLocation(demand.source), commit: git.commit, version },
          'version',
        );
      }
    }
    const requirements = this.requirements(demand, demands, assignments);
    const ranges = [...new Set(requirements.map((requirement) => requirement.range))];
    const versions = Object.keys(manifest.versions);
    if (this.options.frozen && !local && !demand.source && versions.some((v) => this.matches(demand, v))) {
      const previous = this.sources.lockedPlugin(demand.name);
      return frozenMismatch(
        demand.name,
        previous,
        { kind: 'registry', registry: demand.registry, ranges },
        previous?.local || previous?.git || previous?.registry !== demand.registry ? 'source' : 'version',
      );
    }
    if (ranges.length > 1 && versions.length > 0) {
      const matches = ranges.map((range) => {
        const exact = exactDeclaredVersion(range);
        if (exact !== undefined) return versions.includes(exact) ? exact : undefined;
        return this.policy.rankCandidates(versions, [range])[0];
      });
      if (matches.every((match) => match !== undefined) && new Set(matches).size > 1) {
        return createVersionConflictDiagnostic(demand.name, [...new Set(matches)], demand.registry, requirements);
      }
    }
    return createVersionNotFoundDiagnostic(demand.name, ranges.join(' & '), demand.registry, versions);
  }
}

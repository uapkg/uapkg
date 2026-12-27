import {
  dependencyRequirements,
  DependencySources,
  gitSelector,
} from '#package-manifest/resolver/DependencySources.ts';
import { authorizePluginGraph } from '#package-manifest/resolver/ExperimentalDependencies.ts';
import { DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE, parseReleaseAgeMilliseconds } from '@uapkg/common';
import { experimentClaims, DEFAULT_REGISTRY_ALIAS } from '@uapkg/common-schema';
import {
  createDiagnostic,
  createReleaseAgeBlockedDiagnostic,
  fail,
  ok,
  type Diagnostic,
  type Result,
} from '@uapkg/diagnostics';
import {
  ExperimentError,
  experimentWarnings,
  ignoredSettingsWarnings,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import { releaseAgeRemainingSeconds, SemverSelectionPolicy, type RegistryCore } from '@uapkg/registry-core';
import semver from 'semver';
import type {
  HeldBackRelease,
  PackageNode,
  ResolvedGraph,
  ResolverOptions,
} from '#package-manifest/contracts/ManifestTypes.ts';
import { overrideWarning, OverrideSelection } from '#package-manifest/resolver/OverrideSelection.ts';
import { localPlugins } from '#package-manifest/resolver/LocalPackage.ts';
import { isWorkspace, prepareWorkspace } from '#package-manifest/workspaces/Workspace.ts';
import { workspaceLock } from '#package-manifest/resolver/WorkspaceLock.ts';
import { resolveShards, ShardResolutionError } from '#package-manifest/resolver/ShardResolver.ts';
import {
  ResolutionSearch,
  versionEntries,
  type PackageDemand,
  type Requirement,
  type SearchSolution,
} from '#package-manifest/resolver/ResolutionSearch.ts';

export class Resolver {
  constructor(private readonly registryCore: RegistryCore) {}

  async resolve(manifest: Manifest, supplied: ResolverOptions = {}): Promise<Result<ResolvedGraph>> {
    try {
      const context =
        supplied.workspaces ??
        (await prepareWorkspace(supplied.workspace ?? process.cwd(), manifest, supplied.previousLockfile));
      const workspaces = isWorkspace(context.original) ? context : undefined;
      manifest = context.manifest;
      const options = {
        ...supplied,
        workspace: context.root,
        workspaces,
        overrides: supplied.overrides ?? (manifest.kind === 'project' ? manifest.overrides : undefined),
      };
      const overrides = new OverrideSelection(options.overrides);
      const sources = new DependencySources(this.registryCore, options);
      const graph = await this.resolvePlugins(manifest, options, overrides, sources);
      const diagnostics = [...(supplied.workspaces ? [] : context.diagnostics), ...graph.diagnostics];
      if (!graph.ok) return fail(diagnostics);
      const pluginPaths = authorizePluginGraph(
        manifest,
        graph.value,
        workspaces?.members.map((m) => m.manifest.name) ?? [],
      );
      const shardGraph = await resolveShards(
        sources,
        manifest,
        graph.value,
        options,
        overrides,
        diagnostics,
        pluginPaths,
      );
      const result = { ...graph.value, ...experimentClaims(manifest), ...(shardGraph ? { shardGraph } : {}) };
      diagnostics.push(
        ...experimentWarnings(manifest, [...result.nodes.values(), ...Object.values(shardGraph?.shards ?? {})]),
        ...ignoredSettingsWarnings(manifest),
      );
      return ok(workspaces ? { ...result, workspaces: workspaceLock(workspaces, result) } : result, diagnostics);
    } catch (error) {
      if (error instanceof ShardResolutionError || error instanceof ExperimentError) return fail([error.diagnostic]);
      const reason = error instanceof Error ? error.message : String(error);
      return fail([createDiagnostic('SOURCE_RESOLUTION_FAILED', 'error', reason, { reason })]);
    }
  }

  private async resolvePlugins(
    manifest: Manifest,
    options: ResolverOptions,
    overrides: OverrideSelection,
    sources: DependencySources,
  ): Promise<Result<ResolvedGraph>> {
    const locals = await localPlugins(
      options.workspace ?? process.cwd(),
      manifest,
      options.workspaces,
      sources.checkouts,
    );
    for (const [name, local] of locals)
      if (overrides.select(name, local.manifest.version))
        throw new Error('Local plugin "' + name + '" cannot also have a project override.');
    const minimumReleaseAge = options.minimumReleaseAge ?? DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE;
    const minimumAgeMs = parseReleaseAgeMilliseconds(minimumReleaseAge);
    const nowMs = options.nowMs ?? Date.now();
    if (minimumAgeMs === undefined) {
      const reason = `Cannot resolve package versions. The value ${JSON.stringify(minimumReleaseAge)} is invalid for "packages.resolution.minimumReleaseAge".`;
      return fail([
        createDiagnostic(
          'PARSE_ERROR',
          'error',
          reason,
          { reason },
          'Use a duration such as "3d" or "12h", or set it to "0" to disable the cooldown.',
        ),
      ]);
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      const reason =
        'Cannot resolve package versions because UAPKG could not determine the current time to check release ages.';
      return fail([
        createDiagnostic('PARSE_ERROR', 'error', reason, { reason }, 'Check the system date and time, then try again.'),
      ]);
    }
    // Overrides only act on declared edges. A selector alone cannot introduce a
    // plugin root, since its name may refer to a transitive shard instead.
    const roots: Requirement[] = dependencyRequirements(manifest).map(({ name, dep, peer }) => {
      const source = dep.git ? dep : undefined;
      return {
        name,
        declaration: dep,
        shardOnly: manifest.kind === 'shard',
        peer,
        registry: dep.registry ?? (source ? options.gitDefaultRegistry : undefined) ?? DEFAULT_REGISTRY_ALIAS,
        range: dep.version,
        catalog: dep.catalog,
        ...(dep.local ? { semver: false, local: true } : {}),
        ...(source?.git
          ? {
              source: {
                url: source.git,
                branch: source.branch,
                commit: source.commit,
                subdirectory: source.subdirectory,
                path: manifest.kind === 'project' ? source.path : undefined,
              },
              semver: false,
            }
          : {}),
        root: name,
        newTree: options.newRoots?.includes(name) ?? false,
        direct: true,
      };
    });
    // Resolve dormant plugin members too. These synthetic anchors must never be
    // treated as direct project declarations by lifecycle or reporting code.
    for (const [name, local] of locals) {
      if (!local.member) continue;
      roots.push({
        name,
        registry: DEFAULT_REGISTRY_ALIAS,
        range: local.manifest.version,
        root: name,
        direct: false,
        newTree: false,
        local: true,
        semver: false,
      });
    }
    const search = new ResolutionSearch(
      this.registryCore,
      roots,
      options,
      minimumAgeMs,
      nowMs,
      locals,
      overrides,
      sources,
      manifest.name,
    );
    if (
      options.previousLockfile &&
      options.updateTargets === undefined &&
      !options.frozen &&
      !options.newRoots?.length
    ) {
      const reusable = await search.solve(false, true);
      if ('solution' in reusable) return this.buildGraph(search, reusable.solution, [], manifest.name);
    }
    let strict = await search.solve(false);
    // Try again without the cooldown to see which releases would actually work
    // with the project's other packages. Only those can be reported as held back.
    let unrestricted = search.rejectedForAge ? await search.solve(true) : strict;
    if (
      !('solution' in strict) &&
      !('solution' in unrestricted) &&
      !options.frozen &&
      Number.isFinite(search.repairBudget)
    ) {
      // Find the fewest locked packages that must be downgraded to satisfy all
      // dependencies with the cooldown disabled. Use the same limit when the
      // cooldown is enabled so a recent release cannot cause an extra downgrade.
      let lower = 1;
      let upper = search.repairBudget;
      let witness: { budget: number; outcome: Awaited<ReturnType<ResolutionSearch['solve']>> } | undefined;
      while (lower < upper) {
        const budget = Math.floor((lower + upper) / 2);
        const outcome = await search.solve(true, false, budget);
        if ('solution' in outcome) {
          upper = budget;
          witness = { budget, outcome };
        } else lower = budget + 1;
      }
      unrestricted = witness?.budget === lower ? witness.outcome : await search.solve(true, false, lower);
      strict = await search.solve(false, false, lower);
    }
    if (!('solution' in strict)) {
      if (!('solution' in unrestricted)) return fail(unrestricted.diagnostics);
      const blocked = await this.blocked(search, unrestricted.solution);
      if (blocked.length === 0) return fail(strict.diagnostics);
      const diagnostics = await Promise.all(
        blocked.map(async ({ demand }) =>
          createReleaseAgeBlockedDiagnostic(
            {
              packageName: demand.name,
              registry: demand.registry,
              ranges: [...new Set(demand.requirements.map((requirement) => requirement.range))],
              minimumReleaseAge,
              candidates: await search.blockedReleases(demand),
              overrideCommand: options.overrideCommand ?? 'uapkg install --min-release-age=0',
            },
            minimumAgeMs / 1000,
          ),
        ),
      );
      return fail(diagnostics);
    }
    const heldBack =
      'solution' in unrestricted
        ? await this.heldBack(
            search,
            strict.solution,
            unrestricted.solution,
            minimumAgeMs,
            nowMs,
            options.updateTargets,
          )
        : [];
    return this.buildGraph(search, strict.solution, heldBack, manifest.name);
  }

  private async blocked(
    search: ResolutionSearch,
    solution: SearchSolution,
  ): Promise<
    {
      demand: PackageDemand;
      version: string;
      publishedAt: number;
    }[]
  > {
    const blocked: { demand: PackageDemand; version: string; publishedAt: number }[] = [];
    for (const demand of [...solution.demands.values()].sort((left, right) =>
      left.key.localeCompare(right.key, 'en'),
    )) {
      const manifest = await search.getManifest(demand);
      if (!manifest.ok) continue;
      const version = solution.assignments.get(demand.key)!;
      const entry = versionEntries(manifest.value)[version]!;
      if (!search.ageAllowed(demand, version, entry))
        blocked.push({ demand, version, publishedAt: entry.meta.publishedAt });
    }
    return blocked;
  }

  private async heldBack(
    search: ResolutionSearch,
    selected: SearchSolution,
    unrestricted: SearchSolution,
    minimumAgeMs: number,
    nowMs: number,
    targets?: readonly string[],
  ): Promise<HeldBackRelease[]> {
    const rows = new Map<string, HeldBackRelease>();
    const policy = new SemverSelectionPolicy();
    const scope = targets?.length ? new Set<string>() : undefined;
    if (scope) {
      for (const solution of [selected, unrestricted]) {
        const queue = [...solution.demands.values()]
          .filter((demand) => demand.requirements.some((item) => item.direct && targets!.includes(item.root)))
          .map((demand) => demand.key);
        const visited = new Set<string>();
        for (let index = 0; index < queue.length; index++) {
          const key = queue[index]!;
          if (visited.has(key)) continue;
          visited.add(key);
          scope.add(key);
          queue.push(...(solution.edges.get(key) ?? []));
        }
      }
    }
    for (const blocked of await this.blocked(search, unrestricted)) {
      const currentDemand = selected.demands.get(blocked.demand.key);
      const direct =
        currentDemand &&
        currentDemand.requirements.every((requirement) => policy.matches(blocked.version, requirement.range)) &&
        semver.gt(blocked.version, selected.assignments.get(blocked.demand.key)!)
          ? blocked.demand.key
          : undefined;
      const affected = new Set<string>();
      if (direct) affected.add(direct);
      else {
        const visited = new Set<string>();
        const queue = [blocked.demand.key];
        for (let index = 0; index < queue.length; index++) {
          const key = queue[index]!;
          if (visited.has(key)) continue;
          visited.add(key);
          for (const [parent, children] of [...unrestricted.edges].sort(([left], [right]) =>
            left.localeCompare(right, 'en'),
          )) {
            if (!children.includes(key)) continue;
            if (
              selected.assignments.has(parent) &&
              semver.gt(unrestricted.assignments.get(parent)!, selected.assignments.get(parent)!)
            ) {
              affected.add(parent);
              continue;
            }
            queue.push(parent);
          }
        }
      }
      const eligibleInSeconds = releaseAgeRemainingSeconds(blocked.publishedAt, minimumAgeMs, nowMs);
      for (const identity of affected) {
        if (scope && !scope.has(identity)) continue;
        const demand = selected.demands.get(identity)!;
        if ((rows.get(identity)?.eligibleInSeconds ?? -1) >= eligibleInSeconds) continue;
        rows.set(identity, {
          name: demand.name,
          registry: demand.registry,
          selectedVersion: selected.assignments.get(identity)!,
          blockedVersion: unrestricted.assignments.get(identity)!,
          ...(identity === blocked.demand.key
            ? {}
            : { blockedDependency: { name: blocked.demand.name, version: blocked.version } }),
          publishedAt: blocked.publishedAt,
          eligibleInSeconds,
        });
      }
    }
    return [...rows.values()].sort(
      (left, right) => left.name.localeCompare(right.name, 'en') || left.registry.localeCompare(right.registry, 'en'),
    );
  }

  private async buildGraph(
    search: ResolutionSearch,
    solution: SearchSolution,
    heldBack: readonly HeldBackRelease[],
    project: string,
  ): Promise<Result<ResolvedGraph>> {
    const identities = new Map<string, PackageNode>();
    const nodes = new Map<string, PackageNode>();
    const diagnostics: Diagnostic[] = [];
    for (const demand of [...solution.demands.values()].sort((left, right) =>
      left.key.localeCompare(right.key, 'en'),
    )) {
      const manifest = await search.getManifest(demand);
      if (!manifest.ok) return manifest;
      diagnostics.push(...manifest.diagnostics);
      const version = solution.assignments.get(demand.key)!;
      const entry = versionEntries(manifest.value)[version]!;
      const snapshot = search.gitSnapshot(demand.key);
      const inputs: Record<string, string> = {};
      const warned = new Set<string>();
      for (const requirement of demand.requirements) {
        if (requirement.input) inputs[requirement.input.key] = requirement.input.version;
        if (!requirement.selector || !requirement.originalRange) continue;
        const parent = requirement.parent && solution.demands.get(requirement.parent);
        const consumer = parent ? `${parent.name}@${solution.assignments.get(parent.key)}` : project;
        const key = JSON.stringify([requirement.selector, consumer, requirement.originalRange]);
        if (warned.has(key)) continue;
        warned.add(key);
        const warning = overrideWarning(
          demand.name,
          version,
          requirement.selector,
          consumer,
          requirement.originalRange,
        );
        if (warning) diagnostics.push(warning);
      }
      const selectors = new Set(demand.requirements.flatMap((item) => (item.source ? [gitSelector(item.source)] : [])));
      const node: PackageNode = {
        ...(selectors.size > 1 ? { gitSelectors: [...selectors].sort() } : {}),
        ...(demand.selector ? { override: demand.selector } : {}),
        ...(Object.keys(inputs).length ? { overrideInputs: inputs } : {}),
        name: demand.name,
        version,
        registry: demand.registry,
        integrity: entry.releaseFiles.package.integrity.hash,
        ...(search.locals.has(demand.name) ? { local: search.locals.get(demand.name)!.local } : {}),
        ...experimentClaims(entry),
        ...(solution.shardEdges.has(demand.key) ? { shards: solution.shardEdges.get(demand.key) } : {}),
        ...(entry.gitTree === undefined ? {} : { gitTree: entry.gitTree }),
        ...(demand.source && snapshot
          ? {
              git: {
                url: demand.source.url,
                ...(demand.source.branch ? { branch: demand.source.branch } : {}),
                ...(demand.source.subdirectory ? { subdirectory: demand.source.subdirectory } : {}),
                commit: snapshot.commit,
                ...(demand.source.commit ? { requestedCommit: demand.source.commit } : {}),
                ...(!snapshot.manifest ? { plain: true } : {}),
                descriptor: snapshot.descriptorName,
                ...(demand.source.path ? { path: demand.source.path } : {}),
              } as PackageNode['git'],
            }
          : {}),
        dependencies: new Map(),
      };
      identities.set(demand.key, node);
      nodes.set(demand.key + '@' + version, node);
    }
    for (const [parent, children] of solution.edges) {
      const node = identities.get(parent)!;
      const dependencies = node.dependencies as Map<string, PackageNode>;
      for (const child of children) dependencies.set(identities.get(child)!.name, identities.get(child)!);
    }
    const roots = [...solution.demands.values()]
      .filter((demand) => demand.requirements.some((item) => item.direct && !item.parent))
      .map((demand) => identities.get(demand.key)!);
    return ok({ nodes, roots, heldBack, rootShardDependencies: solution.shardEdges.get('') }, diagnostics);
  }
}

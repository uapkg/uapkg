import { pathNames, type DependencyPath } from '#package-manifest/resolver/ExperimentalDependencies.ts';
import { resolve } from 'node:path';
import { DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE, parseReleaseAgeMilliseconds, sha256 } from '@uapkg/common';
import { experimentClaims, PackageNameSchema, DEFAULT_REGISTRY_ALIAS, VersionRangeSchema } from '@uapkg/common-schema';
import {
  createPackageKindMismatchDiagnostic,
  type Diagnostic,
  type PackageKindMismatchDiagnostic,
} from '@uapkg/diagnostics';
import {
  authorizeDependency,
  ignoredSettingsWarnings,
  LockShardSchema,
  type LockShard,
  type Dependency,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import {
  exactDeclaredVersion,
  explicitMinimumVersion,
  releaseAgeEligible,
  SemverSelectionPolicy,
  type RegistryVersion,
} from '@uapkg/registry-core';
import type { ResolvedGraph, ResolverOptions } from '#package-manifest/contracts/ManifestTypes.ts';
import { checkShardNamespaces, shardAliases } from '#package-manifest/core/ShardNamespaces.ts';
import { readLocalPackage } from '#package-manifest/resolver/LocalPackage.ts';
import { type OverrideSelection, overrideWarning } from '#package-manifest/resolver/OverrideSelection.ts';
import type { DependencySources } from '#package-manifest/resolver/DependencySources.ts';
import { frozenMismatch, type PinDiagnostic } from '#package-manifest/resolver/DependencyDiagnostics.ts';
import { catalogInputKey } from '#package-manifest/resolver/WorkspaceLock.ts';

interface Source {
  entry: LockShard;
  children?: Record<string, Dependency>;
}

type Edges = Record<string, string>;

export class ShardResolutionError extends Error {
  constructor(readonly diagnostic: PackageKindMismatchDiagnostic | PinDiagnostic) {
    super(diagnostic.message);
  }
}

/** Resolve each edge independently. The locked identity includes provenance, not the path through the graph. */
export async function resolveShards(
  sources: DependencySources,
  manifest: Manifest,
  graph: ResolvedGraph,
  options: ResolverOptions,
  overrides: OverrideSelection,
  diagnostics: Diagnostic[],
  pluginPaths: ReadonlyMap<string, DependencyPath>,
): Promise<ResolvedGraph['shardGraph']> {
  const workspace = options.workspace ?? process.cwd();
  const previous = options.previousLockfile;
  const shards: Record<string, LockShard> = {};
  const owners: Record<string, Edges> = Object.create(null);
  const versions = new Map<string, Record<string, RegistryVersion>>();
  const policy = new SemverSelectionPolicy();
  const minimumAge = parseReleaseAgeMilliseconds(options.minimumReleaseAge ?? DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE)!;
  const now = options.nowMs ?? Date.now();
  const refreshAll = options.updateTargets?.length === 0;
  const targets = options.updateTargets;
  const active = new Set<string>();
  const members = options.workspaces?.members ?? [];
  const memberByPath = new Map(members.map((member) => [member.path, member.manifest.name]));
  // Validate a shared checkout once per solve, even when many members use it.
  const checkouts = sources.checkouts;
  const gitSelectors = new Map<string, Set<string>>();
  const selectedOwner = (owner: string) => (options.allMembers ? owner !== '' : owner === (options.member ?? ''));
  const catalogSources = new Map<string, Source>();
  const catalogRefresh = new Set<string>();
  // A targeted edit is allowed to refresh a shared catalog pin. Compute its
  // scope before traversing, so the first consumer cannot dictate the result.
  for (const owner of [manifest, ...members.map((member) => member.manifest)]) {
    if (!selectedOwner(owner === manifest ? '' : owner.name)) continue;
    for (const [name, dep] of Object.entries(owner.dependencies ?? {}))
      if (dep.catalog !== undefined && (refreshAll || targets?.includes(name)))
        catalogRefresh.add(catalogInputKey(dep.catalog, name));
  }

  async function select(
    chain: DependencyPath,
    dep: Dependency,
    directory: string | undefined,
    registry: string,
    prior: LockShard | undefined,
    update: boolean,
    direct: boolean,
  ): Promise<Source> {
    const { name } = chain;
    if (dep.local) {
      if (!directory) throw new Error('Remote packages cannot select local shard sources.');
      const path = resolve(directory, dep.local);
      const key = JSON.stringify([name, path]);
      let local = checkouts.get(key);
      if (!local) {
        local = await readLocalPackage(workspace, path, name, 'shard', options.workspaces);
        checkouts.set(key, local);
      }
      diagnostics.push(...ignoredSettingsWarnings(local.manifest));
      return {
        entry: LockShardSchema.parse({
          name,
          ...experimentClaims(local.manifest),
          version: local.manifest.version,
          registry,
          local: local.local,
          integrity: local.integrity,
        }),
        children: local.manifest.dependencies,
      };
    }
    if (dep.git) {
      const old = prior?.git;
      // A branch and an explicit revision may resolve to the same physical source.
      const selector = dep.commit ? 'commit:' + dep.commit.toLowerCase() : dep.branch ? 'branch:' + dep.branch : 'HEAD';
      const pin =
        old &&
        old.url === dep.git &&
        old.subdirectory === dep.subdirectory &&
        prior?.gitSelectors?.includes(selector) &&
        (!dep.commit || old.commit.toLowerCase() === dep.commit.toLowerCase()) &&
        !update
          ? old
          : undefined;
      if (options.frozen && !pin) throw new Error('Git declaration differs from uapkg.lock.');
      // Reuse verification only for identical requests in this solve. Each edge
      // still checks its own selector, lock pin and declared package name.
      const request = {
        url: dep.git,
        branch: dep.branch,
        commit: pin?.commit ?? dep.commit,
        subdirectory: dep.subdirectory,
      };
      const expectedIntegrity = pin ? prior?.integrity : undefined;
      const snapshot = await sources.git(request, expectedIntegrity);
      if ('descriptorName' in snapshot)
        throw new ShardResolutionError(createPackageKindMismatchDiagnostic(name, 'plugin', pathNames(chain)));
      diagnostics.push(...ignoredSettingsWarnings(snapshot.manifest));
      if (snapshot.manifest.name !== name)
        throw new Error('Git package declares ' + snapshot.manifest.name + ' instead of ' + name + '.');
      return {
        entry: LockShardSchema.parse({
          name,
          ...experimentClaims(snapshot.manifest),
          version: snapshot.manifest.version,
          registry,
          integrity: snapshot.integrity,
          gitSelectors: [selector],
          git: {
            url: dep.git,
            commit: snapshot.commit,
            ...(dep.subdirectory ? { subdirectory: dep.subdirectory } : {}),
          },
        }),
        children: snapshot.manifest.dependencies,
      };
    }
    const key = JSON.stringify([registry, name]);
    let releases = versions.get(key);
    if (!releases) {
      const record = await sources.registry(registry, name);
      if (!record.ok) throw new Error(record.diagnostics.map((d) => d.message).join('\n'));
      if (record.value.kind !== 'shard')
        throw new ShardResolutionError(createPackageKindMismatchDiagnostic(name, 'plugin', pathNames(chain)));
      releases = record.value.versions;
      versions.set(key, releases);
    }
    const pin = prior && !prior.local && !prior.git && prior.registry === registry ? prior : undefined;
    const candidates = policy.rankCandidates(Object.keys(releases), [dep.version], pin?.version);
    const locked = pin && candidates.includes(pin.version) ? pin.version : undefined;
    // In frozen mode a different matching release cannot replace this edge's
    // pin. Leave missing registry versions and integrity errors to the source checks.
    if (options.frozen && !locked && candidates.length && (!pin || !policy.matches(pin.version, dep.version))) {
      const issue = frozenMismatch(
        name,
        prior,
        { kind: 'registry', registry, ranges: [dep.version] },
        pin ? 'version' : 'source',
      );
      throw new ShardResolutionError({
        ...issue,
        message: issue.message + ' Requested through ' + pathNames(chain).join(' -> ') + '.',
      });
    }
    const version =
      (!update && locked) ||
      (!options.frozen &&
        candidates.find(
          (v) =>
            options.ignoreReleaseAge ||
            v === locked ||
            (direct && (v === exactDeclaredVersion(dep.version) || v === explicitMinimumVersion(dep.version))) ||
            (!pin && options.applyReleaseAgeToNewPackages === false && options.newRoots?.includes(name)) ||
            releaseAgeEligible(releases[v]!.meta.publishedAt, minimumAge, now),
        ));
    if (!version)
      throw new Error(
        'No eligible shard release matches ' +
          dep.version +
          ' in ' +
          registry +
          '. Check the minimum release age and lockfile.',
      );
    const release = releases[version]!;
    const integrity = release.releaseFiles.package.integrity.hash;
    if (pin?.version === version && (pin.integrity !== integrity || pin.gitTree !== release.gitTree))
      throw new Error('Registry integrity changed for ' + name + '@' + version + '.');
    return {
      entry: LockShardSchema.parse({
        name,
        version,
        registry,
        integrity,
        ...experimentClaims(release),
        ...(release.gitTree ? { gitTree: release.gitTree } : {}),
      }),
      children: release.dependencies,
    };
  }

  // Store the original selection on each incoming edge. Two ranges can converge on
  // one physical shard, and must still match their respective rules on a frozen install.
  async function selectEdge(
    chain: DependencyPath,
    owner: string,
    dep: Dependency,
    directory: string | undefined,
    inherited: string,
    prior: LockShard | undefined,
    update: boolean,
    direct: boolean,
  ): Promise<Source> {
    const { name } = chain;
    const registry = dep.registry ?? inherited;
    const original = () => select(chain, dep, directory, registry, prior, update, direct);
    if (!overrides.has(name)) return original();

    let base: Source | undefined;
    let version: LockShard['version'] | undefined;
    let inputKey: string | undefined;
    if (overrides.hasSelectors(name)) {
      inputKey = dep.git ? sha256(JSON.stringify([owner, dep.git, dep.subdirectory, dep.branch, dep.commit])) : owner;
      const locked = !update && prior?.overrideInputs?.[inputKey];
      if (locked && (dep.git || policy.matches(locked, dep.version))) {
        version = locked;
      } else {
        base = await original();
        version = base.entry.version;
      }
    }
    const rule = overrides.select(name, version);
    if (!rule) return base ?? original();
    if (dep.local) throw new Error('A local shard cannot also have a project override. Change its local declaration.');
    const { selector, value } = rule;
    // As with plugins, keep an exact CLI request when it satisfies the replacement range.
    const exact = direct && targets?.includes(name) ? options.requiredVersions?.[name] : undefined;
    const replacement =
      exact && !value.git && policy.matches(exact, value.version)
        ? { ...value, version: VersionRangeSchema.parse(exact) }
        : value;
    const selected = value.linkOnly
      ? (base ?? (await original()))
      : await select(
          chain,
          replacement,
          undefined,
          value.git ? (options.gitDefaultRegistry ?? DEFAULT_REGISTRY_ALIAS) : (value.registry ?? registry),
          prior,
          update,
          true,
        );
    if (!dep.git && !value.linkOnly) {
      const warning = overrideWarning(
        name,
        selected.entry.version,
        selector,
        pathNames(chain.parent).join(' -> '),
        dep.version,
      );
      if (warning) diagnostics.push(warning);
    }
    if (selector !== name || !value.linkOnly) selected.entry.override = selector;
    if (inputKey && version) selected.entry.overrideInputs = { [inputKey]: version };
    if (value.path) selected.entry.path = value.path;
    return selected;
  }

  async function visit(
    declarations: Record<string, Dependency> | undefined,
    directory: string | undefined,
    inherited: string,
    priorEdges: Edges | undefined,
    parent: DependencyPath,
    owner: string,
    refresh: boolean,
    directOwner?: string,
  ): Promise<Edges | undefined> {
    if (!declarations || !Object.keys(declarations).length) return;
    checkShardNamespaces(parent.name, Object.keys(declarations), shardAliases(declarations));
    const edges: Edges = {};
    // Visit recursively updated roots first, so a shared node cannot be frozen by a different consumer.
    const direct = directOwner !== undefined;
    const selected = direct && selectedOwner(directOwner);
    const targeted = (name: string) => (selected && targets?.includes(name) ? 1 : 0);
    for (const [name, dep] of Object.entries(declarations).sort(
      ([a], [b]) => targeted(b) - targeted(a) || a.localeCompare(b, 'en'),
    )) {
      const catalog = dep.catalog === undefined ? undefined : catalogInputKey(dep.catalog, name);
      const priorPin =
        dep.catalog === undefined
          ? undefined
          : previous?.workspaces?.catalogs[dep.catalog || 'default']?.[name]?.shardId;
      const prior = previous?.shards?.[priorPin ?? priorEdges?.[name] ?? ''];
      const update =
        !options.frozen &&
        (catalog !== undefined
          ? catalogRefresh.has(catalog)
          : refresh || (selected && (refreshAll || targets?.includes(name) === true)));
      const chain = { name, parent };
      let source: Source;
      try {
        const cached = catalog === undefined ? undefined : catalogSources.get(catalog);
        source =
          cached ?? (await selectEdge(chain, catalog ?? owner, dep, directory, inherited, prior, update, direct));
        if (catalog !== undefined && !cached) catalogSources.set(catalog, source);
      } catch (error) {
        if (error instanceof ShardResolutionError) throw error;
        throw new Error(
          'Cannot resolve shard ' +
            pathNames(chain).join(' -> ') +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      const { entry, children } = source;
      authorizeDependency(parent, entry, () => pathNames(chain));
      const id = sha256(
        JSON.stringify([
          name,
          entry.registry,
          entry.local,
          entry.git?.url,
          entry.git?.subdirectory,
          entry.git?.commit,
          entry.version,
          entry.integrity,
        ]),
      );
      if (active.has(id)) throw new Error('Circular shard dependency: ' + pathNames(chain).join(' -> '));
      edges[name] = id;
      const existing = shards[id];
      if (existing) {
        const link = (item: LockShard) => options.overrides?.[item.override ?? item.name]?.link;
        if (existing.path !== entry.path || link(existing) !== link(entry))
          throw new Error('Conflicting paths or links for the same resolved shard ' + name + '@' + entry.version + '.');
        if (entry.overrideInputs) Object.assign((existing.overrideInputs ??= {}), entry.overrideInputs);
        if (entry.override && (!existing.override || entry.override < existing.override))
          existing.override = entry.override;
        if (entry.gitSelectors) {
          const selectors = gitSelectors.get(id) ?? new Set(existing.gitSelectors);
          for (const selector of entry.gitSelectors) selectors.add(selector);
          gitSelectors.set(id, selectors);
        }
        continue;
      }
      active.add(id);
      const shardOwner = entry.local ? memberByPath.get(entry.local) : undefined;
      const nested = await visit(
        children,
        entry.local ? resolve(workspace, entry.local) : undefined,
        entry.registry,
        previous?.shards?.[id]?.shards ?? prior?.shards,
        { ...chain, experimental: entry.experimental },
        'shard:' + id,
        shardOwner === undefined
          ? update && (refreshAll || !!options.recursive)
          : selectedOwner(shardOwner) && refreshAll,
        shardOwner,
      );
      active.delete(id);
      shards[id] = nested ? { ...entry, shards: nested } : entry;
    }
    return edges;
  }
  const plugins = [...graph.nodes.values()];
  // Apply the same development-root boundaries as the plugin solver. A
  // registry dependency of a dormant member belongs to that member's update
  // scope, even though it is installed in the project's managed directory.
  const refreshPlugins = new Set<string>();
  if (refreshAll) {
    const queue = selectedOwner('') ? [...graph.roots] : [];
    for (const plugin of plugins)
      if (plugin.local && memberByPath.has(plugin.local) && selectedOwner(plugin.name)) queue.push(plugin);
    for (const plugin of queue) {
      if (refreshPlugins.has(plugin.name)) continue;
      const owner = plugin.local ? memberByPath.get(plugin.local) : undefined;
      if (owner !== undefined && !selectedOwner(owner)) continue;
      refreshPlugins.add(plugin.name);
      queue.push(...plugin.dependencies.values());
    }
  }
  const updatePlugin = (name: string) =>
    refreshPlugins.has(name) || !!(options.recursive && options.updateTargets?.includes(name));
  async function visitPlugin(plugin: (typeof plugins)[number]) {
    const owner = plugin.local ? memberByPath.get(plugin.local) : undefined;
    const edges = await visit(
      plugin.shards,
      plugin.local ? resolve(workspace, plugin.local) : undefined,
      plugin.registry,
      previous?.packages[PackageNameSchema.parse(plugin.name)]?.shards,
      pluginPaths.get(plugin.name)!,
      'plugin:' + plugin.name,
      updatePlugin(plugin.name),
      owner,
    );
    if (edges) owners[plugin.name] = edges;
  }
  for (const plugin of plugins) if (updatePlugin(plugin.name)) await visitPlugin(plugin);
  const rootShards = await visit(
    graph.rootShardDependencies,
    workspace,
    DEFAULT_REGISTRY_ALIAS,
    previous?.rootShards,
    { name: manifest.name, experimental: manifest.experimental },
    'root',
    refreshAll && selectedOwner(''),
    '',
  );
  for (const plugin of plugins) if (!updatePlugin(plugin.name)) await visitPlugin(plugin);
  // Workspace shard roots stay independent of the game module's public facade.
  const memberIds: Edges = {};
  for (const member of members) {
    if (member.manifest.kind !== 'shard') continue;
    const { name, version } = member.manifest;
    const previousId = previous?.workspaces?.members[name]?.shardId;
    const edges = await visit(
      { [name]: { version: VersionRangeSchema.parse(version), local: member.path } },
      workspace,
      DEFAULT_REGISTRY_ALIAS,
      previousId ? { [name]: previousId } : undefined,
      { name: manifest.name, experimental: manifest.experimental },
      'workspace',
      false,
    );
    memberIds[name] = edges![name]!;
  }
  // Several selectors can resolve to the same commit. Sort their union once per identity.
  for (const [id, selectors] of gitSelectors) shards[id]!.gitSelectors = [...selectors].sort();
  return Object.keys(shards).length
    ? { shards, owners, ...(rootShards ? { rootShards } : {}), ...(Object.keys(memberIds).length ? { memberIds } : {}) }
    : undefined;
}

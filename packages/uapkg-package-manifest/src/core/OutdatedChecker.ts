import type { PackageName, PackageVersion, RegistryName } from '@uapkg/common-schema';
import { DEFAULT_REGISTRY_ALIAS } from '@uapkg/common-schema';
import { createPackageKindMismatchDiagnostic, DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import { resolverOverrides, type Lockfile, type Manifest } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import { SemverSelectionPolicy } from '@uapkg/registry-core';
import { OverrideSelection } from '#package-manifest/resolver/OverrideSelection.ts';
import { catalogInputKey } from '#package-manifest/resolver/WorkspaceLock.ts';
import type { WorkspaceContext } from '#package-manifest/workspaces/Workspace.ts';

/**
 * Classification for a package in the `outdated` table.
 */
export type OutdatedStatus =
  | 'up-to-date' //  current === wanted === latest
  | 'outdated-range' //  current < wanted (wanted is newer within declared range)
  | 'outdated-latest' //  wanted === current but a newer version exists outside range
  | 'pinned'; //  the manifest pins this dep via `overrides`

/**
 * One row in the `uapkg outdated` report.
 */
export interface OutdatedEntry {
  readonly member?: string;
  readonly name: PackageName;
  readonly kind?: 'shard';
  readonly current: PackageVersion;
  readonly wanted: PackageVersion;
  readonly latest: PackageVersion;
  readonly registry: RegistryName;
  readonly status: OutdatedStatus;
}

/**
 * Compute per-dependency outdated information.
 *
 * - `wanted`  is the best version that satisfies the manifest's declared range.
 * - `latest`  is the absolute highest version in the registry, honoring the
 *             npm-style prerelease rules from {@link SemverSelectionPolicy}.
 */
export class OutdatedChecker {
  private readonly policy = new SemverSelectionPolicy();

  constructor(private readonly registryCore: RegistryCore) {}

  async check(
    project: Manifest,
    lockfile: Lockfile,
    context?: WorkspaceContext,
    member?: string,
    allMembers = false,
  ): Promise<Result<OutdatedEntry[]>> {
    const bag = new DiagnosticBag();
    const rows: OutdatedEntry[] = [];
    const overrides = project.kind === 'project' ? (resolverOverrides(project.overrides) ?? {}) : {};
    let selection: OverrideSelection;
    try {
      selection = new OverrideSelection(project.kind === 'project' ? project.overrides : undefined);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      bag.addError('SOURCE_RESOLUTION_FAILED', reason, { reason });
      return bag.toFailure();
    }
    const owners =
      member || allMembers
        ? (context?.members ?? [])
            .filter((owner) => !member || owner.manifest.name === member)
            .map((owner) => owner.manifest)
        : [project];
    for (const manifest of owners) {
      const isMember = manifest !== project;
      const entry = isMember ? lockfile.workspaces?.members[manifest.name] : undefined;
      const declared = { ...manifest.peerDependencies, ...manifest.dependencies };
      const roots = [
        ...Object.entries(declared)
          .filter(([name]) => !Object.hasOwn((isMember ? entry?.shards : lockfile.rootShards) ?? {}, name))
          .map(([name, decl]) => ({
            name,
            locked: Object.hasOwn(lockfile.packages, name) ? lockfile.packages[name as PackageName] : undefined,
            decl,
            shard: false,
          })),
        ...Object.entries((isMember ? entry?.shards : lockfile.rootShards) ?? {}).map(([name, id]) => ({
          name,
          locked: lockfile.shards?.[id],
          decl: declared[name],
          shard: true,
        })),
      ];
      for (const { name, locked, decl, shard } of roots) {
        if (!decl || !locked || locked.local || decl.local || locked.git) continue;
        // A shared node can record another consumer's selector. Match only the root's
        // original input. Git and multi-bucket declarations use hashed keys instead.
        const multiple =
          !shard &&
          [manifest.dependencies, manifest.peerDependencies].filter((bucket) => bucket && Object.hasOwn(bucket, name))
            .length > 1;
        const owner =
          decl.catalog !== undefined
            ? catalogInputKey(decl.catalog, name)
            : entry?.shardId
              ? 'shard:' + entry.shardId
              : isMember
                ? 'plugin:' + manifest.name
                : 'root';
        const selector =
          decl.git || multiple
            ? (locked.override ?? name)
            : selection.select(name, locked.overrideInputs?.[owner])?.selector;
        const override = selector && Object.hasOwn(overrides, selector) ? overrides[selector] : undefined;
        const effective = override ?? decl;
        if (effective.git) continue;

        // Follow the same source and range used by the resolver for both package kinds.
        const declaredRegistry = effective.registry ?? (override ? locked.registry : DEFAULT_REGISTRY_ALIAS);
        const registryResult = this.registryCore.getOrCreateRegistry(declaredRegistry);
        if (!registryResult.ok) {
          bag.mergeArray(registryResult.diagnostics);
          continue;
        }
        const registry = registryResult.value;
        const pkgResult = await registry.getPackageManifest(name, declaredRegistry);
        if (!pkgResult.ok) {
          bag.mergeArray(pkgResult.diagnostics);
          continue;
        }
        const kind = pkgResult.value.kind ?? 'plugin';
        if ((kind === 'shard') !== shard) {
          bag.add(createPackageKindMismatchDiagnostic(name, kind));
          continue;
        }
        const available = Object.keys(pkgResult.value.versions) as PackageVersion[];

        const wanted =
          this.policy.selectBest(available, effective.version, locked.version) ?? (locked.version as PackageVersion);
        const latest =
          this.policy.selectBest(available, '*' as unknown as import('@uapkg/common-schema').VersionRange, undefined) ??
          wanted;

        rows.push({
          ...(isMember ? { member: manifest.name } : {}),
          name: name as PackageName,
          ...(shard ? { kind: 'shard' as const } : {}),
          current: locked.version,
          wanted,
          latest,
          registry: locked.registry,
          status: this.classify({
            current: locked.version,
            wanted,
            latest,
            pinned: !!override,
          }),
        });
      }
    }
    if (bag.hasErrors()) return bag.toFailure();
    return ok(rows);
  }

  private classify(input: {
    current: PackageVersion;
    wanted: PackageVersion;
    latest: PackageVersion;
    pinned: boolean;
  }): OutdatedStatus {
    if (input.pinned) return 'pinned';
    if (input.current !== input.wanted) return 'outdated-range';
    if (input.wanted !== input.latest) return 'outdated-latest';
    return 'up-to-date';
  }
}

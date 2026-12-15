import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeUrl } from '@uapkg/common';
import { officialRegistryUrl } from '@uapkg/config';
import type { PackageName, RegistryName } from '@uapkg/common-schema';
import { DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import type { Lockfile, LockDependency } from '@uapkg/package-manifest-schema';
import { getRegistryRepoPath, type RegistryCore } from '@uapkg/registry-core';
import {
  type RegistryMeta,
  RegistryMetaSchema,
  type RegistryPackageKind,
  type RegistryType,
  type RegistryVersion,
} from '@uapkg/registry-schema';
import type { InstallAction, InstallPlan, InstallSummary } from '#installer/contracts/InstallerTypes.ts';
import type { InstalledLocation } from '#installer/core/VerifiedReleaseStore.ts';
import type { DiskStateEntry } from '#installer/core/DiskStateInspector.ts';
import { pluginInstallPath } from '#installer/core/LocalPluginCheckout.ts';

/**
 * Diffs (previousLockfile, currentLockfile, diskState) → InstallPlan.
 *
 * Rules:
 *  - Package in current lockfile, not on disk        → `add`
 *  - Package in current lockfile, on disk, same ver  → `unchanged`
 *  - Package in current lockfile, on disk, different → `update`
 *  - Package in previous lockfile only                → `remove`
 *
 * Fetches asset URLs + integrity + size + the registry version record (for
 * install-time claims verification) from `RegistryCore` for add/update
 * actions. Pure with respect to disk (planner only reads registry metadata).
 */
export class InstallPlanner {
  private readonly publicRegistryIds = new WeakMap<RegistryVersion, string>();

  publicRegistryId(action: InstallAction): string | undefined {
    return action.registryEntry && this.publicRegistryIds.get(action.registryEntry);
  }

  constructor(private readonly registryCore: RegistryCore) {}

  async plan(
    currentLockfile: Lockfile,
    previousLockfile: Lockfile | null,
    diskState: ReadonlyMap<PackageName, DiskStateEntry>,
    orphanedActivations: ReadonlyMap<PackageName, InstalledLocation> = new Map(),
  ): Promise<Result<InstallPlan>> {
    const bag = new DiagnosticBag();
    const actions: InstallAction[] = [];
    let totalBytes = 0;

    const current = currentLockfile.packages as Record<string, LockDependency>;
    const previous = previousLockfile?.packages as Record<string, LockDependency> | undefined;

    for (const [rawName, locked] of Object.entries(current)) {
      const name = rawName as PackageName;
      const state = diskState.get(name);
      const path = state?.path ?? pluginInstallPath(name, currentLockfile);

      if (locked.local) {
        const prior = previous && Object.hasOwn(previous, name) ? previous[name] : undefined;
        actions.push({
          type: !prior
            ? 'add'
            : state?.exists && prior.local === locked.local && prior.integrity === locked.integrity
              ? 'unchanged'
              : 'update',
          packageName: name,
          path,
          local: locked.local,
          targetVersion: locked.version,
          currentVersion: prior?.version,
        });
        continue;
      }

      if (state?.checkout) {
        actions.push({
          type: 'unchanged',
          packageName: name,
          path,
          targetVersion: locked.version,
          registry: locked.registry,
        });
        continue;
      }

      if (locked.git) {
        actions.push({
          type:
            state?.installedName === name && state.installedVersion === locked.version
              ? 'unchanged'
              : state?.exists
                ? 'update'
                : 'add',
          packageName: name,
          path,
          git: locked.git,
          registry: locked.registry,
          currentVersion: state?.installedVersion,
          targetVersion: locked.version,
          integrity: locked.integrity,
        });
        continue;
      }

      if (!state?.exists || !state.hasManifest || state.installedName !== name) {
        const meta = await this.fetchAssetMeta(locked, name);
        if (!meta.ok) {
          bag.mergeArray(meta.diagnostics);
          continue;
        }
        if (meta.value.sizeBytes) totalBytes += meta.value.sizeBytes;
        actions.push({
          type: 'add',
          packageName: name,
          path,
          targetVersion: locked.version,
          registry: locked.registry,
          integrity: locked.integrity,
          sizeBytes: meta.value.sizeBytes,
          downloadUrl: meta.value.downloadUrl,
          registryEntry: meta.value.registryEntry,
          packageKind: meta.value.packageKind,
          registryType: meta.value.registryType,
        });
        continue;
      }

      if (state.installedVersion !== locked.version) {
        const meta = await this.fetchAssetMeta(locked, name);
        if (!meta.ok) {
          bag.mergeArray(meta.diagnostics);
          continue;
        }
        if (meta.value.sizeBytes) totalBytes += meta.value.sizeBytes;
        actions.push({
          type: 'update',
          packageName: name,
          path,
          targetVersion: locked.version,
          currentVersion: state.installedVersion,
          registry: locked.registry,
          integrity: locked.integrity,
          sizeBytes: meta.value.sizeBytes,
          downloadUrl: meta.value.downloadUrl,
          registryEntry: meta.value.registryEntry,
          packageKind: meta.value.packageKind,
          registryType: meta.value.registryType,
        });
        continue;
      }

      actions.push({
        type: 'unchanged',
        packageName: name,
        path,
        targetVersion: locked.version,
        registry: locked.registry,
      });
    }

    // Removals (in previous but not in current)
    const removals = new Map(orphanedActivations);
    for (const [name, entry] of Object.entries(previous ?? {})) {
      if (!Object.hasOwn(current, name) && !removals.has(name as PackageName))
        removals.set(name as PackageName, {
          version: entry.version,
          path: pluginInstallPath(name, previousLockfile),
          ...(entry.local ? { local: entry.local } : {}),
        });
    }
    for (const [name, { version, path, local }] of removals) {
      if (Object.hasOwn(current, name)) continue;
      actions.push({
        type: 'remove',
        packageName: name,
        path,
        currentVersion: version,
        ...(local ? { local } : {}),
      });
    }

    const summary = this.summarize(actions, totalBytes);
    if (bag.hasErrors()) return bag.toFailure();
    return ok({ actions, summary });
  }

  private summarize(actions: readonly InstallAction[], totalBytes: number): InstallSummary {
    let added = 0,
      updated = 0,
      removed = 0,
      unchanged = 0;
    for (const a of actions) {
      if (a.type === 'add') added++;
      else if (a.type === 'update') updated++;
      else if (a.type === 'remove') removed++;
      else unchanged++;
    }
    return { added, updated, removed, unchanged, totalBytes };
  }

  async fetchAssetMeta(
    locked: LockDependency,
    name: PackageName,
    expectedKind: RegistryPackageKind = 'plugin',
  ): Promise<
    Result<{
      readonly downloadUrl: string;
      readonly sizeBytes?: number;
      readonly registryEntry: RegistryVersion;
      readonly packageKind: RegistryPackageKind;
      readonly registryType?: RegistryType;
    }>
  > {
    const bag = new DiagnosticBag();
    const registryResult = this.registryCore.getOrCreateRegistry(locked.registry);
    if (!registryResult.ok) {
      bag.mergeArray(registryResult.diagnostics);
      return bag.toFailure();
    }
    const pkgManifest = await registryResult.value.getPackageManifest(name, locked.registry);
    if (!pkgManifest.ok) {
      bag.mergeArray(pkgManifest.diagnostics);
      return bag.toFailure();
    }
    const packageKind = pkgManifest.value.kind ?? 'plugin';
    if (packageKind !== expectedKind) {
      bag.addError(
        'INSTALL_PACKAGE_KIND_MISMATCH',
        `Expected "${name}" to be a ${expectedKind}, but registry "${locked.registry}" declares a ${packageKind}.`,
        { packageName: name, registry: locked.registry, expectedKind, packageKind },
      );
      return bag.toFailure();
    }
    const versionEntry = (pkgManifest.value.versions as Record<string, RegistryVersion>)[
      locked.version as unknown as string
    ];
    if (!versionEntry) {
      bag.addError(
        'INSTALL_VERSION_NOT_IN_REGISTRY',
        `Version ${locked.version} of "${name}" is not present in registry "${locked.registry}".`,
        { packageName: name, version: locked.version, registry: locked.registry },
      );
      return bag.toFailure();
    }
    const registry = await this.readRegistryMetadata(locked.registry, registryResult.value.shortId);
    if (!registry.ok) {
      bag.mergeArray(registry.diagnostics);
      return bag.toFailure();
    }
    const { registryType, id } = registry.value;
    if (registryType === 'public' && versionEntry.gitTree === undefined) {
      bag.addError(
        'INSTALL_PUBLIC_REGISTRY_GITTREE_REQUIRED',
        `Public registry version "${name}@${locked.version}" does not include the required gitTree.`,
        { packageName: name, version: locked.version, registry: locked.registry },
      );
      return bag.toFailure();
    }
    const url = registryResult.value.descriptor?.url;
    if (
      registryType === 'public' &&
      !versionEntry.private &&
      url &&
      /^(https:\/\/|ssh:\/\/|git@)/i.test(url) &&
      normalizeUrl(url) === officialRegistryUrl()
    ) {
      this.publicRegistryIds.set(versionEntry, id);
    }
    return ok({
      downloadUrl: versionEntry.releaseFiles.package.url,
      sizeBytes: versionEntry.releaseFiles.package.integrity.size,
      registryEntry: versionEntry,
      packageKind,
      registryType,
    });
  }

  /**
   * Read the immutable registry type from the projected registry metadata.
   * Missing, invalid, or unsupported metadata fails closed because package
   * validation cannot safely choose public or private policy without it.
   */
  private async readRegistryMetadata(
    registry: RegistryName,
    shortId: string,
  ): Promise<Result<RegistryMeta['registry']>> {
    function invalidRegistryMetaResult(issues: readonly string[]): Result<never> {
      const bag = new DiagnosticBag();
      bag.addError(
        'INSTALL_REGISTRY_META_INVALID',
        `Metadata for registry "${registry}" is missing, invalid, or uses an unsupported schema version.`,
        { registry, shortId, issues },
      );
      return bag.toFailure();
    }

    const metaPath = join(getRegistryRepoPath(shortId), '.uapkg', 'registry.meta.json');
    if (!existsSync(metaPath)) {
      return invalidRegistryMetaResult(['Required registry metadata file is missing.']);
    }
    try {
      const raw = await readFile(metaPath, 'utf8');
      const parsed = RegistryMetaSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        return invalidRegistryMetaResult(parsed.error.issues.map((issue) => issue.message));
      }
      return ok(parsed.data.registry);
    } catch (error) {
      return invalidRegistryMetaResult([error instanceof Error ? error.message : String(error)]);
    }
  }
}

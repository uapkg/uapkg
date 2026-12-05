import {
  createRegistryToolsPackageMissingDiagnostic,
  createRegistryToolsPackageSourceMismatchDiagnostic,
  createRegistryToolsPathMismatchDiagnostic,
  createRegistryToolsVersionExistsDiagnostic,
  createSchemaInvalidDiagnostic,
  createDiagnostic,
  DiagnosticBag,
  type Result,
} from '@uapkg/diagnostics';
import { type PackageRegistryManifest, type RegistryVersion, RegistryVersionSchema } from '@uapkg/registry-schema';
import type { RegistryToolsAggregator } from '#registry-tools/aggregator/RegistryToolsAggregator.ts';
import type {
  AddPackageVersionRequest,
  RegistryMutationPlan,
  ResolvedRegistryToolsPolicy,
} from '#registry-tools/contracts/RegistryToolsTypes.ts';
import type { ManifestStore } from '#registry-tools/io/ManifestStore.ts';
import type { RegistryRepoPaths } from '#registry-tools/paths/RegistryRepoPaths.ts';
import type { DependencyReachabilityValidator } from '#registry-tools/validation/DependencyReachabilityValidator.ts';
import type { ExternalRegistryPolicyValidator } from '#registry-tools/validation/ExternalRegistryPolicyValidator.ts';
import { sortVersionsNewestFirst } from '#registry-tools/mutation/VersionSorter.ts';

/**
 * Plans the addition of a single package version.
 *
 * Always produces a plan (never throws). Callers inspect the plan's
 * diagnostics — if any are at level `error`, the plan must not be applied.
 */
export class AddPackageVersionPlanner {
  constructor(
    private readonly policy: ResolvedRegistryToolsPolicy,
    private readonly paths: RegistryRepoPaths,
    private readonly store: ManifestStore,
    private readonly externalRegistry: ExternalRegistryPolicyValidator,
    private readonly dependencyReachability: DependencyReachabilityValidator,
    private readonly aggregator: RegistryToolsAggregator,
  ) {}

  async plan(request: AddPackageVersionRequest): Promise<Result<RegistryMutationPlan>> {
    const bag = new DiagnosticBag();
    const manifestPath = this.paths.manifestPath(request.packageName);

    // 1. Validate the version record before doing anything else.
    const versionResult = RegistryVersionSchema.safeParse(request.registryVersion);
    if (!versionResult.success) {
      const issues = versionResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      const diag = createSchemaInvalidDiagnostic(`${request.packageName}@${request.version}`, issues);
      bag.add(diag);
      this.aggregator.add(diag);
      return bag.toFailure();
    }

    if (!this.policy.allowGitDependencies) {
      for (const bucket of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        for (const [dependency, dep] of Object.entries(versionResult.data[bucket] ?? {})) {
          if (!dep.git) continue;
          const diag = createDiagnostic(
            'REGISTRY_TOOLS_GIT_DEPENDENCY_DENIED',
            'error',
            `Git dependency "${dependency}" is not permitted in new registry submissions.`,
            { packageName: request.packageName, dependency, bucket },
          );
          bag.add(diag);
          this.aggregator.add(diag);
        }
      }
    }

    // 2. Load existing manifest, if any.
    const existing = this.store.exists(request.packageName) ? await this.store.read(request.packageName) : null;

    let baseManifest: PackageRegistryManifest;
    let isCreate = false;

    if (existing) {
      if (existing.ok) {
        baseManifest = existing.value;

        // Name mismatch — package on disk identifies as a different name.
        if (baseManifest.name !== request.packageName) {
          const diag = createRegistryToolsPathMismatchDiagnostic(
            request.packageName,
            this.paths.manifestPath(baseManifest.name),
            manifestPath,
          );
          bag.add(diag);
          this.aggregator.add(diag);
        }

        // Source mismatch — protect against accidental source changes.
        if (
          baseManifest.packageSource.type !== request.packageSource.type ||
          baseManifest.packageSource.url !== request.packageSource.url
        ) {
          const diag = createRegistryToolsPackageSourceMismatchDiagnostic(
            request.packageName,
            baseManifest.packageSource,
            request.packageSource,
          );
          bag.add(diag);
          this.aggregator.add(diag);
        }
      } else {
        // Read error other than "missing" — propagate.
        bag.mergeArray(existing.diagnostics);
        return bag.toFailure();
      }
    } else {
      if (!request.createPackageManifestIfMissing) {
        const diag = createRegistryToolsPackageMissingDiagnostic(request.packageName, manifestPath);
        bag.add(diag);
        this.aggregator.add(diag);
        return bag.toFailure();
      }
      isCreate = true;
      baseManifest = {
        name: request.packageName,
        packageSource: request.packageSource,
        versions: {},
      };
    }

    // 3. Duplicate version check.
    const versionsRecord = baseManifest.versions as unknown as Record<string, RegistryVersion>;
    if (versionsRecord[request.version] && !request.overwriteExistingVersion) {
      const diag = createRegistryToolsVersionExistsDiagnostic(request.packageName, request.version);
      bag.add(diag);
      this.aggregator.add(diag);
      // Continue — surface other diagnostics too — but plan will be rejected.
    }

    // 4. Build candidate next manifest.
    const nextVersions: Record<string, RegistryVersion> = {
      ...versionsRecord,
      [request.version]: versionResult.data,
    };
    const sortedKeys = sortVersionsNewestFirst(Object.keys(nextVersions));
    const sortedNextVersions: Record<string, RegistryVersion> = {};
    for (const k of sortedKeys) {
      const v = nextVersions[k];
      if (v) sortedNextVersions[k] = v;
    }

    const nextManifest: PackageRegistryManifest = {
      name: request.packageName,
      packageSource: request.packageSource,
      versions: sortedNextVersions as unknown as PackageRegistryManifest['versions'],
    };

    // 5. External-registry policy on the candidate manifest.
    const ext = this.externalRegistry.validate(nextManifest);
    bag.mergeArray(ext.diagnostics);

    // 6. Dependency reachability on the new version only.
    const dep = await this.dependencyReachability.validate(request.packageName, request.version, versionResult.data);
    bag.mergeArray(dep.diagnostics);

    const operation = isCreate
      ? ({ kind: 'create-manifest', path: manifestPath } as const)
      : ({ kind: 'update-manifest', path: manifestPath } as const);

    return bag.toResult({
      operations: [operation],
      nextManifest,
      diagnostics: bag.all(),
    });
  }
}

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
import { PackageRegistryManifestSchema } from '@uapkg/registry-schema';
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

    const existing = this.store.exists(request.packageName) ? await this.store.read(request.packageName) : null;
    if (existing && !existing.ok) return existing;
    const base = existing?.value;

    // Validate the incoming release in its package context, including shard-only restrictions.
    const candidate = PackageRegistryManifestSchema.safeParse({
      name: request.packageName,
      kind: request.kind === undefined ? base?.kind : request.kind,
      packageSource: request.packageSource,
      versions: { [request.version]: request.registryVersion },
    });
    if (!candidate.success) {
      const issues = candidate.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      const diag = createSchemaInvalidDiagnostic(`${request.packageName}@${request.version}`, issues);
      bag.add(diag);
      this.aggregator.add(diag);
      return bag.toFailure();
    }

    const version = candidate.data.versions[request.version];
    if (!this.policy.allowGitDependencies) {
      for (const bucket of ['dependencies', 'peerDependencies'] as const) {
        for (const [dependency, dep] of Object.entries(version[bucket] ?? {})) {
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

    if (base) {
      if (base.name !== request.packageName) {
        const diag = createRegistryToolsPathMismatchDiagnostic(
          request.packageName,
          this.paths.manifestPath(base.name),
          manifestPath,
        );
        bag.add(diag);
        this.aggregator.add(diag);
      }

      const kind = base.kind ?? 'plugin';
      if (candidate.data.kind !== kind) {
        const diag = createSchemaInvalidDiagnostic(manifestPath, [
          `Cannot change the kind of "${request.packageName}" from ${kind} to ${candidate.data.kind}.`,
        ]);
        bag.add(diag);
        this.aggregator.add(diag);
      }

      if (
        base.packageSource.type !== request.packageSource.type ||
        base.packageSource.url !== request.packageSource.url
      ) {
        const diag = createRegistryToolsPackageSourceMismatchDiagnostic(
          request.packageName,
          base.packageSource,
          request.packageSource,
        );
        bag.add(diag);
        this.aggregator.add(diag);
      }

      if (base.versions[request.version] && !request.overwriteExistingVersion) {
        const diag = createRegistryToolsVersionExistsDiagnostic(request.packageName, request.version);
        bag.add(diag);
        this.aggregator.add(diag);
      }
    } else if (!request.createPackageManifestIfMissing) {
      const diag = createRegistryToolsPackageMissingDiagnostic(request.packageName, manifestPath);
      bag.add(diag);
      this.aggregator.add(diag);
      return bag.toFailure();
    }

    const nextManifest = this.store.normalize({
      ...candidate.data,
      versions: { ...base?.versions, ...candidate.data.versions },
    });

    const ext = this.externalRegistry.validate(nextManifest);
    bag.mergeArray(ext.diagnostics);

    // Only the new version introduces dependency requirements.
    const dep = await this.dependencyReachability.validate(
      request.packageName,
      request.version,
      version,
      nextManifest.kind,
    );
    bag.mergeArray(dep.diagnostics);

    const operation = base
      ? ({ kind: 'update-manifest', path: manifestPath } as const)
      : ({ kind: 'create-manifest', path: manifestPath } as const);

    return bag.toResult({
      operations: [operation],
      nextManifest,
      diagnostics: bag.all(),
    });
  }
}

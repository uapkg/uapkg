import { isDeepStrictEqual } from 'node:util';
import { parsePackageSpec } from '@uapkg/common';
import { DEFAULT_REGISTRY_ALIAS, PackageNameSchema, VersionRangeSchema } from '@uapkg/common-schema';
import { createInvalidPackageSpecDiagnostic, type Diagnostic } from '@uapkg/diagnostics';
import { acquireGitSource, DependencyMutator } from '@uapkg/package-manifest';
import { exactDeclaredVersion } from '@uapkg/registry-core';
import { DependencySchema, type Dependency } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { Command } from '#cli/commands/Command.ts';
import { InstallCommand } from '#cli/commands/InstallCommand.ts';
import {
  findDeclaredDependency,
  releaseAgeOverrideCommand,
  type PatchPolicyOptions,
} from '#cli/commands/PackageOperation.ts';
import { resolvePackageRegistry } from '#cli/commands/resolvePackageRegistry.ts';

export interface AddCommandOptions extends PatchPolicyOptions {
  readonly ignoreScripts?: boolean;
  branch?: string;
  commit?: string;
  subdirectory?: string;
  name?: string;
  readonly spec: string;
  readonly pin: boolean;
  readonly dev: boolean;
  readonly registry?: string;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly outputFormat: 'text' | 'json';
  readonly ignoreReleaseAge?: boolean;
}

/** Stage the requested dependency so its version can be resolved along with the rest of the project. */
export class AddCommand implements Command {
  public constructor(
    private readonly root: CompositionRoot,
    private readonly options: AddCommandOptions,
  ) {}

  public async execute(): Promise<number> {
    const { spec, branch, commit, subdirectory, name } = this.options;
    if (/^[a-z][a-z\d+.-]*:\/\/|^[\w.-]+@[\w.-]+:/i.test(spec)) return this.addGit();
    if ([branch, commit, subdirectory, name].some((value) => value !== undefined))
      return this.fail([createInvalidPackageSpecDiagnostic(spec, 'Git options require a Git URL')]);
    return this.addRegistry();
  }

  private async addGit(): Promise<number> {
    const { spec: git, branch, commit, subdirectory, name: alias } = this.options;
    const invalid = (reason: string) => this.fail([createInvalidPackageSpecDiagnostic('Git dependency', reason)]);
    if (this.options.registry !== undefined)
      return invalid('--registry selects a registry package and cannot accompany a Git URL');
    const declaration = DependencySchema.safeParse({ git, branch, commit, subdirectory });
    if (!declaration.success) return invalid('Invalid Git URL, branch, commit, or repository-relative subdirectory');
    const original = await this.root.packageManifest.readManifest();
    if (!original.ok) return this.fail(original.diagnostics);
    try {
      const source = await acquireGitSource({ url: git, branch, commit, subdirectory });
      const inferred = source.descriptorName.replace(/\.uplugin$/i, '').toLowerCase();
      const name = PackageNameSchema.safeParse(alias ?? source.manifest?.name ?? inferred);
      if (!name.success) return invalid('Supply a valid package name with --name');
      if (source.manifest && source.manifest.name !== name.data)
        return invalid('Package name must match the plugin manifest');
      const existing = findDeclaredDependency(original.value, name.data);
      const bucket = this.options.dev ? 'devDependencies' : (existing?.bucket ?? 'dependencies');
      const stagedManifest = new DependencyMutator().addDependency(
        original.value,
        name.data,
        { ...declaration.data, path: existing?.dependency.path },
        { bucket, pin: this.options.pin },
      );
      return await new InstallCommand(this.root, {
        ...this.options,
        frozen: false,
        command: 'add',
        resolution: { originalManifest: original.value, stagedManifest, updateTargets: [name.data] },
      }).execute();
    } catch (error) {
      return invalid(error instanceof Error ? error.message : String(error));
    }
  }

  private async addRegistry(): Promise<number> {
    const nowMs = Date.now();
    const specResult = parsePackageSpec(this.options.spec);
    if (!specResult.ok) return this.fail(specResult.diagnostics);
    const spec = specResult.value;
    const manifestResult = await this.root.packageManifest.readManifest();
    if (!manifestResult.ok) return this.fail(manifestResult.diagnostics);
    const lockResult = await this.root.packageManifest.readLockfileOptional();
    if (!lockResult.ok) return this.fail(lockResult.diagnostics);
    const original = manifestResult.value;
    const name = spec.name;
    const registry = await resolvePackageRegistry(this.root, original, name, this.options.registry);
    if (!registry.ok) return this.fail(registry.diagnostics);
    const declared = findDeclaredDependency(original, name);
    const overrides = original.kind === 'project' ? original.overrides : undefined;
    const declaredOverride = overrides && Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    const override = declaredOverride?.localOnly ? undefined : declaredOverride;
    const locked =
      lockResult.value && Object.hasOwn(lockResult.value.packages, name)
        ? lockResult.value.packages[spec.name]
        : undefined;
    const existing: Dependency | undefined =
      declared?.dependency ??
      override ??
      (locked?.registry === registry.value ? { version: VersionRangeSchema.parse(`^${locked.version}`) } : undefined);
    const newRoot = existing === undefined;

    const dependency: Dependency = {
      version: spec.range ?? existing?.version ?? VersionRangeSchema.parse('*'),
      ...(registry.value !== DEFAULT_REGISTRY_ALIAS ? { registry: registry.value } : {}),
      ...(existing?.path !== undefined ? { path: existing.path } : {}),
    };
    const requiredVersion = spec.range === undefined ? undefined : exactDeclaredVersion(spec.range);
    const bucket = this.options.dev ? 'devDependencies' : (declared?.bucket ?? 'dependencies');
    const pin = this.options.pin;
    const mutator = new DependencyMutator();
    let stagedManifest = mutator.addDependency(original, name, dependency, { bucket, pin });
    // Every direct requirement for a package must resolve to the selected source.
    for (const otherBucket of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const entries = original[otherBucket];
      if (otherBucket === bucket || !entries || !Object.hasOwn(entries, name)) continue;
      const other = entries[name];
      if ((other.registry ?? DEFAULT_REGISTRY_ALIAS) !== registry.value) {
        stagedManifest = mutator.addDependency(
          stagedManifest,
          name,
          { ...other, registry: registry.value },
          { bucket: otherBucket },
        );
      }
    }
    if (!pin && override && (override.registry ?? DEFAULT_REGISTRY_ALIAS) !== registry.value) {
      stagedManifest = mutator.setPin(stagedManifest, name, { ...override, registry: registry.value });
    }

    const install = new InstallCommand(this.root, {
      ignoreScripts: this.options.ignoreScripts,
      ignorePatchFailures: this.options.ignorePatchFailures,
      allowUnusedPatches: this.options.allowUnusedPatches,
      force: this.options.force,
      frozen: false,
      dryRun: this.options.dryRun,
      outputFormat: this.options.outputFormat,
      ignoreReleaseAge: this.options.ignoreReleaseAge,
      command: 'add',
      diagnostics: [...manifestResult.diagnostics, ...lockResult.diagnostics, ...registry.diagnostics],
      resolution: {
        originalManifest: original,
        ...(!isDeepStrictEqual(stagedManifest, original) ? { stagedManifest } : {}),
        ...(newRoot && spec.range === undefined ? { bareAdd: { name, bucket, pin } } : {}),
        previousLockfile: lockResult.value,
        updateTargets: [name],
        newRoots: newRoot ? [name] : [],
        requiredVersions: requiredVersion === undefined ? undefined : { [name]: requiredVersion },
        nowMs,
        overrideCommand: releaseAgeOverrideCommand(
          'add',
          [
            this.options.spec,
            ...(this.options.dev ? ['--dev'] : []),
            ...(this.options.pin ? ['--pin'] : []),
            ...(this.options.registry ? ['--registry', this.options.registry] : []),
            ...(this.options.force ? ['--force'] : []),
            ...(this.options.dryRun ? ['--dry-run'] : []),
            ...(this.options.outputFormat === 'json' ? ['--json'] : []),
          ],
          this.options,
          this.root.invocation,
        ),
      },
    });
    return install.execute();
  }

  private fail(diagnostics: readonly Diagnostic[]): number {
    if (this.options.outputFormat === 'json') {
      this.root.json.emit({ status: 'error', command: 'add', diagnostics });
    } else {
      this.root.diagnostics.reportAll(diagnostics);
    }
    return 1;
  }
}

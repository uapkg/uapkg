import { readSelectedManifest } from '#cli/app/WorkspaceSelection.ts';
import { isDeepStrictEqual } from 'node:util';
import { parsePackageSpec } from '@uapkg/common';
import {
  createDependencyNotFoundDiagnostic,
  createInvalidPackageSpecDiagnostic,
  type Diagnostic,
} from '@uapkg/diagnostics';
import { DependencyMutator } from '@uapkg/package-manifest';
import { exactDeclaredVersion } from '@uapkg/registry-core';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { Command } from '#cli/commands/Command.ts';
import { InstallCommand } from '#cli/commands/InstallCommand.ts';
import {
  findDeclaredDependency,
  releaseAgeOverrideCommand,
  type PatchPolicyOptions,
} from '#cli/commands/PackageOperation.ts';

export interface UpdateCommandOptions extends PatchPolicyOptions {
  readonly shard?: boolean;
  readonly ignoreScripts?: boolean;
  readonly specs: readonly string[];
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly recursive?: boolean;
  readonly ignoreReleaseAge?: boolean;
  readonly outputFormat: 'text' | 'json';
}

/** Collect the requested updates so the resolver chooses versions that work together before installation. */
export class UpdateCommand implements Command {
  public constructor(
    private readonly root: CompositionRoot,
    private readonly options: UpdateCommandOptions,
  ) {}

  public async execute(): Promise<number> {
    const nowMs = Date.now();
    const manifestResult = await readSelectedManifest(this.root);
    if (!manifestResult.ok) return this.fail(manifestResult.diagnostics);
    const lockResult = await this.root.packageManifest.readLockfileOptional();
    if (!lockResult.ok) return this.fail(lockResult.diagnostics);

    let stagedManifest = manifestResult.value;
    const targets: string[] = [];
    const requiredVersions: Record<string, string> = Object.create(null);
    const diagnostics: Diagnostic[] = [];
    const mutator = new DependencyMutator();
    for (const rawSpec of this.options.specs) {
      const parsed = parsePackageSpec(rawSpec);
      if (!parsed.ok) {
        diagnostics.push(...parsed.diagnostics);
        continue;
      }
      const spec = parsed.value;
      const name = spec.org ? `@${spec.org}/${spec.name}` : spec.name;
      if (this.root.selection?.all) {
        if (spec.range !== undefined) {
          diagnostics.push(
            createInvalidPackageSpecDiagnostic(
              rawSpec,
              'Use --workspace <name> to change a declaration in a single member.',
            ),
          );
          continue;
        }
        if (
          !this.root.selection.context.members.some(({ original }) =>
            findDeclaredDependency(original, name, this.options.shard),
          )
        ) {
          diagnostics.push(createDependencyNotFoundDiagnostic(name, 'error'));
          continue;
        }
        targets.push(name);
        continue;
      }
      const declared = findDeclaredDependency(stagedManifest, name, this.options.shard);
      if (!declared) {
        diagnostics.push(createDependencyNotFoundDiagnostic(name, 'error'));
        continue;
      }
      if (
        (declared.dependency.catalog !== undefined || declared.dependency.workspace !== undefined) &&
        spec.range !== undefined
      ) {
        diagnostics.push(
          createInvalidPackageSpecDiagnostic(
            rawSpec,
            declared.dependency.catalog !== undefined
              ? 'Edit the catalog in the root project manifest or update by name without a version.'
              : 'Update the workspace package version in its own manifest or update by name without a version.',
          ),
        );
        continue;
      }
      if (declared.dependency.local && spec.range !== undefined) {
        diagnostics.push(
          createInvalidPackageSpecDiagnostic(rawSpec, 'Update a local dependency by name without a version.'),
        );
        continue;
      }
      if (declared.dependency.git && spec.range !== undefined) {
        diagnostics.push(
          createInvalidPackageSpecDiagnostic(rawSpec, 'Update a Git dependency by name without a semver range'),
        );
        continue;
      }
      targets.push(name);
      if (spec.range !== undefined) {
        const exact = exactDeclaredVersion(spec.range);
        if (exact === undefined) delete requiredVersions[name];
        else requiredVersions[name] = exact;
      }
      if (spec.range !== undefined && spec.range !== declared.dependency.version) {
        stagedManifest = mutator.addDependency(
          stagedManifest,
          name,
          {
            ...declared.dependency,
            version: spec.range,
          },
          { bucket: declared.bucket },
        );
      }
    }
    if (diagnostics.length > 0) return this.fail(diagnostics);

    return new InstallCommand(this.root, {
      ignoreScripts: this.options.ignoreScripts,
      ignorePatchFailures: this.options.ignorePatchFailures,
      allowUnusedPatches: this.options.allowUnusedPatches,
      command: 'update',
      force: this.options.force,
      frozen: false,
      dryRun: this.options.dryRun,
      ignoreReleaseAge: this.options.ignoreReleaseAge,
      outputFormat: this.options.outputFormat,
      diagnostics: [...manifestResult.diagnostics, ...lockResult.diagnostics],
      resolution: {
        originalManifest: manifestResult.value,
        ...(!isDeepStrictEqual(stagedManifest, manifestResult.value) ? { stagedManifest } : {}),
        previousLockfile: lockResult.value,
        ...(this.options.shard ? { shardTargets: [...new Set(targets)] } : { updateTargets: [...new Set(targets)] }),
        requiredVersions,
        recursive: this.options.recursive === true,
        nowMs,
        overrideCommand: releaseAgeOverrideCommand(
          'update',
          [
            ...this.options.specs,
            ...(this.options.shard ? ['--shard'] : []),
            ...(this.options.recursive ? ['--recursive'] : []),
            ...(this.options.force ? ['--force'] : []),
            ...(this.options.dryRun ? ['--dry-run'] : []),
            ...(this.options.outputFormat === 'json' ? ['--json'] : []),
          ],
          this.options,
          this.root.invocation,
        ),
      },
    }).execute();
  }

  private fail(diagnostics: readonly Diagnostic[]): number {
    if (this.options.outputFormat === 'json') this.root.json.emit({ status: 'error', command: 'update', diagnostics });
    else this.root.diagnostics.reportAll(diagnostics);
    return 1;
  }
}

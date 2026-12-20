import { readSelectedManifest } from '#cli/app/WorkspaceSelection.ts';
import { relative, resolve, sep, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parsePackageSpec } from '@uapkg/common';
import { DEFAULT_REGISTRY_ALIAS, PackageNameSchema, VersionRangeSchema } from '@uapkg/common-schema';
import {
  createInvalidPackageSpecDiagnostic,
  createPackageKindMismatchDiagnostic,
  type Diagnostic,
} from '@uapkg/diagnostics';
import { acquireGitSource, DependencyMutator, ManifestReader } from '@uapkg/package-manifest';
import { exactDeclaredVersion } from '@uapkg/registry-core';
import { DependencySchema, resolveCatalogDependency, type Dependency } from '@uapkg/package-manifest-schema';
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
  readonly shard?: boolean;
  readonly public?: boolean;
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
    if (this.options.public) {
      const author = await readSelectedManifest(this.root);
      if (!author.ok) return this.fail(author.diagnostics);
      if (author.value.kind !== 'shard')
        return this.fail([
          createInvalidPackageSpecDiagnostic(
            spec,
            '--public is only available when adding a dependency to a shard manifest.',
          ),
        ]);
    }
    if (this.options.shard && this.options.dev)
      return this.fail([createInvalidPackageSpecDiagnostic(spec, 'Shards do not support --dev')]);
    if (this.root.selection?.member && this.options.pin)
      return this.fail([createInvalidPackageSpecDiagnostic(spec, 'Only the project can set a --pin override.')]);
    // An unscoped package@workspace: reference also looks like an SCP Git URL.
    const reference = /^((?:@[^/]+\/)?[^@/]+)@((?:workspace|catalog):.*)$/.exec(spec);
    if (
      reference ||
      (this.options.registry === undefined &&
        this.root.selection?.context.members.some(({ original }) => original.name === spec))
    ) {
      return this.addReference(reference?.[1] ?? spec, reference?.[2] ?? 'workspace:*');
    }
    if (/^[a-z][a-z\d+.-]*:\/\/|^[\w.-]+@[\w.-]+:/i.test(spec)) return this.addGit();
    if ([branch, commit, subdirectory, name].some((value) => value !== undefined))
      return this.fail([createInvalidPackageSpecDiagnostic(spec, 'Git options require a Git URL')]);
    if (spec.startsWith('local:') || /^\.\.?[\\/]/.test(spec) || isAbsolute(spec)) return this.addLocal();
    return this.addRegistry();
  }

  private async addReference(packageName: string, reference: string): Promise<number> {
    const invalid = (reason: string) => this.fail([createInvalidPackageSpecDiagnostic(this.options.spec, reason)]);
    const { branch, commit, subdirectory, name: alias, registry: requested, pin } = this.options;
    if ([branch, commit, subdirectory, alias, requested].some((value) => value !== undefined) || pin)
      return invalid('Workspace and catalog references cannot use Git, --registry or --pin options.');
    const workspace = this.root.selection?.context;
    if (!workspace) return invalid('Use workspace: and catalog: references inside a workspace project or member.');
    const parsedName = PackageNameSchema.safeParse(packageName);
    const declaration = DependencySchema.safeParse(reference);
    if (!parsedName.success || !declaration.success)
      return invalid('Expected a package name with a valid workspace: or catalog: reference.');
    const name = parsedName.data;
    const original = this.root.selection?.member?.original ?? workspace.original;
    const dependency = declaration.data;
    let shard: boolean;
    try {
      const source =
        dependency.catalog === undefined
          ? dependency
          : resolveCatalogDependency(workspace.original, name, dependency.catalog);
      if (source.workspace !== undefined) {
        const member = workspace.members.find((member) => member.original.name === name);
        if (!member) return invalid(`No workspace member named "${name}" was found.`);
        shard = member.original.kind === 'shard';
      } else if (source.git) {
        const resolved = await acquireGitSource(
          { url: source.git, branch: source.branch, commit: source.commit, subdirectory: source.subdirectory },
          { kind: 'auto' },
        );
        shard = resolved.manifest?.kind === 'shard';
        if (resolved.manifest && resolved.manifest.name !== name)
          return invalid('Catalog Git source has a different package name.');
      } else {
        const registry = source.registry ?? DEFAULT_REGISTRY_ALIAS;
        const catalog = this.root.registryCore.getOrCreateRegistry(registry);
        if (!catalog.ok) return this.fail(catalog.diagnostics);
        const record = await catalog.value.getPackageManifest(name, registry);
        if (!record.ok) return this.fail(record.diagnostics);
        shard = record.value.kind === 'shard';
      }
    } catch (error) {
      return invalid(error instanceof Error ? error.message : String(error));
    }
    if (this.options.shard && !shard) return this.fail([createPackageKindMismatchDiagnostic(name, 'plugin')]);
    if (original.kind === 'shard' && !shard) return invalid('A shard can depend only on other shards.');
    if (shard && this.options.dev) return invalid('Shards do not support --dev');
    const existing = findDeclaredDependency(original, name, shard);
    const bucket = shard ? 'shards' : this.options.dev ? 'devDependencies' : (existing?.bucket ?? 'dependencies');
    const stagedManifest = new DependencyMutator().addDependency(original, name, dependency, {
      bucket,
      public: this.options.public,
    });
    return new InstallCommand(this.root, {
      ...this.options,
      frozen: false,
      command: 'add',
      resolution: { originalManifest: original, stagedManifest },
    }).execute();
  }

  private async addLocal(): Promise<number> {
    const { spec, registry, pin, dev } = this.options;
    const invalid = (reason: string) => this.fail([createInvalidPackageSpecDiagnostic(spec, reason)]);
    if (registry || pin) return invalid('Local dependencies cannot use --registry or --pin.');
    const folder = resolve(this.root.initCwd ?? this.root.cwd, spec.replace(/^local:/, ''));
    const original = await readSelectedManifest(this.root);
    if (!original.ok) return this.fail(original.diagnostics);
    const source = await new ManifestReader().read(folder);
    if (!source.ok) return this.fail(source.diagnostics);
    const { name, kind } = source.value;
    const shard = kind === 'shard';
    if (
      kind === 'project' ||
      (this.options.shard && !shard) ||
      (original.value.kind === 'shard' && !shard) ||
      (shard && dev)
    )
      return invalid('Expected a local plugin or a shard in its matching dependency section.');
    const relativePath = relative(this.root.selection?.member?.directory ?? this.root.cwd, folder)
      .split(sep)
      .join('/');
    const path = relativePath && !relativePath.startsWith('../') ? './' + relativePath : relativePath;
    const existing = findDeclaredDependency(original.value, name, shard);
    const declaration = DependencySchema.safeParse({
      local: path,
      ...(existing?.dependency.path ? { path: existing.dependency.path } : {}),
    });
    if (!declaration.success) return invalid('Use a relative path to another package on the same drive.');
    const bucket = shard ? 'shards' : dev ? 'devDependencies' : (existing?.bucket ?? 'dependencies');
    const stagedManifest = new DependencyMutator().addDependency(original.value, name, declaration.data, {
      bucket,
      public: this.options.public,
    });
    return new InstallCommand(this.root, {
      ...this.options,
      frozen: false,
      command: 'add',
      resolution: { originalManifest: original.value, stagedManifest },
    }).execute();
  }

  private async addGit(): Promise<number> {
    const { spec: git, branch, commit, subdirectory, name: alias } = this.options;
    const invalid = (reason: string) => this.fail([createInvalidPackageSpecDiagnostic('Git dependency', reason)]);
    if (this.options.registry !== undefined)
      return invalid('--registry selects a registry package and cannot accompany a Git URL');
    const declaration = DependencySchema.safeParse({ git, branch, commit, subdirectory });
    if (!declaration.success) return invalid('Invalid Git URL, branch, commit, or repository-relative subdirectory');
    const original = await readSelectedManifest(this.root);
    if (!original.ok) return this.fail(original.diagnostics);
    try {
      const request = { url: git, branch, commit, subdirectory };
      if (original.value.kind === 'shard' && !this.options.shard) return invalid('Use --shard to add another shard.');
      const source = this.options.shard
        ? await acquireGitSource(request, { kind: 'shard' })
        : await acquireGitSource(request);
      const inferred =
        'descriptorName' in source ? source.descriptorName.replace(/\.uplugin$/i, '').toLowerCase() : undefined;
      const name = PackageNameSchema.safeParse(alias ?? source.manifest?.name ?? inferred);
      if (!name.success) return invalid('Supply a valid package name with --name');
      if (source.manifest && source.manifest.name !== name.data)
        return invalid('Package name must match the package manifest');
      const existing = findDeclaredDependency(original.value, name.data, this.options.shard);
      const bucket = this.options.shard
        ? 'shards'
        : this.options.dev
          ? 'devDependencies'
          : (existing?.bucket ?? 'dependencies');
      const stagedManifest = new DependencyMutator().addDependency(
        original.value,
        name.data,
        { ...declaration.data, path: existing?.dependency.path },
        { bucket, pin: this.options.pin, public: this.options.public },
      );
      return await new InstallCommand(this.root, {
        ...this.options,
        frozen: false,
        command: 'add',
        resolution: {
          originalManifest: original.value,
          stagedManifest,
          ...(this.options.shard ? { shardTargets: [name.data] } : { updateTargets: [name.data] }),
        },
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
    const manifestResult = await readSelectedManifest(this.root);
    if (!manifestResult.ok) return this.fail(manifestResult.diagnostics);
    const lockResult = await this.root.packageManifest.readLockfileOptional();
    if (!lockResult.ok) return this.fail(lockResult.diagnostics);
    const original = manifestResult.value;
    const parsedName = PackageNameSchema.safeParse(spec.org ? `@${spec.org}/${spec.name}` : spec.name);
    if (!parsedName.success)
      return this.fail([createInvalidPackageSpecDiagnostic(this.options.spec, 'Invalid package name')]);
    const name = parsedName.data;
    const declaredShard = findDeclaredDependency(original, name, true);
    const declaredPlugin = findDeclaredDependency(original, name);
    const prior = (this.options.shard ? declaredShard : (declaredPlugin ?? declaredShard))?.dependency;
    if (spec.range === undefined && this.options.registry === undefined && prior?.catalog !== undefined)
      return this.addReference(name, 'catalog:' + prior.catalog);
    // An existing shard can supply the registry alias. The selected registry determines the kind.
    const useShardRegistry = this.options.shard || (declaredShard !== undefined && !declaredPlugin);
    const registry = await resolvePackageRegistry(
      this.root,
      useShardRegistry ? undefined : original,
      name,
      this.options.registry ?? (useShardRegistry ? declaredShard?.dependency.registry : undefined),
    );
    if (!registry.ok) return this.fail(registry.diagnostics);
    const catalog = this.root.registryCore.getOrCreateRegistry(registry.value);
    if (!catalog.ok) return this.fail(catalog.diagnostics);
    const record = await catalog.value.getPackageManifest(name, registry.value);
    if (!record.ok) return this.fail(record.diagnostics);
    const shard = record.value.kind === 'shard';
    if (this.options.shard && !shard) return this.fail([createPackageKindMismatchDiagnostic(name, 'plugin')]);
    if (!shard && original.kind === 'shard')
      return this.fail([createInvalidPackageSpecDiagnostic(name, 'A shard can depend only on other shards.')]);
    if (shard && this.options.dev)
      return this.fail([createInvalidPackageSpecDiagnostic(name, 'Shards do not support --dev')]);
    const declared = shard ? declaredShard : declaredPlugin;
    const overrides = original.kind === 'project' ? original.overrides : undefined;
    const declaredOverride = overrides && Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    const override = declaredOverride?.linkOnly ? undefined : declaredOverride;
    const locked =
      !shard && lockResult.value && Object.hasOwn(lockResult.value.packages, name)
        ? lockResult.value.packages[name]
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
    const bucket = shard ? 'shards' : this.options.dev ? 'devDependencies' : (declared?.bucket ?? 'dependencies');
    const pin = this.options.pin;
    const mutator = new DependencyMutator();
    let stagedManifest = mutator.addDependency(original, name, dependency, {
      bucket,
      pin,
      public: this.options.public,
    });
    // Every direct requirement for a package must resolve to the selected source.
    for (const otherBucket of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const entries = original[otherBucket];
      if (shard || otherBucket === bucket || !entries || !Object.hasOwn(entries, name)) continue;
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
    if (
      !pin &&
      override &&
      !override.git &&
      this.options.registry &&
      (override.registry ?? DEFAULT_REGISTRY_ALIAS) !== registry.value
    ) {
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
      diagnostics: [
        ...manifestResult.diagnostics,
        ...lockResult.diagnostics,
        ...registry.diagnostics,
        ...catalog.diagnostics,
        ...record.diagnostics,
      ],
      resolution: {
        originalManifest: original,
        prefetchedPackage: { registry: registry.value, name, manifest: record.value },
        ...(!isDeepStrictEqual(stagedManifest, original) ? { stagedManifest } : {}),
        ...(newRoot && spec.range === undefined ? { bareAdd: { name, bucket, pin } } : {}),
        previousLockfile: lockResult.value,
        ...(shard ? { shardTargets: [name] } : { updateTargets: [name] }),
        newRoots: newRoot ? [name] : [],
        requiredVersions: requiredVersion === undefined ? undefined : { [name]: requiredVersion },
        nowMs,
        overrideCommand: releaseAgeOverrideCommand(
          'add',
          [
            this.options.spec,
            ...(this.options.public ? ['--public'] : []),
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

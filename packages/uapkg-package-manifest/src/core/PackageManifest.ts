import { isDeepStrictEqual } from 'node:util';
import { isWorkspace, prepareWorkspace, type WorkspaceContext } from '#package-manifest/workspaces/Workspace.ts';
import { DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE } from '@uapkg/common';
import { type PackageName, VersionRangeSchema } from '@uapkg/common-schema';
import type { ConfigInstance } from '@uapkg/config';
import {
  createDependencyNotFoundDiagnostic,
  createForbiddenOverridesDiagnostic,
  createIntegrityMismatchDiagnostic,
  createLockfileOutOfSyncDiagnostic,
  createManifestWriteErrorDiagnostic,
  TransactionFailure,
  reportRecoveryFailure,
  DiagnosticBag,
  fail,
  ok,
  type Result,
} from '@uapkg/diagnostics';
import { SOURCE_LOCKFILE_VERSION, splitOverrideSelector } from '@uapkg/package-manifest-schema';
import type { Dependency, LockDependency, Lockfile, Manifest, ProjectManifest } from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import type {
  ManifestInstallOptions,
  ManifestInstallReport,
  ResolvedGraph,
  ResolverOptions,
} from '#package-manifest/contracts/ManifestTypes.ts';
import { LockfileReader } from '#package-manifest/io/LockfileReader.ts';
import { LockfileSyncIssueWriter } from '#package-manifest/io/LockfileSyncIssueWriter.ts';
import { LockfileWriter } from '#package-manifest/io/LockfileWriter.ts';
import { ManifestReader } from '#package-manifest/io/ManifestReader.ts';
import { ManifestWriter } from '#package-manifest/io/ManifestWriter.ts';
import {
  type VendorJournalEdit,
  ManifestInstallWriter,
  recoverManifestTransactions,
} from '#package-manifest/io/ManifestInstallWriter.ts';
import { LockfileSync } from '#package-manifest/resolver/LockfileSync.ts';
import { omitFailedPatchPins, resolveProjectPatchLock } from '#package-manifest/patch/ProjectPatchLock.ts';
import { Resolver } from '#package-manifest/resolver/Resolver.ts';
import { type AddDependencyOptions, DependencyMutator } from '#package-manifest/core/DependencyMutator.ts';
import { type LockfileDiff, LockfileDiffer } from '#package-manifest/core/LockfileDiffer.ts';
import { LockfileSyncValidator } from '#package-manifest/core/LockfileSyncValidator.ts';
import { OutdatedChecker, type OutdatedEntry } from '#package-manifest/core/OutdatedChecker.ts';
import { WhyGraph, type WhyResult } from '#package-manifest/core/WhyGraph.ts';

export interface PackageManifestOptions {
  /** Absolute path to the directory containing `uapkg.json`. */
  readonly manifestRoot: string;
  /** The `RegistryCore` instance to use for registry operations. */
  readonly registryCore: RegistryCore;
  /** Optional `@uapkg/config` instance to share state. */
  readonly configInstance?: InstanceType<typeof ConfigInstance>;
  /** Override the configured package release age for this instance. */
  readonly minimumReleaseAge?: string;
}

interface PluginResolution {
  readonly name: PackageName;
  readonly allowAbsent: boolean;
  readonly chooseRegistrySource?: (
    previous: LockDependency,
    resolved: LockDependency,
  ) => Promise<'previous' | 'resolved'>;
}

function hasPackageChanges(diff: LockfileDiff): boolean {
  return (
    !!diff.experimentsChanged ||
    !!diff.workspacesChanged ||
    !!diff.shardsChanged ||
    diff.added.length > 0 ||
    diff.updated.length > 0 ||
    diff.removed.length > 0
  );
}

/**
 * High-level facade for working with `uapkg.json` and `uapkg.lock`.
 *
 * All operations execute relative to `manifestRoot`. Composes small,
 * single-responsibility collaborators (reader/writer, resolver, mutator,
 * differ, outdated-checker, why-graph). Never throws — all fallible paths
 * return a `Result<T>` carrying diagnostics.
 */
export class PackageManifest {
  private readonly manifestRoot: string;
  private readonly config?: InstanceType<typeof ConfigInstance>;
  private readonly minimumReleaseAge?: string;
  private readonly registryCore: RegistryCore;
  private readonly reader = new ManifestReader();
  private readonly writer = new ManifestWriter();
  private readonly lockReader = new LockfileReader();
  private readonly lockWriter = new LockfileWriter();
  private readonly installWriter = new ManifestInstallWriter();
  private readonly resolver: Resolver;
  private readonly lockSync = new LockfileSync();
  private readonly mutator = new DependencyMutator();
  private readonly differ = new LockfileDiffer();
  private readonly lockfileSyncValidator: LockfileSyncValidator;
  private readonly lockfileSyncIssueWriter = new LockfileSyncIssueWriter();
  private readonly outdated: OutdatedChecker;
  private readonly whyGraph = new WhyGraph();

  constructor(options: PackageManifestOptions) {
    this.manifestRoot = options.manifestRoot;
    this.registryCore = options.registryCore;
    this.config = options.configInstance;
    this.minimumReleaseAge = options.minimumReleaseAge;
    this.resolver = new Resolver(options.registryCore);
    this.outdated = new OutdatedChecker(options.registryCore);
    this.lockfileSyncValidator = new LockfileSyncValidator(
      options.registryCore,
      this.resolver,
      this.lockSync,
      this.differ,
      options.configInstance,
      this.manifestRoot,
    );
  }

  // -------------------------------------------------------------------
  // Read / Write
  // -------------------------------------------------------------------

  async readManifest(): Promise<Result<Manifest>> {
    return this.reader.read(this.manifestRoot);
  }

  async writeManifest(manifest: Manifest): Promise<Result<void>> {
    return this.installWriter.write(this.manifestRoot, [
      { name: 'uapkg.json', contents: this.writer.serialize(manifest) },
    ]);
  }

  async readLockfile(): Promise<Result<Lockfile>> {
    return this.lockReader.readRequired(this.manifestRoot);
  }

  async readLockfileOptional(): Promise<Result<Lockfile | null>> {
    return this.lockReader.readOptional(this.manifestRoot);
  }

  async writeLockfile(lockfile: Lockfile, vendor?: VendorJournalEdit): Promise<Result<void>> {
    return this.installWriter.write(this.manifestRoot, [
      { name: 'uapkg.lock', contents: this.lockWriter.serialize(lockfile) },
      ...(vendor ? [vendor] : []),
    ]);
  }

  // -------------------------------------------------------------------
  // Validation + resolution
  // -------------------------------------------------------------------

  async validate(): Promise<Result<Manifest>> {
    const bag = new DiagnosticBag();
    const readResult = await this.readManifest();
    if (!readResult.ok) return readResult;

    const manifest = readResult.value;
    if (manifest.kind === 'plugin' && 'overrides' in manifest) {
      bag.add(createForbiddenOverridesDiagnostic('plugin', this.manifestRoot));
    }

    return bag.hasErrors() ? bag.toFailure() : ok(manifest);
  }

  private resolutionOptions(manifest: Manifest, options: ResolverOptions) {
    const configuredAge = this.config?.get('packages.resolution.minimumReleaseAge');
    const configuredAgeForNewPackages = this.config?.get('packages.resolution.applyReleaseAgeToNewPackages');
    const configuredRegistry = this.config?.get('registry');
    return {
      ...options,
      workspace: this.manifestRoot,
      gitDefaultRegistry:
        options.gitDefaultRegistry ?? (typeof configuredRegistry === 'string' ? configuredRegistry : undefined),
      overrides: manifest.kind === 'project' ? (manifest.overrides ?? options.overrides) : options.overrides,
      minimumReleaseAge:
        options.minimumReleaseAge ??
        this.minimumReleaseAge ??
        (typeof configuredAge === 'string' ? configuredAge : DEFAULT_PACKAGE_MINIMUM_RELEASE_AGE),
      applyReleaseAgeToNewPackages: options.applyReleaseAgeToNewPackages ?? configuredAgeForNewPackages !== false,
      nowMs: options.nowMs ?? Date.now(),
    };
  }

  async resolve(options: ResolverOptions = {}): Promise<Result<ResolvedGraph>> {
    const manifest = await this.readManifest();
    if (!manifest.ok) return manifest;
    return this.resolver.resolve(manifest.value, this.resolutionOptions(manifest.value, options));
  }

  async install(
    options: ResolverOptions & Pick<ManifestInstallOptions, 'allowUnusedPatches'> = {},
  ): Promise<Result<Lockfile>> {
    const result = await this.installWithReport(options);
    return result.ok ? ok(result.value.lockfile, result.diagnostics) : result;
  }

  /** Select package versions using the requested manifest and the existing lockfile before saving any changes. */
  async installWithReport(options: ManifestInstallOptions = {}): Promise<Result<ManifestInstallReport>> {
    if (options.frozen && (options.allowUnusedPatches || options.ignorePatchFailures)) {
      const bag = new DiagnosticBag();
      bag.addError(
        'PROJECT_PATCH_FLAGS_FROZEN',
        'Frozen installs require every declared patch to match and apply. Remove --allow-unused-patches and --ignore-patch-failures when using --frozen.',
        {},
      );
      return bag.toFailure();
    }
    const recovery = await this.recoverBeforeMutation(options.preview);
    if (!recovery.ok) return recovery;
    return this.planInstall(options);
  }

  private async recoverBeforeMutation(preview = false): Promise<Result<void>> {
    try {
      await recoverManifestTransactions(this.manifestRoot, preview);
      return ok(undefined);
    } catch (error) {
      if (error instanceof TransactionFailure) {
        const bag = new DiagnosticBag();
        reportRecoveryFailure(bag, this.manifestRoot, error);
        return bag.toFailure();
      }
      return fail([
        createManifestWriteErrorDiagnostic(this.manifestRoot, error instanceof Error ? error.message : String(error)),
      ]);
    }
  }

  /** Resolve once without writing files. The caller commits these bytes with the plugin activation. */
  async preparePluginOperation(
    manifest: ProjectManifest,
    previousLockfile: Lockfile | null,
    name: PackageName,
    chooseRegistrySource?: PluginResolution['chooseRegistrySource'],
    allowAbsent = false,
  ): Promise<Result<Lockfile>> {
    const plan = await this.planInstall(
      { originalManifest: manifest, previousLockfile },
      { name, chooseRegistrySource, allowAbsent },
    );
    return plan.ok ? ok(plan.value.lockfile, plan.diagnostics) : plan;
  }

  private async planInstall(
    options: ManifestInstallOptions,
    operation?: PluginResolution,
  ): Promise<Result<ManifestInstallReport>> {
    const bag = new DiagnosticBag();
    bag.mergeArray(this.config?.getDiagnostics() ?? []);
    const snapshot = options.member ? undefined : (options.stagedManifest ?? options.originalManifest);
    const manifestResult = snapshot ? ok(snapshot) : await this.readManifest();
    bag.mergeArray(manifestResult.diagnostics);
    if (!manifestResult.ok || bag.hasErrors()) return bag.toFailure();
    let manifest = manifestResult.value;
    let workspaces: WorkspaceContext | undefined;
    if (isWorkspace(manifest) || options.member) {
      try {
        workspaces = await prepareWorkspace(this.manifestRoot, manifest, options.previousLockfile, options);
        bag.mergeArray(workspaces.diagnostics);
      } catch (error) {
        bag.addError('WORKSPACE_INVALID', error instanceof Error ? error.message : String(error), {
          root: this.manifestRoot,
        });
        return bag.toFailure();
      }
    }
    const selectedMember = workspaces?.members.find((item) => item.original.name === options.member);
    const policy = this.resolutionOptions(manifest, { ...options, workspaces });

    if (options.frozen) {
      const links = Object.entries(manifest.kind === 'project' ? (manifest.overrides ?? {}) : {}).flatMap(
        ([name, override]) => (override.link ? [{ name, folder: override.link }] : []),
      );
      if (links.length) {
        bag.addError(
          'LINK_OVERRIDE_FROZEN',
          [
            'Frozen installs use the sources in uapkg.lock. Unlink the local folders and retry.',
            ...links.map(({ name, folder }) =>
              splitOverrideSelector(name)
                ? `  ${name} → ${folder}    uapkg unlink ${/\s/.test(name) ? JSON.stringify(name) : name}`
                : `  ${JSON.stringify(name)} → ${folder}    Remove this invalid package name from overrides in uapkg.json.`,
            ),
          ].join('\n'),
          { ...(links.length === 1 && { packageName: links[0]!.name }), links },
        );
        return bag.toFailure();
      }
      const locked = await this.readLockfile();
      bag.mergeArray(locked.diagnostics);
      if (!locked.ok) return bag.toFailure();
      const sync = await this.checkLockedManifest(manifest, locked.value, policy);
      bag.mergeArray(sync.diagnostics);
      return bag.toResult({
        manifest,
        ...(workspaces ? { workspaces } : {}),
        lockfile: locked.value,
        previousLockfile: locked.value,
        minimumReleaseAge: policy.minimumReleaseAge,
        heldBack: [],
      });
    }

    const relaxedPatches = options.allowUnusedPatches || options.ignorePatchFailures;
    const lockSnapshot =
      options.previousLockfile !== undefined && !relaxedPatches
        ? ok({ lockfile: options.previousLockfile, contents: undefined })
        : await this.lockReader.readSnapshot(this.manifestRoot, { warnIfMissing: false });
    bag.mergeArray(lockSnapshot.diagnostics);
    if (!lockSnapshot.ok) return bag.toFailure();
    const previous = lockSnapshot.value.lockfile;
    if (
      relaxedPatches &&
      options.previousLockfile !== undefined &&
      (options.previousLockfile?.lockfileVersion !== previous?.lockfileVersion ||
        !isDeepStrictEqual(options.previousLockfile?.lifecycleRuntimes, previous?.lifecycleRuntimes) ||
        (previous && hasPackageChanges(this.differ.diff(options.previousLockfile, previous))))
    ) {
      bag.add(
        createManifestWriteErrorDiagnostic(
          this.manifestRoot,
          'The lockfile changed before installation. Retry the command.',
        ),
      );
      return bag.toFailure();
    }

    const graph = await this.resolver.resolve(manifest, { ...policy, previousLockfile: previous });
    bag.mergeArray(graph.diagnostics);
    if (!graph.ok) return bag.toFailure();

    const upstream = this.lockSync.buildLockfile(graph.value, previous);
    const selected = operation && upstream.packages[operation.name];
    const old = operation && previous?.packages[operation.name];
    let acceptedRegistryChange = false;
    if (
      operation?.chooseRegistrySource &&
      selected &&
      old &&
      !selected.local &&
      !old.local &&
      !selected.git &&
      !old.git &&
      old.registry === selected.registry &&
      old.version === selected.version &&
      (old.integrity !== selected.integrity || old.gitTree !== selected.gitTree)
    ) {
      try {
        const source = await operation.chooseRegistrySource(old, selected);
        if (source === 'previous') {
          upstream.packages[operation.name] = { ...selected, integrity: old.integrity, gitTree: old.gitTree };
        } else acceptedRegistryChange = true;
      } catch (error) {
        bag.addError('PLUGIN_REGISTRY_SOURCE_CHANGED', error instanceof Error ? error.message : String(error), {
          packageName: operation.name,
        });
        return bag.toFailure();
      }
    }
    const patched = await resolveProjectPatchLock(
      this.manifestRoot,
      manifest,
      upstream,
      previous,
      this.registryCore,
      options.allowUnusedPatches ? 'allow-unused' : 'refresh',
      operation,
    );
    bag.mergeArray(patched.diagnostics);
    if (!patched.ok) return bag.toFailure();
    const lockfile = patched.value;
    const diff = this.differ.diff(previous, lockfile);
    // Updating a dependency can change a package's lockfile entry even when the package itself stays at the same version.
    // For the same package version from the same registry, the archive hash and Git tree must still match.
    for (const { name, previous: before, current: after } of diff.updated) {
      if (
        !before ||
        !after ||
        (acceptedRegistryChange && name === operation?.name) ||
        before.local ||
        after.local ||
        before.git ||
        after.git ||
        before.registry !== after.registry ||
        before.version !== after.version
      )
        continue;
      if (before.integrity !== after.integrity) {
        bag.add(createIntegrityMismatchDiagnostic(`${name}@${after.version}`, before.integrity, after.integrity));
      }
      if (before.gitTree !== after.gitTree) {
        bag.add(
          createIntegrityMismatchDiagnostic(
            `${name}@${after.version} Git tree`,
            before.gitTree ?? '(absent)',
            after.gitTree ?? '(absent)',
          ),
        );
      }
    }
    if (bag.hasErrors()) return bag.toFailure();

    if (options.bareAdd) {
      const { name, bucket, pin } = options.bareAdd;
      const owner = selectedMember?.original ?? manifest;
      const declarations: Record<string, Dependency> | undefined = owner[bucket];
      const shardEdges = selectedMember ? lockfile.workspaces?.members[owner.name]?.shards : lockfile.rootShards;
      const entry = shardEdges?.[name] ? lockfile.shards?.[shardEdges[name]] : lockfile.packages[name];
      // Save the original request. Saving a replacement here could select a different override on the next install.
      const selectedVersion =
        entry?.overrideInputs?.[
          selectedMember
            ? owner.kind === 'shard'
              ? 'shard:' + lockfile.workspaces?.members[owner.name]?.shardId
              : 'plugin:' + owner.name
            : 'root'
        ] ?? entry?.version;
      if (!declarations || !Object.hasOwn(declarations, name) || !selectedVersion) {
        bag.add(createDependencyNotFoundDiagnostic(name));
        return bag.toFailure();
      }
      const version = VersionRangeSchema.parse(`^${selectedVersion}`);
      const stagedManifest = this.mutator.addDependency(
        owner,
        name,
        { ...declarations[name], version },
        { bucket, pin },
      );
      // Member integrity and workspace metadata must describe the saved range, never the temporary wildcard.
      if (workspaces) return this.planInstall({ ...options, bareAdd: undefined, stagedManifest }, operation);
      manifest = stagedManifest;
    }

    const writeManifest = options.stagedManifest !== undefined || options.bareAdd !== undefined;
    const writeLock = !previous || lockfile.lockfileVersion !== previous.lockfileVersion || hasPackageChanges(diff);
    const canIgnoreFailures =
      options.ignorePatchFailures &&
      [...Object.values(lockfile.packages), ...Object.values(lockfile.shards ?? {})].some((entry) => entry.patch);
    let commitFiles: ManifestInstallReport['commitFiles'];
    if (!operation && !options.preview && (writeManifest || writeLock || canIgnoreFailures)) {
      const writeFiles = async (
        ignoredPatchFailures: readonly string[] = [],
        shardTransaction?: string,
        vendor?: (lock: Lockfile) => VendorJournalEdit,
      ): Promise<Result<void>> => {
        let finalLock = lockfile;
        let saveLock = writeLock;
        if (ignoredPatchFailures.length) {
          if (!canIgnoreFailures)
            return fail([
              createManifestWriteErrorDiagnostic(
                this.manifestRoot,
                'This installation requires all matching patches to apply.',
              ),
            ]);
          const fallback = omitFailedPatchPins(lockfile, ignoredPatchFailures);
          if (!fallback.ok) return fallback;
          finalLock = fallback.value;
          saveLock = !previous || hasPackageChanges(this.differ.diff(previous, finalLock));
        }
        const expected = relaxedPatches || workspaces ? lockSnapshot.value.contents : undefined;
        // A retry may fail the same patch again. Check that the unchanged lock still describes the fallback.
        const lockContents = saveLock
          ? this.lockWriter.serialize(finalLock)
          : ignoredPatchFailures.length
            ? expected
            : undefined;
        const files = [
          ...(writeManifest
            ? [
                selectedMember
                  ? {
                      name: `${selectedMember.path}/uapkg.json` as const,
                      contents: this.writer.serialize(selectedMember.original),
                      expected: selectedMember.contents,
                    }
                  : { name: 'uapkg.json' as const, contents: this.writer.serialize(manifest) },
              ]
            : []),
          ...(vendor ? [vendor(finalLock)] : []),
          ...(lockContents != null ? [{ name: 'uapkg.lock' as const, contents: lockContents, expected }] : []),
        ];
        return files.length ? this.installWriter.write(this.manifestRoot, files, shardTransaction) : ok(undefined);
      };
      if (
        options.deferProjectWrites ||
        canIgnoreFailures ||
        (options.deferGitWrites &&
          (options.deferVendorWrites ||
            (manifest.kind === 'project' && manifest.vendor) ||
            lockfile.shards ||
            previous?.shards ||
            lockfile.lockfileVersion >= SOURCE_LOCKFILE_VERSION ||
            (previous?.lockfileVersion ?? 0) >= SOURCE_LOCKFILE_VERSION ||
            options.allowUnusedPatches ||
            [...Object.values(lockfile.packages), ...Object.values(previous?.packages ?? {})].some(
              (entry) => entry.git !== undefined || entry.patch !== undefined,
            ) ||
            (manifest.kind === 'project' && Object.values(manifest.overrides ?? {}).some((override) => override.link))))
      ) {
        commitFiles = writeFiles;
      } else {
        const write = await writeFiles();
        bag.mergeArray(write.diagnostics);
        if (!write.ok) return bag.toFailure();
      }
    }
    return bag.toResult({
      manifest,
      previousLockfile: previous,
      lockfile,
      ...(workspaces ? { workspaces } : {}),
      minimumReleaseAge: policy.minimumReleaseAge,
      heldBack: graph.value.heldBack,
      ...(commitFiles ? { commitFiles } : {}),
    });
  }

  // -------------------------------------------------------------------
  // Mutation — delegates to DependencyMutator, persists via writer.
  // -------------------------------------------------------------------

  /** Add or replace a dependency and persist `uapkg.json`. */
  async addDependency(name: string, dep: Dependency, options: AddDependencyOptions = {}): Promise<Result<Manifest>> {
    const recovery = await this.recoverBeforeMutation();
    if (!recovery.ok) return recovery;
    const readResult = await this.readManifest();
    if (!readResult.ok) return readResult;
    const next = this.mutator.addDependency(readResult.value, name, dep, options);
    const writeResult = await this.writeManifest(next);
    if (!writeResult.ok) return writeResult as Result<never>;
    return ok(next);
  }

  /** Remove a dependency from every bucket and persist `uapkg.json`. */
  async removeDependency(name: string): Promise<Result<Manifest>> {
    const recovery = await this.recoverBeforeMutation();
    if (!recovery.ok) return recovery;
    const bag = new DiagnosticBag();
    const readResult = await this.readManifest();
    if (!readResult.ok) return readResult;
    const removed = this.mutator.removeDependency(readResult.value, name);
    if (!removed.removed) {
      bag.add(createDependencyNotFoundDiagnostic(name));
    }

    const writeResult = await this.writeManifest(removed.manifest);
    if (!writeResult.ok) return writeResult as Result<never>;
    return bag.toResult(removed.manifest);
  }

  // -------------------------------------------------------------------
  // Reports
  // -------------------------------------------------------------------

  diffLockfile(previous: Lockfile | null, current: Lockfile): LockfileDiff {
    return this.differ.diff(previous, current);
  }

  async checkOutdated(member?: string, allMembers?: boolean): Promise<Result<OutdatedEntry[]>> {
    const bag = new DiagnosticBag();
    const manifestResult = await this.readManifest();
    if (!manifestResult.ok) return manifestResult as Result<never>;
    const lockResult = await this.getLockfileForReadOnly();
    if (!lockResult.ok) return lockResult as Result<never>;
    bag.mergeArray(lockResult.diagnostics);

    let context: WorkspaceContext | undefined;
    if (isWorkspace(manifestResult.value)) {
      try {
        context = await prepareWorkspace(this.manifestRoot, manifestResult.value, lockResult.value);
      } catch (error) {
        bag.addError('WORKSPACE_INVALID', error instanceof Error ? error.message : String(error), {
          root: this.manifestRoot,
        });
        return bag.toFailure();
      }
      bag.mergeArray(context.diagnostics);
    }
    const outdatedResult = await this.outdated.check(
      context?.manifest ?? manifestResult.value,
      lockResult.value,
      context,
      member,
      allMembers,
    );
    if (!outdatedResult.ok) {
      bag.mergeArray(outdatedResult.diagnostics);
      return bag.toFailure();
    }
    return bag.toResult(outdatedResult.value);
  }

  async explainWhy(target: PackageName, member?: string, allMembers?: boolean): Promise<Result<WhyResult>> {
    const bag = new DiagnosticBag();
    const lockResult = await this.readLockfileOptional();
    if (!lockResult.ok) return lockResult as Result<never>;
    bag.mergeArray(lockResult.diagnostics);

    const graphResult = await this.resolve({ previousLockfile: lockResult.value, ignoreReleaseAge: true });
    if (!graphResult.ok) return graphResult as Result<never>;
    bag.mergeArray(graphResult.diagnostics);
    return bag.toResult(this.whyGraph.explain(graphResult.value, target, member, allMembers));
  }

  async getLockfileForReadOnly(): Promise<Result<Lockfile>> {
    const bag = new DiagnosticBag();
    const lockResult = await this.readLockfileOptional();
    if (!lockResult.ok) return lockResult as Result<never>;
    bag.mergeArray(lockResult.diagnostics);

    if (lockResult.value !== null) {
      return bag.toResult(lockResult.value);
    }

    // This report only lists available versions, so it can include releases still in their cooldown period.
    const manifest = await this.readManifest();
    if (!manifest.ok) return manifest;
    const resolveResult = await this.resolver.resolve(
      manifest.value,
      this.resolutionOptions(manifest.value, { ignoreReleaseAge: true }),
    );
    if (!resolveResult.ok) {
      bag.mergeArray(resolveResult.diagnostics);
      return bag.toFailure();
    }

    const upstream = this.lockSync.buildLockfile(resolveResult.value);
    const patched = await resolveProjectPatchLock(this.manifestRoot, manifest.value, upstream, null, this.registryCore);
    bag.mergeArray(patched.diagnostics);
    return patched.ok ? bag.toResult(patched.value) : bag.toFailure();
  }

  async validateLockfileSync(lockfile: Lockfile): Promise<Result<void>> {
    const manifestResult = await this.readManifest();
    if (!manifestResult.ok) return manifestResult as Result<never>;
    return this.checkLockedManifest(manifestResult.value, lockfile);
  }

  private async checkLockedManifest(
    manifest: Manifest,
    lockfile: Lockfile,
    options?: ResolverOptions,
  ): Promise<Result<void>> {
    const bag = new DiagnosticBag();
    const validation = await this.lockfileSyncValidator.collectIssues(manifest, lockfile, bag, options);
    // Registry access errors already fail the result through the diagnostic bag.
    // Only report a lock discrepancy when there is independent evidence of one.
    const issues = bag.hasErrors() ? validation.filter((issue) => issue.code !== 'REGISTRY_UNREACHABLE') : validation;
    if (issues.length === 0) return bag.toResult(undefined);
    if (issues.some((issue) => issue.code === 'PROJECT_PATCH_INVALID' || issue.code === 'LOCKFILE_PATCH_MISMATCH')) {
      for (const issue of issues) bag.addError(issue.code, issue.message, { packageName: issue.packageName });
      return bag.toFailure();
    }

    const logResult = await this.lockfileSyncIssueWriter.write(this.manifestRoot, issues);
    bag.mergeArray(logResult.diagnostics);
    bag.add(
      logResult.ok
        ? createLockfileOutOfSyncDiagnostic(issues.slice(0, 3), issues.length, logResult.value)
        : createLockfileOutOfSyncDiagnostic(issues, issues.length),
    );

    return bag.toFailure();
  }
}

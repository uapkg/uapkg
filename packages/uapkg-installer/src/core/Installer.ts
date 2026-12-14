import { resolve, sep } from 'node:path';
import { cp, lstat, readdir, rm, stat, unlink } from 'node:fs/promises';
import { projectStateDirectory } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { assertPatchOutsidePluginDirectories, patchBase, readProjectPatch } from '@uapkg/package-manifest';
import { applyPluginPatch, PatchConflictError } from '#installer/patch/ApplyPluginPatch.ts';
import type { ConfigInstance } from '@uapkg/config';
import { type Diagnostic, DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import {
  defaultPluginInstallPath,
  type LockDependency,
  type LockedPatch,
  type Lockfile,
} from '@uapkg/package-manifest-schema';
import type { RegistryCore } from '@uapkg/registry-core';
import pLimit from 'p-limit';
import type {
  InstallAction,
  InstallPackageObservation,
  InstallerOptions,
  InstallReport,
  PackageInstallOutcome,
  VerifiedRelease,
} from '#installer/contracts/InstallerTypes.ts';
import { VerifiedReleaseStore } from '#installer/core/VerifiedReleaseStore.ts';
import type { DownloadStatusSnapshot } from '#installer/contracts/StatusStreamTypes.ts';
import { NoMarkerPolicy } from '#installer/safety/NoMarkerPolicy.ts';
import { SafetyPolicyRegistry } from '#installer/safety/SafetyPolicyRegistry.ts';
import { SlotTable } from '#installer/status/SlotTable.ts';
import { StatusStream } from '#installer/status/StatusStream.ts';
import { ClaimsVerifier, type ClaimsVerificationInput } from '#installer/core/ClaimsVerifier.ts';
import { DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
import { ActivePluginLinkError, LocalPluginLinks, withManagedPluginEntry } from '#installer/core/LocalPluginLinks.ts';
import {
  checkoutDescriptor,
  lockedPlugin,
  pluginInstallPath,
  readPluginPackageName,
} from '#installer/core/LocalPluginCheckout.ts';
import { InstallPlanner } from '#installer/core/InstallPlanner.ts';
import { IntegrityVerifier } from '#installer/core/IntegrityVerifier.ts';
import { PackageDownloader } from '#installer/core/PackageDownloader.ts';
import { PackageExtractor } from '#installer/core/PackageExtractor.ts';
import { PackageRemover } from '#installer/core/PackageRemover.ts';

import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { changePluginTree, PluginTreeConflict, type OwnedFiles } from '#installer/core/ManagedPluginTree.ts';
import { recoverPluginTransactions } from '#installer/core/PluginTransaction.ts';

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.diagnostics.map((entry) => entry.message).join('\n'));
  return result.value;
}

interface ExecutionRuntime {
  readonly descriptors: Map<string, string>;
  readonly slots: SlotTable;
  readonly stream: StatusStream;
}

export interface InstallerConstructorOptions {
  readonly registryCore: RegistryCore;
  readonly config: InstanceType<typeof ConfigInstance>;
  readonly observePackage?: (observation: InstallPackageObservation) => void;
}

/**
 * Physical installation orchestrator. Owns the collaborators but is not a
 * god-class — each step delegates to a single-responsibility module.
 *
 * Public surface:
 *   - execute(lockfile, previous?) → Result<InstallReport>
 *   - getStatusStream() → AsyncIterable<DownloadStatusSnapshot>
 *
 * Installation is verification-gated and partial: a package activates only
 * after exact byte-size, SHA-256, and packaged-manifest claims verification,
 * its outgoing dependency edges are trusted only after it verifies, and a
 * failed branch is reported without blocking unrelated verified branches.
 *
 * Concurrency is read from `network.maxConcurrentDownloads` in config;
 * retries/timeout from `network.retries` / `network.timeout`.
 *
 * Emits no console output. Progress flows through the status stream.
 */
export class Installer {
  private readonly inspector = new DiskStateInspector();
  private readonly releases = new VerifiedReleaseStore();
  private readonly planner: InstallPlanner;
  private readonly downloader = new PackageDownloader();
  private readonly verifier = new IntegrityVerifier();
  private readonly claimsVerifier = new ClaimsVerifier();
  private readonly extractor = new PackageExtractor();
  private readonly remover = new PackageRemover();
  private readonly safety = new SafetyPolicyRegistry();

  private stream: StatusStream | null = null;
  private pendingRuntime?: ExecutionRuntime;

  constructor(private readonly deps: InstallerConstructorOptions) {
    this.planner = new InstallPlanner(deps.registryCore);
    this.safety.register(new NoMarkerPolicy());
  }

  /** Expose the registry so consumers can register additional policies. */
  get safetyRegistry(): SafetyPolicyRegistry {
    return this.safety;
  }

  /** Inspect an existing activation without performing an installation or invoking any package code. */
  async getVerifiedRelease(
    lockfile: Lockfile,
    workspace: string,
    name: string,
    manifest?: InstallerOptions['manifest'],
  ): Promise<VerifiedRelease> {
    const item = lockedPlugin(lockfile, name);
    const registry = item.git ? undefined : this.deps.registryCore.getOrCreateRegistry(item.registry);
    if (registry && !registry.ok)
      throw new Error(registry.diagnostics.map((diagnostic) => diagnostic.message).join(' '));
    if (
      manifest?.kind === 'project' &&
      manifest.overrides &&
      Object.hasOwn(manifest.overrides, name) &&
      manifest.overrides[name]?.local
    ) {
      throw new Error(
        `uapkg.json links ${name} to a local folder. Run "uapkg unlink ${name}" to use its installed version. The folder keeps your edits.`,
      );
    }
    const inspected = await this.inspector.inspect(workspace, { ...lockfile, packages: { [name]: item } }, manifest);
    const state = inspected.ok && inspected.value.get(name as InstallAction['packageName']);
    if (state && (item.git || (state.installedName === name && state.installedVersion === item.version))) {
      const release = this.releases.release(workspace, name, item, registry?.value.id, state.path);
      const retained = await this.releases.retained(workspace, release);
      if (retained) return retained;
    }
    throw new Error(
      `uapkg could not verify an installation of ${name}@${item.git?.commit ?? item.version} in "${workspace}".\nRun "uapkg install" there, then retry this command.`,
    );
  }

  withVerifiedSnapshot<T>(release: VerifiedRelease, use: (root: string) => Promise<T>): Promise<T> {
    return this.releases.withSnapshot(release, use);
  }

  /** Use the immutable upstream identity even while patch application is suspended for local development. */
  async getLinkReference(
    workspace: string,
    lockfile: Lockfile,
    name: string,
    manifest?: InstallerOptions['manifest'],
    verifyPayload = false,
  ) {
    const installPath = pluginInstallPath(name, lockfile, manifest);
    const entry = lockfile.packages[PackageNameSchema.parse(name)];
    const registry = entry.git ? undefined : unwrap(this.deps.registryCore.getOrCreateRegistry(entry.registry));
    const release = this.releases.release(workspace, name, entry, registry?.id, installPath);
    const upstream = JSON.stringify([release.registryId, release.version, release.integrity]);
    if (verifyPayload) {
      // A checkout suspends any saved patch. Verify its actual upstream descriptor before activating the link.
      const pristine = { ...lockfile, packages: { ...lockfile.packages, [name]: { ...entry, patch: undefined } } };
      const descriptor = await this.withLockedPluginSnapshot(
        workspace,
        pristine,
        name,
        checkoutDescriptor,
        installPath,
        true,
      );
      return { descriptor, registryId: release.registryId, upstream };
    }
    let descriptor =
      entry.git?.descriptor ??
      (await new LocalPluginLinks().retainedDescriptor({ workspace, name, lockfile, installPath }, upstream));
    if (!descriptor) {
      try {
        descriptor = await this.releases.withSnapshot(release, checkoutDescriptor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const upstream = { ...lockfile, packages: { ...lockfile.packages, [name]: { ...entry, patch: undefined } } };
        descriptor = await this.withLockedPluginSnapshot(workspace, upstream, name, checkoutDescriptor, installPath);
      }
    }
    return { descriptor, registryId: release.registryId, upstream };
  }

  async choosePluginRegistrySource(
    workspace: string,
    name: string,
    previous: LockDependency,
    force: boolean,
  ): Promise<'previous' | 'resolved'> {
    if (force) return 'resolved';
    const packageName = PackageNameSchema.parse(name);
    const registry = unwrap(this.deps.registryCore.getOrCreateRegistry(previous.registry));
    const release = this.releases.release(workspace, name, previous, registry.id, defaultPluginInstallPath(name));
    const meta = unwrap(await this.planner.fetchAssetMeta(previous, packageName));
    const cached = await this.verifiedCachedArchive(release, {
      packageName,
      version: previous.version,
      archivePath: release.archivePath,
      registryEntry: meta.registryEntry,
      registryType: meta.registryType,
    });
    if (cached) return 'previous';
    throw new Error(
      `Registry "${previous.registry}" changed the source for ${name}@${previous.version}.\nuapkg could not verify a cached copy of the original archive.\nTo use the registry's current archive, retry this command with --force. uapkg will verify it before updating uapkg.lock.`,
    );
  }

  private async verifiedCachedArchive(release: VerifiedRelease, claims: ClaimsVerificationInput): Promise<boolean> {
    const exists = await stat(release.archivePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!exists?.isFile()) return false;
    const integrity = await this.verifier.verify(claims.packageName, release.archivePath, release.integrity);
    return integrity.ok && (await this.claimsVerifier.verify(claims)).ok;
  }

  getInstalledFiles(workspace: string, release: VerifiedRelease): Promise<OwnedFiles> {
    return this.releases.ownedFiles(workspace, release.packageName, release.installedPath);
  }

  /** Capture changes in place. The receipt describes the saved patch, leaving unselected working files unowned or dirty. */
  async recordCapturedPatch(
    workspace: string,
    release: VerifiedRelease,
    next: LockDependency,
    files: OwnedFiles,
    action: 'update' | 'remove' = 'update',
  ) {
    const retained = await this.releases.retained(workspace, release);
    if (retained?.activationId !== release.activationId)
      throw new Error(
        `${release.packageName} changed while uapkg was ${action === 'remove' ? 'removing' : 'saving'} the patch.\nReview the edits with "uapkg patch status ${release.packageName}", then retry "uapkg patch ${action} ${release.packageName}".`,
      );
    await this.releases.record(workspace, { ...release, patch: next.patch }, files);
  }

  /** Revert only the files affected by the installed patch. Commit the receipt with the project edits. */
  async removeInstalledPatch(
    workspace: string,
    name: string,
    lock: Lockfile,
    manifest: NonNullable<InstallerOptions['manifest']>,
    options: {
      dryRun: boolean;
      force: boolean;
      selectedPaths?: ReadonlySet<string>;
      remainingPatch?: { text: string; lock: LockedPatch };
      onDiscardEdit?: (path: string) => void;
      onChange?: (path: string, action: 'delete' | 'write') => void;
    },
    commit: (record: () => Promise<void>) => Promise<void>,
  ): Promise<boolean> {
    const path = await workspaceInstallPath(workspace, pluginInstallPath(name, lock, manifest));
    const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!exists) {
      if (!options.dryRun) await commit(async () => {});
      return false;
    }
    const revert = async () => {
      const installedName = await readPluginPackageName(path);
      if (installedName && installedName !== name)
        throw new Error(
          `"${path}" contains a different plugin named "${installedName}". Use the installed folder for ${name} before removing its patch.`,
        );
      const release = await this.getVerifiedRelease(lock, workspace, name, manifest);
      const owned = await this.getInstalledFiles(workspace, release);
      const entry = lockedPlugin(lock, name);
      const selectedPaths = options.selectedPaths;
      await this.withVerifiedSnapshot(release, async (upstream) => {
        if (options.remainingPatch)
          await applyPluginPatch(upstream, options.remainingPatch.text, patchBase(name, entry, release.registryId));
        await changePluginTree(
          path,
          owned,
          upstream,
          async (files) =>
            commit(() =>
              this.recordCapturedPatch(
                workspace,
                release,
                { ...entry, patch: options.remainingPatch?.lock },
                files,
                'remove',
              ),
            ),
          {
            dryRun: options.dryRun,
            discardConflictingEdits: options.force,
            onDiscardEdit: options.onDiscardEdit,
            onChange: options.onChange,
            checkChangedPath:
              selectedPaths &&
              ((path) => {
                if (!selectedPaths.has(path))
                  throw new Error(
                    `The saved patch also changed "${path}" outside the selected files. Run "uapkg install" to apply the project's patch, then retry the removal.`,
                  );
              }),
          },
          { workspace, packageName: name },
        );
      });
      return true;
    };
    try {
      return options.dryRun ? await revert() : await withManagedPluginEntry(workspace, name, revert);
    } catch (error) {
      if (!(error instanceof PluginTreeConflict)) throw error;
      const files = error.paths.map((item) => '  ' + item).join('\n');
      if (!error.canDiscard)
        throw new Error(
          `Removing the patch for ${name} would replace a directory, link or special file at:\n${files}\nUse ordinary plugin files at these paths, then retry.`,
          { cause: error },
        );
      const retry = options.selectedPaths
        ? `To discard those edits, repeat the command with the same file selection and --force${options.dryRun ? ', omitting --dry-run' : ''}.`
        : `Run "uapkg patch remove ${name} --force" to discard those edits and remove the patch.`;
      throw new Error(
        `Removing ${options.selectedPaths ? 'the selected patch entries' : 'the patch'} for ${name} would discard installed edits in:\n${files}\n${retry}`,
        {
          cause: error,
        },
      );
    }
  }

  /** Prepare the managed replacement privately, while the game still has its working link. */
  async withLockedPluginSnapshot<T>(
    workspace: string,
    lock: Lockfile,
    name: string,
    use: (root: string, release: VerifiedRelease) => Promise<T>,
    installPath?: string,
    allowVerifiedCache = false,
  ): Promise<T> {
    const packageName = PackageNameSchema.parse(name);
    const entry = lockedPlugin(lock, packageName);
    const registry = entry.git ? undefined : unwrap(this.deps.registryCore.getOrCreateRegistry(entry.registry));
    const release = this.releases.release(
      workspace,
      name,
      entry,
      registry?.id,
      installPath ?? entry.git?.path ?? defaultPluginInstallPath(name),
    );
    if (!entry.git) {
      const meta = unwrap(await this.planner.fetchAssetMeta(entry, packageName));
      const input = {
        packageName,
        version: entry.version,
        archivePath: release.archivePath,
        registryEntry: meta.registryEntry,
        registryType: meta.registryType,
      };
      const changed =
        meta.registryEntry.releaseFiles.package.integrity.hash !== entry.integrity ||
        meta.registryEntry.gitTree !== entry.gitTree;
      if (changed) {
        if (!allowVerifiedCache || !(await this.verifiedCachedArchive(release, input)))
          throw new Error(
            `Registry "${entry.registry}" changed the source for ${name}@${entry.version}. Retry with --force to verify and use its current archive.`,
          );
      } else {
        const cached = await stat(release.archivePath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return undefined;
        });
        if (!cached || !(await this.verifyRegistryArchive(input, entry.integrity, cached.size)).ok) {
          const downloaded = unwrap(
            await this.downloader.download(name, meta.downloadUrl, {
              retries: this.readNumber('network.retries', 2),
              timeoutMs: this.readNumber('network.timeout', 300) * 1000,
            }),
          );
          try {
            unwrap(
              await this.verifyRegistryArchive(
                { ...input, archivePath: downloaded.tempPath },
                entry.integrity,
                (await stat(downloaded.tempPath)).size,
              ),
            );
            await this.releases.keepArchive(release, downloaded.tempPath);
          } finally {
            await this.safeUnlink(downloaded.tempPath);
          }
        }
      }
    }
    return this.releases.withSnapshot(release, async (root) => {
      await this.patchStagedPlugin(workspace, root, release, entry);
      return use(root, release);
    });
  }

  private async verifyRegistryArchive(
    input: ClaimsVerificationInput,
    integrity: LockDependency['integrity'],
    bytes: number,
  ): Promise<Result<void>> {
    const expected = input.registryEntry.releaseFiles.package.integrity.size;
    if (bytes !== expected) {
      const bag = new DiagnosticBag();
      bag.addError(
        'INSTALL_SIZE_MISMATCH',
        `Artifact for "${input.packageName}" is ${bytes} bytes but the registry declares ${expected}.`,
        { packageName: input.packageName, expected, actual: bytes },
      );
      return bag.toFailure();
    }
    const verified = await this.verifier.verify(input.packageName, input.archivePath, integrity);
    return verified.ok ? this.claimsVerifier.verify(input) : verified;
  }

  private async patchStagedPlugin(
    workspace: string,
    root: string,
    release: VerifiedRelease,
    entry: LockDependency,
    checkRemainingEntriesOnConflict = false,
  ) {
    const locked = entry.patch;
    if (!locked) return;
    const saved = await readProjectPatch(workspace, locked.path);
    const binaries = Object.entries(saved.binaryDigests);
    if (
      saved.digest !== locked.digest ||
      saved.base.registryId !== locked.registryId ||
      binaries.length !== Object.keys(locked.binaryDigests).length ||
      binaries.some(([file, hash]) => !Object.hasOwn(locked.binaryDigests, file) || locked.binaryDigests[file] !== hash)
    )
      throw new Error(
        `Patch "${locked.path}" changed while preparing ${release.packageName}. Run "uapkg install" to verify the current file and update uapkg.lock.`,
      );
    await applyPluginPatch(
      root,
      saved.text,
      patchBase(release.packageName, entry, release.registryId),
      checkRemainingEntriesOnConflict,
    );
  }

  getStatusStream(): AsyncIterable<DownloadStatusSnapshot> {
    if (!this.stream) {
      // A subscriber may attach before the first execution starts.
      this.pendingRuntime = this.createExecutionRuntime(this.readMaxConcurrent());
      this.stream = this.pendingRuntime.stream;
    }
    return this.stream;
  }

  async execute(
    lockfile: Lockfile,
    previousLockfile: Lockfile | null,
    options: InstallerOptions,
  ): Promise<Result<InstallReport>> {
    const maxConcurrent = this.readMaxConcurrent();
    const runtime = this.pendingRuntime ?? this.createExecutionRuntime(maxConcurrent);
    this.pendingRuntime = undefined;
    this.stream = runtime.stream;
    try {
      return await this.executePlan(lockfile, previousLockfile, options, runtime, maxConcurrent);
    } finally {
      // Closing the stream lets the CLI finish reading progress and report the result, including a planning error.
      runtime.stream.close();
    }
  }

  private async executePlan(
    lockfile: Lockfile,
    previousLockfile: Lockfile | null,
    options: InstallerOptions,
    runtime: ExecutionRuntime,
    maxConcurrent: number,
  ): Promise<Result<InstallReport>> {
    const bag = new DiagnosticBag();
    // 1. Inspect disk
    try {
      if (!options.dryRun) await recoverPluginTransactions(options.manifestRoot);
    } catch (error) {
      return this.unexpectedFailure('interrupted plugin update', error);
    }
    const diskResult = await this.inspector.inspect(
      options.manifestRoot,
      lockfile,
      options.manifest,
      options.force,
      options.dryRun
        ? async (target, local, effects) => {
            const reference = await this.getLinkReference(
              options.manifestRoot,
              lockfile,
              target.name,
              options.manifest,
            );
            return new LocalPluginLinks().link(
              { ...target, expectedDescriptor: reference.descriptor, upstream: reference.upstream },
              local,
              undefined,
              effects,
            );
          }
        : undefined,
    );
    if (!diskResult.ok) return diskResult as Result<never>;

    const releases = new Map<string, VerifiedRelease>();
    for (const [name, state] of diskResult.value) {
      const locked = lockfile.packages[name];
      const registry = locked.git ? undefined : this.deps.registryCore.getOrCreateRegistry(locked.registry);
      if (registry && !registry.ok) return registry;
      const release = this.releases.release(options.manifestRoot, name, locked, registry?.value.id, state.path);
      releases.set(name, release);
      if (state.checkout) continue;
      // A matching name/version in a mutable installation directory does not establish provenance.
      if (locked.git || (state.installedVersion === locked.version && state.installedName === name)) {
        const retained = await this.releases.retained(options.manifestRoot, release);
        if (retained) {
          releases.set(name, retained);
          diskResult.value.set(name, { ...state, installedVersion: locked.version, installedName: name });
        } else diskResult.value.set(name, { ...state, installedVersion: undefined });
      }
    }

    try {
      const destinations = new Set<string>();
      for (const [name, state] of diskResult.value) {
        const destination = resolve(options.manifestRoot, state.path).toLowerCase();
        if (
          [...destinations].some(
            (path) => destination === path || destination.startsWith(path + sep) || path.startsWith(destination + sep),
          )
        )
          throw new Error('Duplicate or overlapping plugin installation path: ' + state.path);
        destinations.add(destination);
        const descriptor = state.checkout?.descriptor ?? lockfile.packages[name].git?.descriptor;
        if (descriptor) this.registerDescriptor(runtime, name, descriptor);
      }
    } catch (error) {
      return this.unexpectedFailure('install plan', error);
    }
    // 2. Plan
    let orphaned;
    try {
      orphaned = await this.releases.orphaned(options.manifestRoot, Object.keys(lockfile.packages));
    } catch (error) {
      bag.addError('INSTALL_RECEIPT_READ_ERROR', 'Could not inspect installed package receipts: ' + String(error), {
        workspace: options.manifestRoot,
      });
      return bag.toFailure();
    }
    const planResult = await this.planner.plan(lockfile, previousLockfile, diskResult.value, orphaned);
    if (!planResult.ok) return planResult as Result<never>;
    const plan = planResult.value;
    // Receipts can retain a former custom destination absent from both the manifest and lockfile.
    const pluginDirectories = plan.actions.map((action) => action.path);
    try {
      const paths = new Set<string>(
        options.manifest?.kind === 'project' ? Object.values(options.manifest.patchedDependencies ?? {}) : [],
      );
      for (const { patch } of Object.values(lockfile.packages)) {
        if (patch) paths.add(patch.path);
      }
      for (const path of paths) assertPatchOutsidePluginDirectories(options.manifestRoot, path, pluginDirectories);
    } catch (error) {
      bag.addError('PROJECT_PATCH_INVALID', error instanceof Error ? error.message : String(error), {
        workspace: options.manifestRoot,
      });
      return bag.toFailure();
    }

    // Seed totals into SlotTable
    runtime.slots.setTotals({
      added: plan.summary.added,
      updated: plan.summary.updated,
      removed: plan.summary.removed,
      unchanged: plan.summary.unchanged,
      bytesDone: 0,
      bytesTotal: plan.summary.totalBytes,
    });
    runtime.stream.publish();

    // 3. Safety gate
    const verdictsResult = await this.safety.evaluatePlan(options.manifestRoot, plan.actions, options.force ?? false);
    bag.mergeArray(diskResult.diagnostics);
    bag.mergeArray(verdictsResult.diagnostics);
    if (!verdictsResult.ok) {
      return bag.toFailure();
    }

    if (options.dryRun) {
      return ok(this.emptyReport(plan), bag.all());
    }

    try {
      // A normal install can reuse every existing receipt without writing another one.
      await projectStateDirectory(options.manifestRoot, 'backfill');
    } catch (error) {
      return this.unexpectedFailure('project state', error);
    }

    // 4. Execute under concurrency limit with verification-gated waves.
    const limit = pLimit(maxConcurrent);
    const retries = this.readNumber('network.retries', 2);
    const timeoutSeconds = this.readNumber('network.timeout', 300);
    const net = { retries, timeoutMs: timeoutSeconds * 1000 };

    const blockedNames = new Set(verdictsResult.value.filter((v) => v.blocked).map((v) => v.action.packageName));
    const allowedActions = plan.actions.filter((action) => !blockedNames.has(action.packageName));

    const outcomes = new Map<string, PackageInstallOutcome['status']>();
    const failureDiagnostics: Diagnostic[] = [];

    for (const name of blockedNames) outcomes.set(name, 'failed');

    // Dependency edges from the lockfile (equal to verified claims for
    // verified parents because claims comparison covers the buckets).
    const edges = new Map<string, readonly string[]>();
    for (const [name, entry] of Object.entries(lockfile.packages as Record<string, { dependencies?: object }>)) {
      edges.set(name, Object.keys(entry.dependencies ?? {}));
    }

    // Trusted roots: the root manifest's declared dependencies (or every
    // lockfile entry when the caller supplied no seeds).
    const seeds = new Set(options.rootDependencies ?? Object.keys(lockfile.packages));

    const verified = new Set<string>();
    const ignoredPatchFailures: string[] = [];
    const preservedPaths: string[] = [];

    const pending = new Map<string, InstallAction>();
    for (const action of allowedActions) {
      if (action.type !== 'remove') pending.set(action.packageName, action);
    }

    while (pending.size > 0) {
      const eligible: InstallAction[] = [];
      for (const action of pending.values()) {
        if (this.isEligible(action.packageName, seeds, verified, edges)) eligible.push(action);
      }
      if (eligible.length === 0) break;

      await Promise.all(
        eligible.map((action) =>
          limit(async () => {
            pending.delete(action.packageName);
            const checkout = diskResult.value.get(action.packageName)?.checkout;
            if (checkout) {
              try {
                const reference = await this.getLinkReference(
                  options.manifestRoot,
                  lockfile,
                  action.packageName,
                  options.manifest,
                );
                const linked = await new LocalPluginLinks().link(
                  {
                    workspace: options.manifestRoot,
                    lockfile,
                    name: action.packageName,
                    installPath: action.path,
                    manifest: options.manifest,
                    force: options.force,
                    expectedDescriptor: reference.descriptor,
                    upstream: reference.upstream,
                  },
                  checkout.local,
                );
                preservedPaths.push(...linked.preservedPaths);
                verified.add(action.packageName);
                outcomes.set(action.packageName, 'unchanged');
              } catch (error) {
                outcomes.set(action.packageName, 'failed');
                failureDiagnostics.push(...this.unexpectedFailure(action.packageName, error).diagnostics);
              }
              return;
            }
            if (action.type === 'unchanged') {
              if (runtime.descriptors.size > 0 && !action.git) {
                try {
                  await this.releases.withSnapshot(releases.get(action.packageName)!, (root) =>
                    this.checkDescriptor(runtime, action.packageName, root),
                  );
                } catch (err) {
                  outcomes.set(action.packageName, 'failed');
                  failureDiagnostics.push(...this.unexpectedFailure(action.packageName, err).diagnostics);
                  return;
                }
              }
              verified.add(action.packageName);
              outcomes.set(action.packageName, 'unchanged');
              return;
            }
            const result = await this.withManagedEntry(options.manifestRoot, action.packageName, () =>
              this.executeDownloadAction(
                options.manifestRoot,
                action,
                net,
                runtime,
                releases.get(action.packageName)!,
                lockfile.packages[action.packageName],
                seeds.has(action.packageName) ? 'direct' : 'transitive',
                options,
              ),
            );
            if (result.ok) {
              releases.set(action.packageName, result.value);
              if (lockfile.packages[action.packageName].patch && !result.value.patch) {
                ignoredPatchFailures.push(action.packageName);
              }
              bag.mergeArray(result.diagnostics);
              verified.add(action.packageName);
              outcomes.set(action.packageName, 'installed');
            } else {
              outcomes.set(action.packageName, 'failed');
              failureDiagnostics.push(...result.diagnostics);
            }
          }),
        ),
      );
    }

    // Whatever remains pending has no verified parent left to admit it.
    for (const action of pending.values()) {
      outcomes.set(action.packageName, 'skipped_no_verified_parent');
      failureDiagnostics.push(
        this.skippedDiagnostic(action.packageName, 'no trusted root or verified parent requires this package'),
      );
    }

    // Cleanup is destructive. Receipts for deferred or failed removals survive the changed lockfile.
    let cleanupAllowed = ![...outcomes.values()].some(
      (status) => status === 'failed' || status === 'skipped_no_verified_parent',
    );
    for (const action of allowedActions) {
      if (action.type !== 'remove') continue;
      if (!cleanupAllowed) {
        outcomes.set(action.packageName, 'removal_deferred');
        bag.addInfo(
          'INSTALL_REMOVAL_DEFERRED',
          'Kept ' +
            action.packageName +
            ' because installation is incomplete. A successful install will retry removal.',
          { packageName: action.packageName },
        );
        continue;
      }
      const result = await this.withManagedEntry(options.manifestRoot, action.packageName, () =>
        this.executeRemove(options.manifestRoot, action, runtime),
      );
      outcomes.set(action.packageName, result.ok ? 'removed' : 'failed');
      if (!result.ok) {
        failureDiagnostics.push(...result.diagnostics);
        cleanupAllowed = false;
      }
    }
    const report = {
      ...this.buildReport(plan, outcomes, edges, verified, releases),
      ...(ignoredPatchFailures.length ? { ignoredPatchFailures: ignoredPatchFailures.sort() } : {}),
    };
    const linkedPlugins = [];
    for (const [name, state] of diskResult.value) {
      if (state.checkout && verified.has(name)) {
        linkedPlugins.push({
          packageName: name,
          descriptor: state.checkout.descriptor,
          installedPath: state.checkout.installedPath,
          registryId: releases.get(name)!.registryId,
        });
      }
    }
    return ok(
      linkedPlugins.length
        ? {
            ...report,
            linkedPlugins,
            ...(preservedPaths.length ? { preservedPaths: preservedPaths.sort() } : {}),
            verifiedReleases: report.verifiedReleases.filter(
              (release) => !diskResult.value.get(release.packageName as InstallAction['packageName'])?.checkout,
            ),
          }
        : report,
      [...failureDiagnostics, ...bag.all()],
    );
  }

  // -------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------

  private async withManagedEntry<T>(
    workspace: string,
    name: string,
    use: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    try {
      return await withManagedPluginEntry(workspace, name, use);
    } catch (error) {
      if (error instanceof ActivePluginLinkError) {
        const bag = new DiagnosticBag();
        bag.addError('PLUGIN_LINK_ACTIVE', error.message, { packageName: name });
        return bag.toFailure();
      }
      return this.unexpectedFailure(name, error);
    }
  }

  private isEligible(
    name: string,
    seeds: ReadonlySet<string>,
    verified: ReadonlySet<string>,
    edges: ReadonlyMap<string, readonly string[]>,
  ): boolean {
    if (seeds.has(name)) return true;
    for (const parent of verified) {
      if (edges.get(parent)?.includes(name)) return true;
    }
    return false;
  }

  private emptyReport(plan: InstallReport['plan']): InstallReport {
    return {
      plan,
      outcomes: [],
      installed: [],
      failed: [],
      skipped: [],
      incompleteClosure: [],
      verifiedReleases: [],
      deferredRemovals: [],
    };
  }

  private buildReport(
    plan: InstallReport['plan'],
    outcomes: ReadonlyMap<string, PackageInstallOutcome['status']>,
    edges: ReadonlyMap<string, readonly string[]>,
    verified: ReadonlySet<string>,
    releases: ReadonlyMap<string, VerifiedRelease>,
  ): InstallReport {
    const outcomeList: PackageInstallOutcome[] = [];
    const installed: PackageInstallOutcome['packageName'][] = [];
    const failed: PackageInstallOutcome['packageName'][] = [];
    const skipped: PackageInstallOutcome['packageName'][] = [];

    for (const [rawName, status] of outcomes) {
      const packageName = rawName as PackageInstallOutcome['packageName'];
      outcomeList.push({ packageName, status });
      if (status === 'installed') installed.push(packageName);
      else if (status === 'failed') failed.push(packageName);
      else if (status === 'skipped_no_verified_parent') skipped.push(packageName);
    }

    // A verified/retained package whose declared child failed or was skipped
    // has an incomplete dependency closure.
    const unusable = new Set<string>([...failed, ...skipped]);
    const incompleteClosure: PackageInstallOutcome['packageName'][] = [];
    const parents = new Map<string, string[]>();
    for (const name of verified) {
      for (const child of edges.get(name) ?? []) {
        const dependants = parents.get(child) ?? [];
        dependants.push(name);
        parents.set(child, dependants);
      }
    }
    for (const child of unusable) {
      for (const parent of parents.get(child) ?? []) {
        if (unusable.has(parent)) continue;
        unusable.add(parent);
        incompleteClosure.push(parent as PackageInstallOutcome['packageName']);
      }
    }

    return {
      plan,
      outcomes: outcomeList,
      installed,
      failed,
      skipped,
      incompleteClosure,
      deferredRemovals: outcomeList
        .filter((item) => item.status === 'removal_deferred')
        .map((item) => item.packageName),
      verifiedReleases: [...verified].sort().map((name) => releases.get(name)!),
    };
  }

  private skippedDiagnostic(packageName: string, reason: string): Diagnostic {
    const bag = new DiagnosticBag();
    bag.addError('INSTALL_SKIPPED_NO_VERIFIED_PARENT', `Skipped "${packageName}": ${reason}.`, {
      packageName,
      reason,
    });
    return bag.all()[0];
  }

  private async executeRemove(
    manifestRoot: string,
    action: InstallAction,
    runtime: ExecutionRuntime,
  ): Promise<Result<void>> {
    const { slots, stream } = runtime;
    const slotId =
      slots.claim({
        state: 'removing',
        packageName: action.packageName,
        version: action.targetVersion,
        bytesDone: 0,
        bytesTotal: action.sizeBytes,
        attempt: 1,
      }) ?? 0;
    stream.publish();

    try {
      const present = await this.releases.canRemove(manifestRoot, action.packageName, action.path);
      const result = present
        ? await this.remover.remove(
            action.packageName,
            manifestRoot,
            action.path,
            await this.releases.ownedFiles(manifestRoot, action.packageName, action.path),
            () => this.releases.forget(manifestRoot, action.packageName),
          )
        : ok(undefined);
      if (!present) await this.releases.forget(manifestRoot, action.packageName);
      slots.update(slotId, { state: result.ok ? 'done' : 'failed' });
      stream.publish();
      slots.release(slotId);
      return result;
    } catch (err) {
      slots.update(slotId, { state: 'failed' });
      stream.publish();
      slots.release(slotId);
      return this.unexpectedFailure(action.packageName, err);
    }
  }

  private async executeDownloadAction(
    manifestRoot: string,
    action: InstallAction,
    net: { readonly retries: number; readonly timeoutMs: number },
    runtime: ExecutionRuntime,
    release: VerifiedRelease,
    locked: LockDependency,
    dependencyType: 'direct' | 'transitive',
    patchOptions: Pick<InstallerOptions, 'ignorePatchFailures' | 'suggestIgnorePatchFailures'>,
  ): Promise<Result<VerifiedRelease>> {
    const { slots, stream } = runtime;

    const slotId =
      slots.claim({
        state: 'downloading',
        packageName: action.packageName,
        version: action.targetVersion,
        bytesDone: 0,
        bytesTotal: action.sizeBytes,
        attempt: 1,
      }) ?? 0;
    stream.publish();

    const failSlot = (): void => {
      slots.update(slotId, { state: 'failed' });
      stream.publish();
      slots.release(slotId);
    };

    let activated = release;
    const diagnostics = new DiagnosticBag();
    const { ignorePatchFailures, suggestIgnorePatchFailures } = patchOptions;
    const prepare = async (root: string) => {
      try {
        await this.patchStagedPlugin(
          manifestRoot,
          root,
          release,
          locked,
          ignorePatchFailures || suggestIgnorePatchFailures,
        );
      } catch (error) {
        if (!(error instanceof PatchConflictError) || !locked.patch) throw error;
        const selector = `${release.packageName}@${locked.git?.commit ?? release.version}`;
        const data = { packageName: release.packageName, selector, path: locked.patch.path, reason: error.message };
        if (!ignorePatchFailures) {
          if (!suggestIgnorePatchFailures) throw error;
          diagnostics.addError(
            'PROJECT_PATCH_APPLY_CONFLICT',
            `Cannot apply patch "${locked.patch.path}" to ${selector}. ${error.message}`,
            data,
            'To use the verified upstream package without this patch for this run, rerun this command with --ignore-patch-failures.',
          );
          return diagnostics.toFailure();
        }
        // Earlier entries in the patch may already have changed this private staging tree.
        await this.releases.withSnapshot(release, async (pristine) => {
          await rm(root, { recursive: true });
          await cp(pristine, root, { recursive: true });
        });
        activated = { ...release, patch: undefined };
        activated = (await this.releases.retained(manifestRoot, activated)) ?? activated;
        diagnostics.addWarning(
          'PROJECT_PATCH_APPLY_SKIPPED',
          `Installed ${selector} without patch "${locked.patch.path}". ${error.message}`,
          data,
        );
      }
      await this.checkDescriptor(runtime, action.packageName, root);
      return ok(undefined);
    };
    let downloadedPath: string | undefined;
    try {
      if (action.git) {
        const installed = await this.releases.withSnapshot(release, async (root) => {
          const prepared = await prepare(root);
          if (!prepared.ok) return prepared;
          const target = await workspaceInstallPath(manifestRoot, action.path);
          const old = await this.releases.ownedFiles(manifestRoot, action.packageName, action.path);
          await changePluginTree(
            target,
            old,
            root,
            (files) => this.releases.record(manifestRoot, activated, files),
            undefined,
            {
              workspace: manifestRoot,
              packageName: action.packageName,
            },
          );
          return ok(activated, diagnostics.all());
        });
        if (!installed.ok) {
          failSlot();
          return installed;
        }
        slots.update(slotId, { state: 'done' });
        stream.publish();
        slots.release(slotId);
        return installed;
      }
      if (
        !action.downloadUrl ||
        !action.integrity ||
        !action.registryEntry ||
        action.sizeBytes === undefined ||
        action.targetVersion === undefined
      ) {
        failSlot();
        const bag = new DiagnosticBag();
        bag.addError(
          'INSTALL_ACTION_METADATA_MISSING',
          `Cannot verify "${action.packageName}": the registry record is missing its artifact URL, integrity, size, or claims.`,
          { packageName: action.packageName, version: action.targetVersion },
        );
        return bag.toFailure();
      }

      // Download
      const dl = await this.downloader.download(
        action.packageName,
        action.downloadUrl,
        { retries: net.retries, timeoutMs: net.timeoutMs },
        (bytesDone, bytesTotal, attempt) => {
          slots.update(slotId, { bytesDone, bytesTotal, attempt });
          stream.publish();
        },
      );
      if (!dl.ok) {
        failSlot();
        return dl as Result<never>;
      }
      downloadedPath = dl.value.tempPath;

      // Verify: exact byte count, then SHA-256, then packaged-manifest claims.
      slots.update(slotId, { state: 'verifying' });
      stream.publish();

      const claims = await this.verifyRegistryArchive(
        {
          packageName: action.packageName,
          version: action.targetVersion,
          archivePath: dl.value.tempPath,
          registryEntry: action.registryEntry,
          registryType: action.registryType,
        },
        action.integrity,
        dl.value.bytesDownloaded,
      );
      if (!claims.ok) {
        failSlot();
        return claims as Result<never>;
      }

      const registryId = this.planner.publicRegistryId(action);
      const observed =
        this.deps.observePackage && registryId
          ? { registryId, package: action.packageName, version: action.targetVersion }
          : undefined;
      if (observed) this.observe({ type: 'package.download', ...observed });

      // Extract (activation) — only after every verification passed.
      slots.update(slotId, { state: 'extracting' });
      stream.publish();
      await this.releases.keepArchive(release, dl.value.tempPath);
      const owned = await this.releases.ownedFiles(manifestRoot, action.packageName, action.path);
      const ex = await this.extractor.extract(
        action.packageName,
        dl.value.tempPath,
        manifestRoot,
        action.path,
        owned,
        prepare,
        (files) => this.releases.record(manifestRoot, activated, files),
      );
      if (!ex.ok) {
        failSlot();
        return ex as Result<never>;
      }
      if (observed)
        this.observe({
          type: 'package.install',
          ...observed,
          dependencyType,
          cacheHit: false,
        });

      if (action.sizeBytes) slots.addBytesDone(action.sizeBytes);
      slots.update(slotId, { state: 'done' });
      stream.publish();
      slots.release(slotId);
      return ok(activated, diagnostics.all());
    } catch (err) {
      failSlot();
      // Fail closed: an unexpected error is a failure, never silent success.
      return this.unexpectedFailure(action.packageName, err);
    } finally {
      if (downloadedPath) await this.safeUnlink(downloadedPath);
    }
  }

  private registerDescriptor(runtime: ExecutionRuntime, name: string, descriptor: string) {
    const key = descriptor.toLowerCase().replace(/\.uplugin$/, '');
    const owner = runtime.descriptors.get(key);
    if (owner && owner !== name)
      throw new Error('Unreal descriptor ' + descriptor + ' requested by both ' + owner + ' and ' + name);
    runtime.descriptors.set(key, name);
  }

  private async checkDescriptor(runtime: ExecutionRuntime, name: string, source: string) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.uplugin'))
        this.registerDescriptor(runtime, name, entry.name);
    }
  }

  private unexpectedFailure(packageName: string, err: unknown): Result<never> {
    const bag = new DiagnosticBag();
    bag.addError(
      'INSTALL_UNEXPECTED_ERROR',
      `Unexpected installer error for "${packageName}": ${err instanceof Error ? err.message : String(err)}`,
      { packageName, reason: String(err) },
    );
    return bag.toFailure();
  }

  private observe(event: InstallPackageObservation): void {
    try {
      this.deps.observePackage?.(event);
    } catch {
      // An observer cannot interrupt a verified installation.
    }
  }

  private readMaxConcurrent(): number {
    const raw = this.deps.config.get('network.maxConcurrentDownloads');
    return typeof raw === 'number' && raw >= 1 ? Math.floor(raw) : 5;
  }

  private createExecutionRuntime(maxConcurrent: number): ExecutionRuntime {
    const slots = new SlotTable(maxConcurrent);
    const stream = new StatusStream(slots);
    return { slots, stream, descriptors: new Map() };
  }

  private readNumber(key: string, fallback: number): number {
    const raw = this.deps.config.get(key);
    return typeof raw === 'number' ? raw : fallback;
  }

  private async safeUnlink(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch {
      /* best-effort */
    }
  }
}

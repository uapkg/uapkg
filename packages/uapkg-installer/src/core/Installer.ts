import { resolve, sep } from 'node:path';
import { readdir, unlink } from 'node:fs/promises';
import type { ConfigInstance } from '@uapkg/config';
import { type Diagnostic, DiagnosticBag, ok, type Result } from '@uapkg/diagnostics';
import type { Lockfile } from '@uapkg/package-manifest-schema';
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
import { ClaimsVerifier } from '#installer/core/ClaimsVerifier.ts';
import { DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
import { InstallPlanner } from '#installer/core/InstallPlanner.ts';
import { IntegrityVerifier } from '#installer/core/IntegrityVerifier.ts';
import { PackageDownloader } from '#installer/core/PackageDownloader.ts';
import { PackageExtractor } from '#installer/core/PackageExtractor.ts';
import { PackageRemover } from '#installer/core/PackageRemover.ts';

import { workspaceInstallPath } from '#installer/core/WorkspaceInstallPath.ts';
import { changePluginTree } from '#installer/core/ManagedPluginTree.ts';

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
  async getVerifiedRelease(lockfile: Lockfile, workspace: string, name: string): Promise<VerifiedRelease> {
    if (!Object.hasOwn(lockfile.packages, name)) throw new Error('Package is not locked: ' + name);
    const item = lockfile.packages[name as InstallAction['packageName']];
    const registry = item.git ? undefined : this.deps.registryCore.getOrCreateRegistry(item.registry);
    if (registry && !registry.ok)
      throw new Error(registry.diagnostics.map((diagnostic) => diagnostic.message).join(' '));
    const inspected = await this.inspector.inspect(workspace, { ...lockfile, packages: { [name]: item } });
    const state = inspected.ok && inspected.value.get(name as InstallAction['packageName']);
    if (state && (item.git || (state.installedName === name && state.installedVersion === item.version))) {
      const release = this.releases.release(workspace, name, item, registry?.value.id, state.path);
      const retained = await this.releases.retained(workspace, release);
      if (retained) return retained;
    }
    throw new Error('Run uapkg install to verify and activate the locked release of ' + name + ' before approving it.');
  }

  withVerifiedSnapshot<T>(release: VerifiedRelease, use: (root: string) => Promise<T>): Promise<T> {
    return this.releases.withSnapshot(release, use);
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
    const diskResult = await this.inspector.inspect(options.manifestRoot, lockfile);
    if (!diskResult.ok) return diskResult as Result<never>;

    const releases = new Map<string, VerifiedRelease>();
    for (const [name, state] of diskResult.value) {
      const locked = lockfile.packages[name];
      const registry = locked.git ? undefined : this.deps.registryCore.getOrCreateRegistry(locked.registry);
      if (registry && !registry.ok) return registry;
      const release = this.releases.release(options.manifestRoot, name, locked, registry?.value.id, state.path);
      releases.set(name, release);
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
        const descriptor = lockfile.packages[name].git?.descriptor;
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
    if (!verdictsResult.ok) {
      bag.mergeArray(verdictsResult.diagnostics);
      return bag.toFailure();
    }

    if (options.dryRun) {
      return ok(this.emptyReport(plan));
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
            if (action.type === 'unchanged') {
              if ([...releases.values()].some((item) => item.git) && !action.git) {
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
            const result = await this.executeDownloadAction(
              options.manifestRoot,
              action,
              net,
              runtime,
              releases.get(action.packageName)!,
              seeds.has(action.packageName) ? 'direct' : 'transitive',
            );
            if (result.ok) {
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
      const result = await this.executeRemove(options.manifestRoot, action, runtime);
      outcomes.set(action.packageName, result.ok ? 'removed' : 'failed');
      if (!result.ok) {
        failureDiagnostics.push(...result.diagnostics);
        cleanupAllowed = false;
      }
    }
    const report = this.buildReport(plan, outcomes, edges, verified, releases);
    return ok(report, [...failureDiagnostics, ...bag.all()]);
  }

  // -------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------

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
    dependencyType: 'direct' | 'transitive',
  ): Promise<Result<void>> {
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

    let downloadedPath: string | undefined;
    try {
      if (action.git) {
        await this.releases.withSnapshot(release, async (root) => {
          await this.checkDescriptor(runtime, action.packageName, root);
          const target = await workspaceInstallPath(manifestRoot, action.path);
          const old = await this.releases.ownedFiles(manifestRoot, action.packageName, action.path);
          await changePluginTree(target, old, root, (files) => this.releases.record(manifestRoot, release, files));
        });
        slots.update(slotId, { state: 'done' });
        stream.publish();
        slots.release(slotId);
        return ok(undefined);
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

      if (dl.value.bytesDownloaded !== action.sizeBytes) {
        failSlot();
        const bag = new DiagnosticBag();
        bag.addError(
          'INSTALL_SIZE_MISMATCH',
          `Artifact for "${action.packageName}" is ${dl.value.bytesDownloaded} bytes but the registry declares ${action.sizeBytes}.`,
          { packageName: action.packageName, expected: action.sizeBytes, actual: dl.value.bytesDownloaded },
        );
        return bag.toFailure();
      }

      const verify = await this.verifier.verify(action.packageName, dl.value.tempPath, action.integrity);
      if (!verify.ok) {
        failSlot();
        return verify as Result<never>;
      }

      const claims = await this.claimsVerifier.verify({
        packageName: action.packageName,
        version: action.targetVersion,
        archivePath: dl.value.tempPath,
        registryEntry: action.registryEntry,
        registryType: action.registryType,
      });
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
        (root) => this.checkDescriptor(runtime, action.packageName, root),
        (files) => this.releases.record(manifestRoot, release, files),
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
      return ok(undefined);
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

import { useForce } from '@uapkg/common';
import { DiagnosticBag, type Diagnostic } from '@uapkg/diagnostics';
import { removeVendorInventory, hasVendorState, planVendorInstall } from '@uapkg/installer';
import { ManifestInstallWriter } from '@uapkg/package-manifest';
import { runVendor } from '#cli/commands/VendorCommand.ts';
import type { ManifestInstallOptions } from '@uapkg/package-manifest';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { InstallProgressReporter } from '#cli/reporting/InstallProgressReporter.ts';
import type { Command } from '#cli/commands/Command.ts';
import { isIncompleteInstall, type RetryTarget } from '@uapkg/lifecycle';
import {
  releaseAgeOverrideCommand,
  type PackageOperationName,
  type PatchPolicyOptions,
} from '#cli/commands/PackageOperation.ts';

export interface InstallCommandOptions extends PatchPolicyOptions {
  readonly ignoreScripts?: boolean;
  readonly force: boolean;
  readonly frozen: boolean;
  readonly dryRun: boolean;
  readonly outputFormat: 'text' | 'json';
  readonly ignoreReleaseAge?: boolean;
  readonly retry?: RetryTarget;
  readonly command?: PackageOperationName;
  readonly resolution?: ManifestInstallOptions;
  readonly diagnostics?: readonly Diagnostic[];
}

/** Materialize the resolved graph, execute granted hooks, and reconcile the active workspace. */
export class InstallCommand implements Command {
  public constructor(
    private readonly root: CompositionRoot,
    private readonly options: InstallCommandOptions,
  ) {}

  public async execute(): Promise<number> {
    const pm = this.root.packageManifest;
    const force = this.options.force || useForce();
    const commandDiagnostics: Diagnostic[] = [...(this.options.diagnostics ?? [])];
    const overrideCommand =
      this.options.resolution?.overrideCommand ??
      releaseAgeOverrideCommand(
        this.commandName,
        [
          ...(force ? ['--force'] : []),
          ...(this.options.frozen ? ['--frozen'] : []),
          ...(this.options.dryRun ? ['--dry-run'] : []),
          ...(this.options.outputFormat === 'json' ? ['--json'] : []),
        ],
        this.options,
        this.root.invocation,
      );
    const vendorFailure = (error: unknown) => {
      const bag = new DiagnosticBag();
      bag.addError('VENDOR_SNAPSHOT_FAILED', error instanceof Error ? error.message : String(error), {});
      return this.fail([...commandDiagnostics, ...bag.all()]);
    };
    let deferVendorWrites = false;
    try {
      deferVendorWrites = await hasVendorState(this.root.cwd);
    } catch (error) {
      return vendorFailure(error);
    }
    const resolvePackages = () =>
      pm.installWithReport({
        ...this.options.resolution,
        ...(this.options.resolution &&
          this.root.selection?.member && { member: this.root.selection.member.original.name }),
        ...(this.options.resolution && this.root.selection?.all && { allMembers: true }),
        preview: this.options.dryRun,
        deferProjectWrites: true,
        deferGitWrites: true,
        deferVendorWrites,
        frozen: this.options.frozen,
        allowUnusedPatches: this.options.allowUnusedPatches,
        ignorePatchFailures: this.options.ignorePatchFailures,
        ignoreReleaseAge: this.options.ignoreReleaseAge === true,
        nowMs: this.options.resolution?.nowMs ?? Date.now(),
        overrideCommand,
      });
    const installResult = this.root.session
      ? await this.root.session.measure('dependencies.resolve', resolvePackages)
      : await resolvePackages();
    if (!installResult.ok) return this.fail([...commandDiagnostics, ...installResult.diagnostics]);
    commandDiagnostics.push(...installResult.diagnostics);
    const { manifest, lockfile, previousLockfile, heldBack, minimumReleaseAge } = installResult.value;

    const progress = new InstallProgressReporter(
      this.options.outputFormat === 'json' ? { write() {}, writeLine() {} } : undefined,
    );

    // Seed plugin verification only with direct plugin declarations.
    const rootDependencies = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ].filter((name) => !Object.hasOwn(lockfile.rootShards ?? {}, name));

    const { workspaces, commitFiles } = installResult.value;
    let vendor;
    try {
      if (!this.options.dryRun && manifest.kind === 'project' && (manifest.vendor || deferVendorWrites)) {
        vendor = await planVendorInstall(this.root.cwd, manifest, workspaces);
      }
    } catch (error) {
      return vendorFailure(error);
    }
    const execution = this.root.installer.execute(lockfile, previousLockfile, {
      manifest,
      manifestRoot: this.root.cwd,
      commitFiles: vendor
        ? (ignored, transaction) =>
            commitFiles
              ? commitFiles(ignored, transaction, vendor)
              : new ManifestInstallWriter().write(this.root.cwd, [vendor(lockfile)], transaction)
        : commitFiles,
      ...(installResult.value.workspaces && { workspaces: installResult.value.workspaces }),
      ...(this.options.frozen ? { frozen: true } : {}),
      force,
      ignorePatchFailures: this.options.ignorePatchFailures,
      suggestIgnorePatchFailures: !this.options.frozen,
      dryRun: this.options.dryRun,
      rootDependencies,
    });
    const [executeResult] = await Promise.all([execution, progress.consume(this.root.installer.getStatusStream())]);

    if (!executeResult.ok) return this.fail([...commandDiagnostics, ...executeResult.diagnostics]);
    const report = executeResult.value;
    const suspendedPatches = (report.linkedPlugins ?? [])
      .map((plugin) => plugin.packageName)
      .filter((name) => lockfile.packages[name]?.patch);
    const plan = report.plan;
    const incomplete = isIncompleteInstall(report);

    const shardLinks = manifest.kind === 'project' ? manifest.overrides : undefined;
    const shards = Object.entries(lockfile.shards ?? {}).map(([id, entry]) => ({
      id,
      name: entry.name,
      version: entry.version,
      source: entry.local ? 'local:' + entry.local : (entry.git?.url ?? entry.registry),
      ...(lockfile.workspaces?.members[entry.name]?.shardId === id && { workspace: entry.name }),
      ...(entry.path && { path: entry.path }),
      ...(entry.override && { override: entry.override }),
      ...(shardLinks?.[entry.override ?? entry.name]?.link && { link: shardLinks[entry.override ?? entry.name].link }),
      ...(entry.patch && { patch: entry.patch.path }),
      action: previousLockfile?.shards?.[id]
        ? previousLockfile.shards[id].path !== entry.path
          ? 'move'
          : 'unchanged'
        : 'add',
    }));
    for (const [id, entry] of Object.entries(previousLockfile?.shards ?? {}))
      if (!lockfile.shards?.[id])
        shards.push({
          id,
          name: entry.name,
          version: entry.version,
          source: entry.local ? 'local:' + entry.local : (entry.git?.url ?? entry.registry),
          ...(previousLockfile?.workspaces?.members[entry.name]?.shardId === id && { workspace: entry.name }),
          action: 'remove',
        });
    const locals = Object.fromEntries(
      Object.entries(lockfile.packages).flatMap(([name, entry]) =>
        entry.local && lockfile.workspaces?.members[name]?.path !== entry.local ? [[name, entry.local]] : [],
      ),
    );
    const revisions = plan.actions.flatMap((action) =>
      action.git &&
      action.type !== 'unchanged' &&
      (this.options.dryRun || report.installed.includes(action.packageName))
        ? [
            {
              name: action.packageName,
              previous: previousLockfile?.packages[action.packageName]?.git?.commit,
              current: action.git.commit,
            },
          ]
        : [],
    );
    const selection = this.root.selection;
    const members = installResult.value.workspaces?.members;
    const prepackMembers = selection?.all
      ? members
      : selection?.member
        ? members?.filter((member) => member.original.name === selection.member?.original.name)
        : undefined;
    const postDiagnostics =
      this.options.dryRun || incomplete
        ? []
        : await this.root.lifecycle.install({
            report,
            manifest,
            prepackMembers,
            frozen: this.options.frozen,
            ignoreScripts: this.options.ignoreScripts === true,
            refresh: this.commandName === 'update',
            retry: this.options.retry,
            invocation: this.root.invocation ?? [this.commandName],
          });
    const lifecycleFailed = postDiagnostics.some((d) => d.level === 'error');
    let hasFailures = incomplete || lifecycleFailed;
    if (!this.options.dryRun && !hasFailures && manifest.kind === 'project') {
      const bag = new DiagnosticBag();
      try {
        if (manifest.vendor) {
          await runVendor(this.root, 'publish', bag);
        } else {
          await removeVendorInventory(this.root.cwd);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        bag.addError(
          'VENDOR_SNAPSHOT_FAILED',
          'Vendor finalization failed after installation. ' +
            detail +
            (detail.includes('uapkg install') ? '' : ' Resolve the issue and run "uapkg install".'),
          {},
        );
        hasFailures = true;
      }
      commandDiagnostics.push(...bag.all());
    }

    if (this.options.outputFormat === 'json') {
      this.root.json.emit({
        status: hasFailures ? 'error' : 'ok',
        command: this.commandName,
        data: {
          plan: plan.summary,
          ...(report.transaction && { transaction: report.transaction }),
          ...(report.prepared && { prepared: report.prepared }),
          ...(hasFailures && !incomplete && { finalization: lifecycleFailed ? 'lifecycle_failed' : 'vendor_failed' }),
          installed: report.installed,
          ...(lockfile.workspaces && { workspaces: lockfile.workspaces }),
          ...(shards.length ? { shards } : {}),
          ...(Object.keys(locals).length ? { localDependencies: locals } : {}),
          ...(report.preservedPaths?.length ? { preservedPaths: report.preservedPaths } : {}),
          ...(suspendedPatches.length ? { suspendedPatches } : {}),
          ...(report.ignoredPatchFailures?.length ? { ignoredPatchFailures: report.ignoredPatchFailures } : {}),
          ...(revisions.length ? { revisions } : {}),
          failed: report.failed,
          skipped: report.skipped,
          incompleteClosure: report.incompleteClosure,
          deferredRemovals: report.deferredRemovals,
          heldBack,
          ...(this.commandName === 'update' ? { heldBackCount: heldBack.length } : {}),
          minimumReleaseAge,
        },
        diagnostics: [...commandDiagnostics, ...executeResult.diagnostics, ...postDiagnostics],
      });
      return hasFailures ? 1 : 0;
    }

    this.root.diagnostics.reportAll([...commandDiagnostics, ...executeResult.diagnostics, ...postDiagnostics]);
    if (incomplete) {
      for (const name of report.prepared ?? []) process.stdout.write(`  Prepared ${name}\n`);
      if (report.transaction === 'rolled_back')
        process.stdout.write('Installation rolled back. The previous project state was restored.\n');
      else if (report.transaction === 'unchanged')
        process.stdout.write('Installation stopped before any project changes were committed.\n');
      process.stdout.write('Resolve the reported errors and retry the command.\n');
      return 1;
    }
    if (lifecycleFailed)
      process.stdout.write(
        'Dependencies were installed. Lifecycle processing failed. Resolve the error and follow the retry instructions.\n',
      );
    for (const name of suspendedPatches)
      process.stdout.write(`Using the linked plugin folder for ${name}. Its saved patch is suspended.\n`);
    for (const path of report.preservedPaths ?? []) process.stdout.write(`Kept files at "${path}".\n`);
    progress.renderSummary(plan.summary, this.options.dryRun);
    for (const row of shards)
      process.stdout.write(
        '  shard ' +
          row.name +
          '@' +
          row.version +
          ' (' +
          row.action +
          ')' +
          (row.link ? ' → ' + row.link : row.path ? ' in ' + row.path : '') +
          (row.link && row.patch ? ' (saved patch suspended)' : '') +
          '\n',
      );
    for (const revision of revisions) {
      process.stdout.write(
        `${revision.name}  ${revision.previous?.slice(0, 12) ?? '(new)'} -> ${revision.current.slice(0, 12)}\n`,
      );
    }
    progress.renderHeldBack(heldBack, minimumReleaseAge, {
      showEmpty: this.commandName === 'update',
      // A successful bare add saves a caret range. Repeating it may no longer allow the held-back major version.
      retryCommand: this.options.resolution?.bareAdd ? undefined : overrideCommand,
    });
    return hasFailures ? 1 : 0;
  }

  private fail(diagnostics: readonly Diagnostic[]): number {
    if (this.options.outputFormat === 'json') {
      this.root.json.emit({ status: 'error', command: this.commandName, diagnostics });
    } else {
      this.root.diagnostics.reportAll(diagnostics);
    }
    return 1;
  }

  private get commandName(): PackageOperationName {
    return this.options.command ?? 'install';
  }
}

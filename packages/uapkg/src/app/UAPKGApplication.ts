import { listExperiments } from '#cli/commands/ExperimentalCommand.ts';
import { join, resolve } from 'node:path';
import { DiagnosticBag, reportRecoveryFailure, TransactionFailure } from '@uapkg/diagnostics';
import { projectStateDirectory, stateDirectoryExists, withForce } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import {
  assertInstallationSettled,
  assertVendorComplete,
  recoverVendor,
  recoverPluginTransactions,
  recoverInstallTransactions,
  PluginMountRecoveryConflict,
  recoverShardTransactions,
} from '@uapkg/installer';
import { recoverManifestTransactions } from '@uapkg/package-manifest';
import type { Recorder } from '@uapkg/session';
import { FileRegistryGrantLock } from '#cli/control-plane/RegistryGrantLock.ts';
import { PermissionsCommand } from '#cli/commands/PermissionsCommand.ts';
import type { UAPKGCommandLine } from '#cli/cli/UAPKGCommandLine.ts';
import { AddCommand } from '#cli/commands/AddCommand.ts';
import { ConfigCommand } from '#cli/commands/ConfigCommand.ts';
import { InitCommand } from '#cli/commands/InitCommand.ts';
import { InstallCommand } from '#cli/commands/InstallCommand.ts';
import { LocalPluginCommand } from '#cli/commands/LocalPluginCommand.ts';
import { PatchCommand } from '#cli/commands/PatchCommand.ts';
import { ListCommand } from '#cli/commands/ListCommand.ts';
import { LoginCommand } from '#cli/commands/LoginCommand.ts';
import { LogoutCommand } from '#cli/commands/LogoutCommand.ts';
import { OutdatedCommand } from '#cli/commands/OutdatedCommand.ts';
import { PackageLifecycleCommand } from '#cli/commands/PackageLifecycleCommand.ts';
import { PackCommand } from '#cli/commands/PackCommand.ts';
import { ProjectGetNameCommand } from '#cli/commands/ProjectGetNameCommand.ts';
import { PublishCommand } from '#cli/commands/PublishCommand.ts';
import { RegistryCommand } from '#cli/commands/RegistryCommand.ts';
import { RemoveCommand } from '#cli/commands/RemoveCommand.ts';
import { RequestsCommand } from '#cli/commands/RequestsCommand.ts';
import { RunCommand } from '#cli/commands/RunCommand.ts';
import { isRuntimeTarget } from '#cli/commands/ShardRuntimeReport.ts';
import { syncCommand } from '#cli/commands/SyncCommand.ts';
import { UpdateCommand } from '#cli/commands/UpdateCommand.ts';
import { WhoamiCommand } from '#cli/commands/WhoamiCommand.ts';
import { WhyCommand } from '#cli/commands/WhyCommand.ts';
import { verifyVendorCommand } from '#cli/commands/VendorCommand.ts';
import { InkPromptService } from '#cli/prompts/InkPromptService.tsx';
import { ProjectContextDetector } from '#cli/prompts/ProjectContextDetector.ts';
import { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { selectWorkspace, type WorkspaceSelection } from '#cli/app/WorkspaceSelection.ts';
import { gameProjectRoot } from '#cli/app/GameProjectRoot.ts';

function workspaceCommandContext(line: UAPKGCommandLine) {
  if (
    line.command !== 'link' &&
    line.command !== 'unlink' &&
    line.command !== 'patch' &&
    line.command !== 'install' &&
    line.command !== 'sync' &&
    line.command !== 'vendor'
  )
    return;
  const action = line.command === 'patch' ? line.action : undefined;
  const name = 'packageName' in line ? PackageNameSchema.safeParse(line.packageName) : undefined;
  const packageName = name?.success ? name.data : undefined;
  return {
    command: line.command,
    heading: ['uapkg', line.command, action, packageName].filter(Boolean).join(' '),
    json: line.command === 'patch' ? line.json === true : line.outputFormat === 'json',
    data: { ...(packageName ? { packageName } : {}), ...(action ? { action } : {}) },
  };
}

function reportWorkspaceFailure(
  root: CompositionRoot,
  context: { command: string; json: boolean; data?: Record<string, string> },
  code: string,
  error: unknown,
): number {
  const diagnostics = new DiagnosticBag();
  if (code === 'WORKSPACE_RECOVERY_FAILED' && error instanceof TransactionFailure)
    reportRecoveryFailure(diagnostics, root.cwd, error);
  else if (error instanceof PluginMountRecoveryConflict) diagnostics.add(error.diagnostic);
  else
    diagnostics.addError(code, error instanceof Error ? error.message : String(error), {
      cwd: root.cwd,
      ...context.data,
    });
  if (context.json) root.json.emitError(context.command, diagnostics.all());
  else root.diagnostics.reportAll(diagnostics.all());
  return 1;
}

/**
 * Dispatcher: maps the parsed command-line shape to a concrete command
 * implementation, wiring dependencies via {@link CompositionRoot}.
 *
 * Every command now composes over {@link CompositionRoot}. The `init` and
 * `project-get-name` commands additionally receive a prompt service +
 * project-context detector (split out of the legacy `ui/` + `services/`
 * folders in Phase 10).
 */
export class UAPKGApplication {
  async run(commandLine: UAPKGCommandLine, invocation?: readonly string[], session?: Recorder): Promise<number> {
    return withForce(commandLine.force === true, () => this.runCommand(commandLine, invocation, session));
  }

  private async runCommand(
    commandLine: UAPKGCommandLine,
    invocation?: readonly string[],
    session?: Recorder,
  ): Promise<number> {
    const context = workspaceCommandContext(commandLine);
    const gameCommand = context && context.command !== 'install';
    const rootOptions = {
      invocation,
      session,
      errorHeading: context?.heading,
      minimumReleaseAge: commandLine.minimumReleaseAge,
    };
    const output = context ?? {
      command: commandLine.command,
      json:
        ('outputFormat' in commandLine && commandLine.outputFormat === 'json') ||
        ('output' in commandLine && commandLine.output === 'json') ||
        ('json' in commandLine && commandLine.json === true),
    };
    let cwd = commandLine.cwd;
    // Runtime module IDs belong to the host, even when looking them up from Source/.
    if (gameCommand || (commandLine.command === 'why' && isRuntimeTarget(commandLine.target))) {
      try {
        cwd = await gameProjectRoot(cwd);
      } catch (error) {
        return reportWorkspaceFailure(
          new CompositionRoot({ cwd, ...rootOptions }),
          output,
          'PROJECT_MANIFEST_REQUIRED',
          error,
        );
      }
    }
    let selection: WorkspaceSelection | undefined;
    try {
      selection = await selectWorkspace(commandLine);
    } catch (error) {
      return reportWorkspaceFailure(
        new CompositionRoot({ cwd, ...rootOptions }),
        output,
        'WORKSPACE_SELECTION_FAILED',
        error,
      );
    }
    const compose = (current?: WorkspaceSelection) =>
      new CompositionRoot({
        cwd: current?.context.root ?? cwd,
        initCwd: commandLine.cwd,
        selection: current,
        ...rootOptions,
      });
    const root = compose(selection);

    const changingWorkspace =
      (commandLine.command === 'vendor' && commandLine.index) ||
      (gameCommand &&
        commandLine.command !== 'vendor' &&
        !(commandLine.command === 'patch' && (commandLine.action === 'show' || commandLine.action === 'status'))) ||
      ['add', 'install', 'update', 'remove', 'pack', 'lifecycle-retry', 'permissions'].includes(commandLine.command);
    const preview = 'dryRun' in commandLine && commandLine.dryRun;
    const vendorFailure = (error: unknown) =>
      reportWorkspaceFailure(root, output, 'VENDOR_FINALIZATION_PENDING', error);
    const checkPending = async () => {
      try {
        await assertVendorComplete(root.cwd);
      } catch (error) {
        return vendorFailure(error);
      }
      try {
        await assertInstallationSettled(root.cwd);
      } catch (error) {
        const code = commandLine.command === 'sync' ? 'SHARD_SYNC_FAILED' : 'WORKSPACE_RECOVERY_FAILED';
        return reportWorkspaceFailure(root, output, code, error);
      }
    };
    try {
      if (commandLine.command === 'vendor' || commandLine.command === 'sync' || (changingWorkspace && preview)) {
        const failure = await checkPending();
        if (failure !== undefined) return failure;
      }
      if (
        changingWorkspace &&
        !('dryRun' in commandLine && commandLine.dryRun) &&
        !(commandLine.command === 'permissions' && commandLine.action === 'list')
      ) {
        const directory = join(await projectStateDirectory(root.cwd, 'write'), 'locks');
        // Reject an existing link. The lock writer creates a missing directory with private permissions.
        await stateDirectoryExists(directory, false);
        const lock = new FileRegistryGrantLock(directory, {
          timeoutMessage: 'Timed out waiting for another uapkg command to finish in this workspace.',
        });
        return await lock.withLock('workspace', 'install', async () => {
          // Local generation must never replay transactions affecting installed sources.
          if (commandLine.command === 'vendor' || commandLine.command === 'sync') {
            const failure = await checkPending();
            if (failure !== undefined) return failure;
            return this.dispatch(commandLine, root);
          }
          try {
            await recoverManifestTransactions(root.cwd);
            await recoverInstallTransactions(root.cwd);
            await recoverShardTransactions(root.cwd);
            await recoverPluginTransactions(root.cwd);
          } catch (error) {
            return reportWorkspaceFailure(root, output, 'WORKSPACE_RECOVERY_FAILED', error);
          }
          try {
            await recoverVendor(
              root.cwd,
              commandLine.command === 'install' || commandLine.command === 'lifecycle-retry',
            );
          } catch (error) {
            return vendorFailure(error);
          }
          if (!selection) return this.dispatch(commandLine, root);
          // Waiting for another install or recovering a journal can replace a manifest.
          // Use its current contents, but never redirect a pending edit to a different member.
          let refreshed: WorkspaceSelection | undefined;
          try {
            refreshed = await selectWorkspace(commandLine);
            if (
              !refreshed ||
              refreshed.context.root !== root.cwd ||
              refreshed.member?.path !== selection.member?.path ||
              refreshed.member?.original.name !== selection.member?.original.name ||
              refreshed.member?.original.kind !== selection.member?.original.kind
            ) {
              throw new Error('Workspace selection changed while waiting for the project lock. Retry the command.');
            }
          } catch (error) {
            return reportWorkspaceFailure(root, output, 'WORKSPACE_SELECTION_FAILED', error);
          }
          return this.dispatch(commandLine, compose(refreshed));
        });
      }
      if (changingWorkspace && 'dryRun' in commandLine && commandLine.dryRun) {
        await recoverShardTransactions(root.cwd, 'preview');
      }
      return await this.dispatch(commandLine, root);
    } catch (error) {
      if (!context && !selection) throw error;
      return reportWorkspaceFailure(root, output, 'WORKSPACE_COMMAND_FAILED', error);
    }
  }
  private async dispatch(commandLine: UAPKGCommandLine, root: CompositionRoot): Promise<number> {
    switch (commandLine.command) {
      case 'sync':
        return syncCommand(root, commandLine.outputFormat, commandLine.index);
      case 'experimental':
        return listExperiments(root, commandLine.outputFormat);
      case 'vendor':
        return verifyVendorCommand(root, commandLine);
      case 'link':
        return new LocalPluginCommand(root, {
          ...commandLine,
          checkout: commandLine.checkout === undefined ? undefined : resolve(commandLine.cwd, commandLine.checkout),
        }).execute();
      case 'unlink':
        return new LocalPluginCommand(root, commandLine).execute();
      case 'patch':
        return new PatchCommand(root, commandLine).execute();
      case 'permissions':
      case 'lifecycle-retry':
        return new PermissionsCommand(root, commandLine).execute();
      case 'install':
        return new InstallCommand(root, {
          force: commandLine.force,
          frozen: commandLine.frozen,
          ignorePatchFailures: commandLine.ignorePatchFailures,
          allowUnusedPatches: commandLine.allowUnusedPatches,
          dryRun: commandLine.dryRun,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'add':
        return new AddCommand(root, {
          public: commandLine.public,
          spec: commandLine.source,
          branch: commandLine.branch,
          commit: commandLine.commit,
          subdirectory: commandLine.subdirectory,
          name: commandLine.name,
          pin: commandLine.pin,
          registry: commandLine.registry,
          ignorePatchFailures: commandLine.ignorePatchFailures,
          allowUnusedPatches: commandLine.allowUnusedPatches,
          force: commandLine.force,
          dryRun: commandLine.dryRun,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'update':
        return new UpdateCommand(root, {
          specs: commandLine.specs,
          force: commandLine.force,
          dryRun: commandLine.dryRun,
          recursive: commandLine.recursive,
          ignorePatchFailures: commandLine.ignorePatchFailures,
          allowUnusedPatches: commandLine.allowUnusedPatches,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'remove':
        return new RemoveCommand(root, {
          dryRun: commandLine.dryRun,
          packageName: commandLine.packageName,
          ignorePatchFailures: commandLine.ignorePatchFailures,
          allowUnusedPatches: commandLine.allowUnusedPatches,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'outdated':
        return new OutdatedCommand(root, { outputFormat: commandLine.outputFormat }).execute();

      case 'why':
        return new WhyCommand(root, {
          target: commandLine.target,
          runtime: commandLine.runtime,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'list':
        return new ListCommand(root, {
          depth: commandLine.depth,
          shards: commandLine.shards,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'run':
        return new RunCommand(root, commandLine).execute();

      case 'pack':
        return new PackCommand({
          cwd: root.selection?.member?.directory ?? root.cwd,
          projectRoot: root.selection?.context.root,
          dryRun: commandLine.dryRun,
          allowMissingLfs: commandLine.allowMissingLfs,
          ignoreScripts: commandLine.ignoreScripts,
          outFile: commandLine.outFile && resolve(commandLine.cwd, commandLine.outFile),
        }).execute();

      case 'config':
        return new ConfigCommand({
          cwd: root.cwd,
          action: commandLine.action,
          pathToProperty: commandLine.path,
          rawValue: commandLine.value,
          scope: commandLine.scope,
          output: commandLine.output,
          showOrigin: commandLine.showOrigin,
          trace: commandLine.trace,
        }).execute();

      case 'registry':
        return new RegistryCommand(root, {
          action: commandLine.action,
          name: commandLine.name,
          url: commandLine.url,
          refType: commandLine.refType,
          refValue: commandLine.refValue,
          scope: commandLine.scope,
          output: commandLine.output,
        }).execute();

      case 'login':
        return new LoginCommand(root, {
          registry: commandLine.registry,
          deviceName: commandLine.deviceName,
          reauthorize: commandLine.reauthorize,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'logout':
        return new LogoutCommand(root, {
          registry: commandLine.registry,
          localOnly: commandLine.localOnly,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'whoami':
        return new WhoamiCommand(root, {
          field: commandLine.field,
          registry: commandLine.registry,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'publish':
        return new PublishCommand(root, {
          registry: commandLine.registry,
          owner: commandLine.owner,
          repository: commandLine.repository,
          tag: commandLine.tag,
          asset: commandLine.asset,
          assetPath: commandLine.assetPath,
          auth: commandLine.auth,
          detach: commandLine.detach,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'yank':
      case 'unyank':
      case 'unpublish':
      case 'deprecate':
      case 'undeprecate':
        return new PackageLifecycleCommand(root, {
          operation: commandLine.command,
          packageName: commandLine.packageName,
          packageVersion: commandLine.packageVersion,
          reason: commandLine.reason,
          registry: commandLine.registry,
          auth: commandLine.auth,
          detach: commandLine.detach,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'requests':
        return new RequestsCommand(root, {
          action: commandLine.action,
          requestId: commandLine.requestId,
          registry: commandLine.registry,
          status: commandLine.status,
          watch: commandLine.watch,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'init':
        return new InitCommand(
          root,
          { explicitKind: commandLine.type, shardType: commandLine.shardType, explicitName: commandLine.name },
          new ProjectContextDetector(),
          new InkPromptService(),
        ).execute();

      case 'project-get-name':
        return new ProjectGetNameCommand(root).execute();

      default: {
        const exhaustive: never = commandLine;
        void exhaustive;
        return 1;
      }
    }
  }
}

import { join } from 'node:path';
import type { Recorder } from '@uapkg/session';
import { FileRegistryGrantLock } from '#cli/control-plane/RegistryGrantLock.ts';
import { PermissionsCommand } from '#cli/commands/PermissionsCommand.ts';
import type { UAPKGCommandLine } from '#cli/cli/UAPKGCommandLine.ts';
import { AddCommand } from '#cli/commands/AddCommand.ts';
import { ConfigCommand } from '#cli/commands/ConfigCommand.ts';
import { InitCommand } from '#cli/commands/InitCommand.ts';
import { InstallCommand } from '#cli/commands/InstallCommand.ts';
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
import { UpdateCommand } from '#cli/commands/UpdateCommand.ts';
import { WhoamiCommand } from '#cli/commands/WhoamiCommand.ts';
import { WhyCommand } from '#cli/commands/WhyCommand.ts';
import { InkPromptService } from '#cli/prompts/InkPromptService.tsx';
import { ProjectContextDetector } from '#cli/prompts/ProjectContextDetector.ts';
import { CompositionRoot } from '#cli/app/CompositionRoot.ts';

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
    const root = new CompositionRoot({ cwd: commandLine.cwd, invocation, session });

    const changingWorkspace = ['add', 'install', 'update', 'remove', 'pack', 'lifecycle-retry', 'permissions'].includes(
      commandLine.command,
    );
    if (
      changingWorkspace &&
      !('dryRun' in commandLine && commandLine.dryRun) &&
      !(commandLine.command === 'permissions' && commandLine.action === 'list')
    ) {
      const lock = new FileRegistryGrantLock(join(root.cwd, '.uapkg', 'locks'));
      return lock.withLock('workspace', 'install', () => this.dispatch(commandLine, root));
    }
    return this.dispatch(commandLine, root);
  }
  private async dispatch(commandLine: UAPKGCommandLine, root: CompositionRoot): Promise<number> {
    switch (commandLine.command) {
      case 'permissions':
      case 'lifecycle-retry':
        return new PermissionsCommand(root, commandLine).execute();
      case 'install':
        return new InstallCommand(root, {
          force: commandLine.force,
          frozen: commandLine.frozen,
          dryRun: commandLine.dryRun,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'add':
        return new AddCommand(root, {
          spec: commandLine.source,
          branch: commandLine.branch,
          commit: commandLine.commit,
          subdirectory: commandLine.subdirectory,
          name: commandLine.name,
          pin: commandLine.pin,
          dev: commandLine.dev,
          registry: commandLine.registry,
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
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'remove':
        return new RemoveCommand(root, {
          packageName: commandLine.packageName,
          ignoreReleaseAge: commandLine.ignoreReleaseAge,
          ignoreScripts: commandLine.ignoreScripts,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'outdated':
        return new OutdatedCommand(root, { outputFormat: commandLine.outputFormat }).execute();

      case 'why':
        return new WhyCommand(root, {
          target: commandLine.target,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'list':
        return new ListCommand(root, {
          depth: commandLine.depth,
          outputFormat: commandLine.outputFormat,
        }).execute();

      case 'pack':
        return new PackCommand({
          cwd: commandLine.cwd,
          dryRun: commandLine.dryRun,
          allowMissingLfs: commandLine.allowMissingLfs,
          ignoreScripts: commandLine.ignoreScripts,
          outFile: commandLine.outFile,
        }).execute();

      case 'config':
        return new ConfigCommand({
          cwd: commandLine.cwd,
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
          { explicitKind: commandLine.type, explicitName: commandLine.name },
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

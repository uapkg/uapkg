import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOption, withPatchPolicyOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class RemoveCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'remove <package>',
      'Remove a dependency from uapkg.json and update installed packages',
      (builder) =>
        withWorkspaceOption(withPatchPolicyOptions(builder))
          .positional('package', { type: 'string', demandOption: true, describe: 'Package name to remove' })
          .option('shard', { type: 'boolean', default: false, describe: 'Target the shards section' })
          .option('ignore-scripts', {
            type: 'boolean',
            default: false,
            describe: 'Skip executable lifecycle hooks and integrations',
          })
          .option('dry-run', { type: 'boolean', default: false, describe: 'Preview removal' })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' })
          .option('ignore-release-age', {
            type: 'boolean',
            default: false,
            describe: 'Resolve packages without the minimum release age policy',
          }),
      (argv) => {
        sink.set(
          this.factory.createRemove(String(argv.package), {
            workspace: argv.workspace,
            cwd: process.cwd(),
            shard: argv.shard,
            dryRun: argv['dry-run'],
            ignoreScripts: argv['ignore-scripts'],
            ignorePatchFailures: argv['ignore-patch-failures'],
            allowUnusedPatches: argv['allow-unused-patches'],
            ignoreReleaseAge: argv['ignore-release-age'],
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

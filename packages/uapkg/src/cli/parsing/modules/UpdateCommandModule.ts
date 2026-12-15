import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOptions, withPatchPolicyOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class UpdateCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink) {
    return parser.command(
      'update [specs..]',
      'Update dependencies and the lockfile',
      (builder) =>
        withWorkspaceOptions(withPatchPolicyOptions(builder))
          .positional('specs', { type: 'string', array: true, describe: 'Package names with optional version ranges' })
          .option('shard', { type: 'boolean', default: false, describe: 'Target the shards section' })
          .option('ignore-scripts', {
            type: 'boolean',
            default: false,
            describe: 'Skip executable lifecycle hooks and integrations',
          })
          .option('dry-run', {
            type: 'boolean',
            default: false,
            describe: 'Preview installation; the manifest, lockfile, and registry cache may still change',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' })
          .option('recursive', {
            type: 'boolean',
            default: false,
            describe: 'Also update the direct and indirect dependencies of the selected packages',
          })
          .option('ignore-release-age', {
            type: 'boolean',
            default: false,
            describe: 'Resolve packages without the minimum release age policy',
          }),
      (argv) => {
        const specsArg = argv.specs;
        const specs = Array.isArray(specsArg) ? (specsArg.filter((v) => typeof v === 'string') as string[]) : [];
        sink.set(
          this.factory.createUpdate({
            workspace: argv.workspace,
            workspaces: argv.workspaces,
            cwd: process.cwd(),
            shard: argv.shard,
            ignoreScripts: argv['ignore-scripts'],
            ignorePatchFailures: argv['ignore-patch-failures'],
            allowUnusedPatches: argv['allow-unused-patches'],
            specs,
            force: argv.force === true,
            dryRun: argv['dry-run'],
            recursive: argv.recursive,
            ignoreReleaseAge: argv['ignore-release-age'],
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

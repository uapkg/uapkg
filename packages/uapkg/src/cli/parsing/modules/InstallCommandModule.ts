import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withPatchPolicyOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class InstallCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink) {
    return parser.command(
      'install',
      'Install dependencies from uapkg.json',
      (builder) =>
        withPatchPolicyOptions(builder)
          .option('ignore-scripts', {
            type: 'boolean',
            default: false,
            describe: 'Skip executable lifecycle hooks and integrations',
          })
          .option('frozen', {
            type: 'boolean',
            default: false,
            describe: 'Install from the existing uapkg.lock without resolving new versions',
          })
          .option('dry-run', {
            type: 'boolean',
            default: false,
            describe: 'Preview installation; the lockfile and registry cache may still change',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' })
          .option('ignore-release-age', {
            type: 'boolean',
            default: false,
            describe: 'Resolve packages without the minimum release age policy',
          })
          .check((argv) => {
            if (argv.force && argv.frozen) throw new Error('--force and --frozen are mutually exclusive');
            if (argv.frozen && (argv['ignore-patch-failures'] || argv['allow-unused-patches']))
              throw new Error('--frozen cannot be combined with --ignore-patch-failures or --allow-unused-patches');
            return true;
          }),
      (argv) => {
        sink.set(
          this.factory.createInstall({
            cwd: process.cwd(),
            ignoreScripts: argv['ignore-scripts'],
            ignorePatchFailures: argv['ignore-patch-failures'],
            allowUnusedPatches: argv['allow-unused-patches'],
            force: argv.force === true,
            frozen: argv.frozen,
            dryRun: argv['dry-run'],
            ignoreReleaseAge: argv['ignore-release-age'],
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOption, withPatchPolicyOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class AddCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink) {
    return parser.command(
      'add <source>',
      'Add a dependency to uapkg.json and install it',
      (builder) =>
        withWorkspaceOption(withPatchPolicyOptions(builder))
          .positional('source', {
            type: 'string',
            describe: 'Package with optional range, workspace: or catalog: reference, Git URL, or local folder',
            demandOption: true,
          })
          .option('branch', { type: 'string', requiresArg: true, describe: 'Use this Git branch' })
          .option('commit', { type: 'string', requiresArg: true, describe: 'Pin this full Git commit ID' })
          .conflicts('commit', 'branch')
          .option('subdirectory', {
            type: 'string',
            requiresArg: true,
            describe: 'Package folder inside the Git repository',
          })
          .option('name', { type: 'string', requiresArg: true, describe: 'Package name for a plain Unreal Git plugin' })
          .option('shard', {
            type: 'boolean',
            default: false,
            describe: 'Require a shard. Optional for registry packages and local folders, required for Git shards',
          })
          .option('public', {
            type: 'boolean',
            default: false,
            describe: 'Expose a dependency through build.publicShards when authoring a shard (defaults to private)',
          })
          .option('ignore-scripts', {
            type: 'boolean',
            default: false,
            describe: 'Skip executable lifecycle hooks and integrations',
          })
          .option('pin', {
            type: 'boolean',
            default: false,
            describe: 'Add or replace the project override for this dependency',
          })
          .option('dev', { type: 'boolean', default: false, describe: 'Add to devDependencies' })
          .option('registry', {
            type: 'string',
            requiresArg: true,
            describe: 'Registry alias, uses "default" when omitted',
          })
          .option('dry-run', {
            type: 'boolean',
            default: false,
            describe: 'Preview installation; the manifest, lockfile, and registry cache may still change',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' })
          .option('ignore-release-age', {
            type: 'boolean',
            default: false,
            describe: 'Resolve packages without the minimum release age policy',
          }),
      (argv) => {
        sink.set(
          this.factory.createAdd(String(argv.source), {
            workspace: argv.workspace,
            cwd: process.cwd(),
            shard: argv.shard,
            public: argv.public,
            branch: argv.branch,
            commit: argv.commit,
            subdirectory: argv.subdirectory,
            name: argv.name,
            ignoreScripts: argv['ignore-scripts'],
            ignorePatchFailures: argv['ignore-patch-failures'],
            allowUnusedPatches: argv['allow-unused-patches'],
            force: argv.force === true,
            pin: argv.pin,
            dev: argv.dev,
            registry: typeof argv.registry === 'string' ? argv.registry : undefined,
            dryRun: argv['dry-run'],
            ignoreReleaseAge: argv['ignore-release-age'],
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

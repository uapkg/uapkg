import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class WhyCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'why <package>',
      'Show up to 50 dependency paths and their total count, or identify a generated UapkgRt_ runtime module',
      (builder) =>
        withWorkspaceOptions(builder)
          .positional('package', {
            type: 'string',
            demandOption: true,
            describe: 'Package name or generated UapkgRt_ module name',
          })
          .option('runtime', {
            type: 'boolean',
            describe: 'Show locked shard consumers, sources and generated runtime modules offline',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' }),
      (argv) => {
        sink.set(
          this.factory.createWhy(String(argv.package), {
            runtime: argv.runtime,
            workspace: argv.workspace,
            workspaces: argv.workspaces,
            cwd: process.cwd(),
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

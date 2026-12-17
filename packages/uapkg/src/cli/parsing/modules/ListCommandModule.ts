import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class ListCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'list',
      'Show installed packages from the lockfile',
      (builder) =>
        withWorkspaceOptions(builder)
          .option('shards', {
            type: 'boolean',
            describe:
              'List all locked shards and generated runtime modules offline. Use --depth 0 for direct shards only',
          })
          .option('depth', {
            type: 'number',
            describe: 'Use 0 for declared dependencies only or a positive value to include all transitive dependencies',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit JSON on stdout' }),
      (argv) => {
        sink.set(
          this.factory.createList({
            workspace: argv.workspace,
            workspaces: argv.workspaces,
            cwd: process.cwd(),
            shards: argv.shards,
            depth: argv.depth,
            outputFormat: argv.json ? 'json' : 'text',
          }),
        );
      },
    );
  }
}

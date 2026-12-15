import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class OutdatedCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'outdated',
      'Show declared dependencies whose installed version lags behind wanted/latest',
      (builder) =>
        withWorkspaceOptions(builder).option('json', {
          type: 'boolean',
          default: false,
          describe: 'Emit a single JSON object on stdout',
        }),
      (argv) => {
        sink.set(
          this.factory.createOutdated({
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

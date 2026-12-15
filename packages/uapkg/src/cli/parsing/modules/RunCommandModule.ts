import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
import { withWorkspaceOptions } from '#cli/cli/parsing/modules/sharedOptions.ts';

export class RunCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink) {
    return parser.command(
      'run [name]',
      'List scripts or run a uapkg.json script, forwarding arguments after --',
      (builder) =>
        withWorkspaceOptions(builder)
          .parserConfiguration({ 'populate--': true, 'parse-positional-numbers': false })
          .positional('name', { type: 'string', describe: 'Script name' })
          .option('if-present', {
            type: 'boolean',
            default: false,
            describe: 'Succeed when the named script is missing',
          })
          .option('project', {
            type: 'boolean',
            default: false,
            describe: 'Use scripts from the enclosing game project',
          })
          .check((argv) => {
            if (argv.project && (argv.workspace || argv.workspaces))
              throw new Error('--project cannot be used with --workspace or --workspaces');
            return true;
          })
          .option('dry-run', {
            type: 'boolean',
            default: false,
            describe: 'Preview the selected script without running it',
          })
          .option('json', {
            type: 'boolean',
            default: false,
            describe: 'Output the script list or a --dry-run preview as JSON',
          }),
      (argv) => {
        sink.set(
          this.factory.createRun(argv.name, {
            workspace: argv.workspace,
            workspaces: argv.workspaces,
            ifPresent: argv['if-present'],
            project: argv.project,
            dryRun: argv['dry-run'],
            outputFormat: argv.json ? 'json' : 'text',
            args: Array.isArray(argv['--']) ? argv['--'].map(String) : [],
          }),
        );
      },
    );
  }
}

import type { Argv } from 'yargs';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';
export class ExperimentalCommandModule implements UAPKGCommandModule {
  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'experimental <action>',
      'List experimental features and opt-ins for the nearest manifest',
      (args) =>
        args
          .positional('action', { choices: ['list'] as const, demandOption: true })
          .option('json', { type: 'boolean', default: false, describe: 'Emit machine-readable output' }),
      (args) => sink.set({ command: 'experimental', cwd: process.cwd(), outputFormat: args.json ? 'json' : 'text' }),
    );
  }
}

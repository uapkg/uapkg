import type { Argv } from 'yargs';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';

export class SyncCommandModule implements UAPKGCommandModule {
  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'sync',
      'Refresh project shard bindings, shared runtimes and IDE navigation offline from installed sources',
      (args) => args.option('json', { type: 'boolean', default: false, describe: 'Emit machine-readable output' }),
      (args) => sink.set({ command: 'sync', cwd: process.cwd(), outputFormat: args.json ? 'json' : 'text' }),
    );
  }
}

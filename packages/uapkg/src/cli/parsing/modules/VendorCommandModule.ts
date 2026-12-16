import type { Argv } from 'yargs';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';

export class VendorCommandModule implements UAPKGCommandModule {
  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'vendor <action>',
      'Verify the vendored project locally, without fetching dependencies or running hooks',
      (args) =>
        args
          .positional('action', { choices: ['verify'] as const, demandOption: true })
          .option('index', {
            type: 'boolean',
            default: false,
            describe: 'Regenerate local shard navigation after verification',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit machine-readable output' }),
      (args) =>
        sink.set({
          command: 'vendor',
          cwd: process.cwd(),
          index: args.index,
          outputFormat: args.json ? 'json' : 'text',
        }),
    );
  }
}

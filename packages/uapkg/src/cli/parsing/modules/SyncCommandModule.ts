import type { Argv } from 'yargs';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';

export class SyncCommandModule implements UAPKGCommandModule {
  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser.command(
      'sync',
      'Refresh local plugin mounts, shard bindings, runtime shards and IDE navigation offline',
      (args) =>
        args
          .option('index', {
            type: 'boolean',
            describe: 'Refresh IDE navigation for this sync even when install.shardIndexing is disabled',
          })
          .option('json', { type: 'boolean', default: false, describe: 'Emit machine-readable output' }),
      (args) =>
        sink.set({ command: 'sync', cwd: process.cwd(), index: args.index, outputFormat: args.json ? 'json' : 'text' }),
    );
  }
}

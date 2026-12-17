import type { Argv } from 'yargs';
import { createUAPKGCommandLineFactory } from '#cli/cli/UAPKGCommandLine.ts';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';

export class InitCommandModule implements UAPKGCommandModule {
  private readonly factory = createUAPKGCommandLineFactory();

  register(parser: Argv, sink: CommandLineSink) {
    return parser.command(
      'init',
      'Initialize uapkg.json',
      (builder) =>
        builder
          .option('type', {
            type: 'string',
            alias: 'kind',
            choices: ['project', 'plugin', 'shard'] as const,
            describe: 'Manifest type',
          })
          .option('shard-type', {
            type: 'string',
            choices: ['embedded', 'runtime'] as const,
            describe: 'Required for --kind shard. Embed in each consuming module or generate a runtime module.',
          })
          .option('name', {
            type: 'string',
            describe: 'Package name',
          }),
      (argv) => {
        sink.set(
          this.factory.createInit({
            cwd: process.cwd(),
            type: argv.type,
            shardType: argv['shard-type'],
            name: typeof argv.name === 'string' ? argv.name : undefined,
          }),
        );
      },
    );
  }
}

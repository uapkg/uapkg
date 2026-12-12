import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { parseReleaseAgeMilliseconds } from '@uapkg/common';
import { UAPKG_BUILD_METADATA } from '#cli/build/BuildMetadata.ts';
import type { UAPKGCommandLine } from '#cli/cli/UAPKGCommandLine.ts';
import { UAPKGParserRegistry } from '#cli/cli/parsing/UAPKGParserRegistry.ts';

export class UAPKGCommandLineParser {
  constructor(private readonly registry = new UAPKGParserRegistry()) {}

  async parse(rawArgv = process.argv): Promise<UAPKGCommandLine> {
    let parsed: UAPKGCommandLine | undefined;

    const parser = this.registry
      .registerAll(
        yargs(hideBin(rawArgv))
          .scriptName('uapkg')
          .usage('$0 <command> [args]')
          .version(UAPKG_BUILD_METADATA.displayVersion)
          .option('force', {
            type: 'boolean',
            describe: 'Allow the current command to proceed through supported conflicts',
          })
          .option('min-release-age', {
            type: 'string',
            requiresArg: true,
            describe: 'Override the minimum release age for this invocation (e.g. 3d, 12h, or 0 to disable)',
            coerce: (value: unknown) => {
              if (typeof value !== 'string' || parseReleaseAgeMilliseconds(value) === undefined) {
                throw new Error('--min-release-age requires one valid duration, such as 3d, 12h, or 0');
              }
              return value;
            },
          })
          .option('debug-info', {
            type: 'boolean',
            describe: 'Print diagnostic information without running a command',
          })
          .demandCommand(1)
          .strict()
          .help(),
        {
          set(commandLine) {
            parsed = commandLine;
          },
        },
      )
      .wrap(Math.min(120, yargs().terminalWidth()));

    const flags = await parser.parseAsync();

    if (!parsed) {
      throw new Error('[uapkg] Failed to resolve command line input');
    }

    return {
      ...parsed,
      ...(flags.force === true ? { force: true } : {}),
      ...(typeof flags['min-release-age'] === 'string' ? { minimumReleaseAge: flags['min-release-age'] } : {}),
    };
  }
}

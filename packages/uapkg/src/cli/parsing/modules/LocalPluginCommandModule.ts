import type { Argv } from 'yargs';
import { splitOverrideSelector } from '@uapkg/package-manifest-schema';
import type { CommandLineSink, UAPKGCommandModule } from '#cli/cli/parsing/contracts/UAPKGCommandModule.ts';

export class LocalPluginCommandModule implements UAPKGCommandModule {
  register(parser: Argv, sink: CommandLineSink): Argv {
    return parser
      .command(
        'link <target> [folder]',
        'Use a local plugin or shard folder, or repair a recorded link',
        (args) =>
          args
            .positional('target', {
              type: 'string',
              demandOption: true,
              describe: 'Package selector (common@^2) or checkout folder (../MeshTools)',
            })
            .positional('folder', { type: 'string', describe: 'Package folder to use instead of the recorded folder' })
            .option('dry-run', { type: 'boolean', describe: 'Show what would change in the project' })
            .option('json', { type: 'boolean', describe: 'Emit machine-readable output' }),
        (args) =>
          sink.set({
            command: 'link',
            cwd: process.cwd(),
            ...(args.folder === undefined && !splitOverrideSelector(args.target)
              ? { checkout: args.target }
              : { packageName: args.target, checkout: args.folder }),
            ...(args['dry-run'] && { dryRun: true }),
            outputFormat: args.json ? 'json' : 'text',
          }),
      )
      .command(
        'unlink <package>',
        'Restore a plugin or shard dependency and apply its saved patch',
        (args) =>
          args
            .positional('package', { type: 'string', demandOption: true })
            .option('dry-run', { type: 'boolean', describe: 'Show what would change in the project' })
            .option('json', { type: 'boolean', describe: 'Emit machine-readable output' }),
        (args) =>
          sink.set({
            command: 'unlink',
            cwd: process.cwd(),
            packageName: args.package,
            ...(args['dry-run'] && { dryRun: true }),
            outputFormat: args.json ? 'json' : 'text',
          }),
      )
      .command(
        'patch <action> <package>',
        'Review installed edits (status), save them (update), or show or remove the saved project patch',
        (args) =>
          args
            .positional('action', { choices: ['status', 'update', 'show', 'remove'] as const, demandOption: true })
            .positional('package', { type: 'string', demandOption: true })
            .option('include', {
              type: 'string',
              array: true,
              describe: 'Select package-relative files, folders or quoted glob patterns',
            })
            .option('exclude', {
              type: 'string',
              array: true,
              describe: 'Exclude package-relative files, folders or quoted glob patterns',
            })
            .option('include-binary-changes', {
              type: 'boolean',
              alias: 'binary',
              describe: 'Include changed binary files',
            })
            .option('dry-run', { type: 'boolean', describe: 'Preview a patch update or removal' })
            .option('diff', { type: 'boolean', describe: 'Show the unsaved text changes selected by patch status' })
            .option('json', { type: 'boolean', describe: 'Emit machine-readable output' }),
        (args) =>
          sink.set({
            command: 'patch',
            action: args.action,
            cwd: process.cwd(),
            packageName: args.package,
            include: args.include,
            exclude: args.exclude,
            binary: args['include-binary-changes'],
            ...(args.diff && { diff: true }),
            dryRun: args['dry-run'],
            json: args.json,
          }),
      );
  }
}

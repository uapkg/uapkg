import { join, resolve } from 'node:path';
import { createConfig } from '@uapkg/config';
import { DiagnosticBag, type Diagnostic } from '@uapkg/diagnostics';
import { ManifestReader } from '@uapkg/package-manifest';
import { runScript } from '@uapkg/script-runner';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { gameProjectRoot } from '#cli/app/GameProjectRoot.ts';
import type { RunCommandLine } from '#cli/cli/UAPKGCommandLine.ts';
import type { Command } from '#cli/commands/Command.ts';

export type RunCommandOptions = Pick<
  RunCommandLine,
  'name' | 'args' | 'ifPresent' | 'project' | 'dryRun' | 'outputFormat'
>;

export class RunCommand implements Command {
  constructor(
    private readonly root: CompositionRoot,
    private readonly options: RunCommandOptions,
  ) {}

  async execute(): Promise<number> {
    const { name, args, ifPresent, project, dryRun, outputFormat } = this.options;
    const json = outputFormat === 'json';
    if (name === undefined && (ifPresent || args.length)) {
      return this.fail(
        'SCRIPT_NAME_REQUIRED',
        'Provide a script name before using --if-present or forwarding arguments.',
      );
    }
    if (json && name !== undefined && !dryRun) {
      const run = `uapkg run ${name}${project ? ' --project' : ''}`;
      return this.fail(
        'SCRIPT_JSON_UNSUPPORTED',
        `--json is only supported when listing or previewing scripts. Use ${run} --dry-run --json to preview, or ${run} -- --json to pass --json to the script.`,
      );
    }
    const initCwd = resolve(this.root.initCwd ?? this.root.cwd);
    const selection = this.root.selection;
    const diagnostics = selection?.context.diagnostics ?? [];
    if (!json) this.root.diagnostics.reportAll(diagnostics);
    const rows: unknown[] = [];
    if (selection?.all) {
      for (const member of selection.context.members) {
        if (!json && name === undefined) process.stdout.write(member.original.name + '\n');
        const status = await this.runOne(member.directory, initCwd, (data) =>
          rows.push({ workspace: member.original.name, ...data }),
        );
        if (status) return status;
      }
      if (json) this.root.json.emitSuccess('run', { workspaces: rows }, diagnostics);
      return 0;
    }
    let cwd: string;
    if (project) {
      try {
        cwd = await gameProjectRoot(initCwd);
      } catch (error) {
        return this.fail('PROJECT_MANIFEST_REQUIRED', error instanceof Error ? error.message : String(error));
      }
    } else {
      cwd = selection?.member?.directory ?? this.root.config.manifestRoot;
    }

    return this.runOne(cwd, initCwd, (data) => this.root.json.emitSuccess('run', data, diagnostics));
  }

  private async runOne(cwd: string, initCwd: string, record: (data: object) => void): Promise<number> {
    const { name, args, ifPresent, project, dryRun, outputFormat } = this.options;
    const json = outputFormat === 'json';
    const result = await new ManifestReader().read(cwd);
    if (!result.ok) return this.reportFailure(result.diagnostics);
    const manifest = result.value;
    const scripts = manifest.scripts ?? {};
    const paths = { cwd, initCwd, manifest: join(cwd, 'uapkg.json') };
    if (name === undefined) {
      if (json) record({ ...paths, scripts });
      else {
        const entries = Object.entries(scripts);
        if (!entries.length) process.stdout.write(`No scripts defined in "${paths.manifest}".\n`);
        for (const [script, command] of entries) process.stdout.write(`${script}: ${command}\n`);
      }
      return 0;
    }

    if (!Object.hasOwn(scripts, name)) {
      if (ifPresent) {
        if (json) record({ ...paths, name, dryRun, skipped: true });
        return 0;
      }
      const list = project ? 'uapkg run --project' : 'uapkg run';
      return this.fail(
        'SCRIPT_NOT_FOUND',
        `Missing script "${name}" in "${paths.manifest}". Run "${list}" to list available scripts.`,
      );
    }

    // An explicit host run must not pick up a plugin's shell override.
    const config = project ? createConfig({ cwd }) : this.root.config;
    const shell = config.get('exec.shell');
    if (typeof shell !== 'string' || !shell.trim()) {
      return this.fail('INVALID_SCRIPT_SHELL', 'Set exec.shell to a shell executable name or path.');
    }
    const invocation = { command: scripts[name]!, cwd, initCwd, shell, args };
    if (dryRun) {
      if (json) record({ ...invocation, manifest: paths.manifest, name, dryRun });
      else {
        process.stdout.write(
          [
            `Would run "${name}" from "${paths.manifest}"`,
            `  Command: ${invocation.command}`,
            `  Arguments: ${JSON.stringify(args)}`,
            `  Shell: ${shell}`,
            `  Working directory: ${cwd}`,
            `  INIT_CWD: ${initCwd}`,
          ].join('\n') + '\n',
        );
      }
      return 0;
    }

    // Leave stdout entirely to the script so callers can pipe its results.
    const verbose = config.get('term.verbose') === true;
    if (verbose || config.get('term.quiet') !== true)
      process.stderr.write(`Running script "${name}"${this.root.selection?.all ? ' in ' + manifest.name : ''}\n`);
    if (verbose) process.stderr.write(`Using shell "${shell}" in "${cwd}"\n`);
    try {
      return await runScript({
        ...invocation,
        env: {
          UAPKG_PACKAGE_NAME: manifest.name,
          UAPKG_PACKAGE_VERSION: manifest.version,
          UAPKG_PACKAGE_KIND: manifest.kind,
          UAPKG_PACKAGE_JSON: paths.manifest,
          UAPKG_SCRIPT_NAME: name,
        },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.fail('SCRIPT_LAUNCH_FAILED', `Could not run "${name}" using exec.shell "${shell}". ${reason}`);
    }
  }

  private fail(code: string, message: string): number {
    const diagnostics = new DiagnosticBag();
    diagnostics.addError(code, message, { cwd: this.root.cwd });
    return this.reportFailure(diagnostics.all());
  }

  private reportFailure(diagnostics: readonly Diagnostic[]): number {
    if (this.options.outputFormat === 'json')
      this.root.json.emitError('run', [...(this.root.selection?.context.diagnostics ?? []), ...diagnostics]);
    else this.root.diagnostics.reportAll(diagnostics);
    return 1;
  }
}

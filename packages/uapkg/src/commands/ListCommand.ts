import { installedWithPatch, observePluginLink, pluginInstallPath, type ObservedPluginLink } from '@uapkg/installer';
import { patchSelector, type LockDependency } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import type { Command } from '#cli/commands/Command.ts';
import { describePluginLink } from '#cli/commands/PluginLinkStatus.ts';

interface ListedPlugin {
  installPath: string;
  configured?: string;
  link?: ObservedPluginLink;
  patch?: { path: string; state: 'installed' | 'suspended' | 'saved' };
}

export interface ListCommandOptions {
  readonly depth: number;
  readonly outputFormat: 'text' | 'json';
}

/**
 * `uapkg list [--depth N]` — renders the resolved dependency tree.
 *
 * Pulls the lockfile via {@link PackageManifest.readLockfile}. A depth of 0
 * prints only root declarations; `Infinity` prints everything (duplicates
 * guarded so cycles can't loop forever).
 */
export class ListCommand implements Command {
  public constructor(
    private readonly root: CompositionRoot,
    private readonly options: ListCommandOptions,
  ) {}

  private formatPackage(name: string, entry: LockDependency, plugin?: ListedPlugin): string {
    const git = entry.git;
    const revision = git ? (git.plain ? '' : entry.version + '#') + git.commit.slice(0, 12) : entry.version;
    let row = `  ${name}@${revision}  [${git?.url ?? entry.registry}]`;
    if (plugin?.link) {
      if (plugin.link.state === 'linked') row += ' → ' + plugin.link.actual;
      else {
        row += '  ' + describePluginLink(plugin.link, plugin.installPath, name);
        if (plugin.configured) row += ` uapkg.json specifies "${plugin.configured}".`;
      }
    }
    if (plugin?.patch) {
      if (plugin.patch.state === 'suspended') row += '  (saved patch suspended)';
      else if (plugin.patch.state === 'installed') row += '  (installed with ' + plugin.patch.path + ')';
      else row += '  (saved patch: ' + plugin.patch.path + ')';
    }
    return row + '\n';
  }

  public async execute(): Promise<number> {
    const manifestResult = await this.root.packageManifest.readManifest();
    const lockfileResult = await this.root.packageManifest.getLockfileForReadOnly();

    if (!manifestResult.ok) {
      if (this.options.outputFormat === 'json') {
        this.root.json.emit({
          status: 'error',
          command: 'list',
          diagnostics: [...(manifestResult.diagnostics ?? [])],
        });
      } else {
        this.root.diagnostics.reportAll(manifestResult.diagnostics);
      }
      return 1;
    }

    if (!lockfileResult.ok) {
      if (this.options.outputFormat === 'json') {
        this.root.json.emit({
          status: 'error',
          command: 'list',
          diagnostics: [...(lockfileResult.diagnostics ?? [])],
        });
      } else {
        this.root.diagnostics.reportAll(lockfileResult.diagnostics);
      }
      return 1;
    }

    if (this.options.outputFormat === 'text') {
      this.root.diagnostics.reportAll(lockfileResult.diagnostics);
    }

    const lockfile = lockfileResult.value;
    const packages: Record<string, LockDependency> = lockfile.packages;
    const manifest = manifestResult.value;
    const declared = Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    });

    const plugins: Record<string, ListedPlugin> = Object.create(null);
    if (manifest.kind === 'project') {
      const names =
        this.options.outputFormat === 'json' || this.options.depth > 0 ? Object.keys(lockfile.packages) : declared;
      for (const name of names) {
        const entry = Object.hasOwn(packages, name) ? packages[name] : undefined;
        if (!entry) continue;
        const installPath = pluginInstallPath(name, lockfile, manifest);
        const configured = manifest.overrides?.[name]?.local;
        const link = await observePluginLink(this.root.cwd, installPath, configured);
        const path = manifest.patchedDependencies?.[patchSelector(name, entry)];
        if (!link && !path) continue;
        const plugin: ListedPlugin = { installPath, configured, link };
        if (path) {
          let state: NonNullable<ListedPlugin['patch']>['state'] = 'saved';
          if (link?.state === 'linked') state = 'suspended';
          else if (
            !link &&
            entry.patch?.path === path &&
            (await installedWithPatch(this.root.cwd, name, installPath, entry))
          )
            state = 'installed';
          plugin.patch = { path, state };
        }
        plugins[name] = plugin;
      }
    }

    if (this.options.outputFormat === 'json') {
      this.root.json.emit({
        status: 'ok',
        command: 'list',
        data: { declared, packages: lockfile.packages, ...(Object.keys(plugins).length && { plugins }) },
        diagnostics: lockfileResult.diagnostics,
      });
      return 0;
    }

    process.stdout.write(`${this.root.cwd}\n`);
    for (const name of declared) {
      const locked = Object.hasOwn(packages, name) ? packages[name] : undefined;
      if (!locked) {
        process.stdout.write(`  ${name} (not in lockfile)\n`);
        continue;
      }
      process.stdout.write(this.formatPackage(name, locked, plugins[name]));
    }
    if (this.options.depth > 0) {
      const remaining = Object.entries(packages).filter(([name]) => !declared.includes(name));
      if (remaining.length > 0) {
        process.stdout.write('  --- transitive ---\n');
        for (const [name, locked] of remaining) {
          process.stdout.write(this.formatPackage(name, locked, plugins[name]));
        }
      }
    }
    return 0;
  }
}

import { installedWithPatch, observePluginLink, pluginInstallPath, type ObservedPluginLink } from '@uapkg/installer';
import type { WorkspaceMember } from '@uapkg/package-manifest';
import {
  patchSelector,
  type LockDependency,
  type Lockfile,
  type LockShard,
  type Manifest,
} from '@uapkg/package-manifest-schema';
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

/** A member sees its own direct dependencies and their transitive closure. */
function memberGraph(lock: Lockfile, member: WorkspaceMember, declared: string[]) {
  const rootShards = lock.workspaces?.members[member.original.name]?.shards;
  const sources: Record<string, LockDependency> = lock.packages;
  const packages: Record<string, LockDependency> = Object.create(null);
  const shards: Record<string, LockShard> = Object.create(null);
  const ids = new Set(Object.values(rootShards ?? {}));
  const names = new Set(declared);
  for (const name of names) {
    const entry = Object.hasOwn(sources, name) ? sources[name] : undefined;
    if (!entry) continue;
    packages[name] = entry;
    for (const next of Object.keys(entry.dependencies ?? {})) names.add(next);
    for (const id of Object.values(entry.shards ?? {})) ids.add(id);
  }
  for (const id of ids) {
    const entry = lock.shards?.[id];
    if (!entry) continue;
    shards[id] = entry;
    for (const next of Object.values(entry.shards ?? {})) ids.add(next);
  }
  return { packages, ...(rootShards || Object.keys(shards).length ? { shards, rootShards } : {}) };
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

  private formatPackage(
    lock: Lockfile,
    name: string,
    entry: LockDependency | LockShard,
    plugin?: ListedPlugin,
  ): string {
    const git = entry.git;
    const revision = git ? (git.plain ? '' : entry.version + '#') + git.commit.slice(0, 12) : entry.version;
    const source = entry.local
      ? (lock.workspaces?.members[name]?.path === entry.local ? 'workspace ' : 'local:') + entry.local
      : (git?.url ?? entry.registry);
    let row = `  ${'name' in entry ? 'shard ' : ''}${name}@${revision}  [${source}]`;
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

    const selection = this.root.selection;
    const diagnostics = [...(selection?.context.diagnostics ?? []), ...lockfileResult.diagnostics];
    const json = this.options.outputFormat === 'json';
    if (!json) this.root.diagnostics.reportAll(diagnostics);
    const lock = lockfileResult.value;
    const manifest = manifestResult.value;
    if (selection?.all) {
      const workspaces = [];
      for (const member of selection.context.members) workspaces.push(await this.view(lock, manifest, member));
      if (json) this.root.json.emitSuccess('list', { workspaces }, diagnostics);
    } else {
      const data = await this.view(lock, manifest, selection?.member);
      if (json) this.root.json.emitSuccess('list', data, diagnostics);
    }
    return 0;
  }

  private async view(lock: Lockfile, manifest: Manifest, member?: WorkspaceMember) {
    const owner = member?.original ?? manifest;
    const declared = Object.keys({ ...owner.dependencies, ...owner.devDependencies, ...owner.peerDependencies });
    const lockfile = member ? memberGraph(lock, member, declared) : lock;
    const packages: Record<string, LockDependency> = lockfile.packages;

    const plugins: Record<string, ListedPlugin> = Object.create(null);
    if (manifest.kind === 'project') {
      const names =
        this.options.outputFormat === 'json' || this.options.depth > 0 ? Object.keys(lockfile.packages) : declared;
      for (const name of names) {
        const entry = Object.hasOwn(packages, name) ? packages[name] : undefined;
        if (!entry || entry.local) continue;
        const installPath = pluginInstallPath(name, lock, manifest);
        const configured = manifest.overrides?.[entry.override ?? name]?.link;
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

    const shardLinks: Record<string, string> = {};
    for (const [id, entry] of Object.entries(lockfile.shards ?? {})) {
      const link = manifest.kind === 'project' && manifest.overrides?.[entry.override ?? entry.name]?.link;
      if (link) shardLinks[id] = link;
    }
    if (this.options.outputFormat === 'json')
      return {
        ...(member ? { workspace: member.original.name } : lock.workspaces ? { workspaces: lock.workspaces } : {}),
        declared,
        packages,
        ...(lockfile.shards ? { shards: lockfile.shards, rootShards: lockfile.rootShards ?? {} } : {}),
        ...(Object.keys(plugins).length && { plugins }),
        ...(Object.keys(shardLinks).length && { shardLinks }),
      };

    process.stdout.write(member ? `${member.original.name} (${member.path})\n` : `${this.root.cwd}\n`);
    for (const name of declared) {
      const locked = Object.hasOwn(packages, name) ? packages[name] : undefined;
      if (!locked) {
        process.stdout.write(`  ${name} (not in lockfile)\n`);
        continue;
      }
      process.stdout.write(this.formatPackage(lock, name, locked, plugins[name]));
    }
    const roots = new Set(Object.values(lockfile.rootShards ?? {}));
    for (const [id, entry] of Object.entries(lockfile.shards ?? {})) {
      if (roots.has(id) || this.options.depth > 0) {
        let row = this.formatPackage(lock, entry.name, entry).trimEnd();
        if (entry.path) row += '  (' + entry.path + ')';
        if (shardLinks[id]) row += ' → ' + shardLinks[id];
        if (entry.patch)
          row += shardLinks[id] ? '  (saved patch suspended)' : '  (saved patch: ' + entry.patch.path + ')';
        process.stdout.write(row + '\n');
      }
    }
    if (this.options.depth > 0) {
      const remaining = Object.entries(packages).filter(([name]) => !declared.includes(name));
      if (remaining.length > 0) {
        process.stdout.write('  --- transitive ---\n');
        for (const [name, locked] of remaining) {
          process.stdout.write(this.formatPackage(lock, name, locked, plugins[name]));
        }
      }
    }
  }
}

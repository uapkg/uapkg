import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createDiagnostic, type DiagnosticByCode } from '@uapkg/diagnostics';
import { declaredPluginRoots } from '#installer/core/PluginSearchRoots.ts';

type Duplicate = DiagnosticByCode<'PLUGIN_LINK_DUPLICATE_VISIBLE'>;

export class PluginLinkDuplicateError extends Error {
  constructor(readonly diagnostic: Duplicate) {
    super(diagnostic.message);
  }
}

function missing(error: NodeJS.ErrnoException) {
  // A dangling or cyclic link exposes no descriptor.
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'ELOOP') throw error;
  return undefined;
}

function key(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/** Follow Unreal's project discovery boundaries. Keep the visible route for the user,
 * but visit each physical directory only once across aliases and overlapping roots. */
async function discover(workspace: string) {
  const roots = await declaredPluginRoots(workspace).catch((error: unknown) => {
    // Host integration reports malformed project files with their location.
    if (error instanceof SyntaxError) return [resolve(workspace, 'Plugins')];
    throw error;
  });
  const seen = new Map<string, string[]>();
  const descriptors = new Map<string, { routes: string[]; physical: string }[]>();
  for (const path of roots) {
    const physical = await realpath(path).catch(missing);
    if (!physical) continue;
    const previous = seen.get(key(physical));
    if (previous) {
      previous.push(path);
      continue;
    }
    const routes = [path];
    seen.set(key(physical), routes);
    const files = await readdir(physical, { withFileTypes: true }).catch(missing);
    if (!files) continue;
    let plugin = false;
    for (const file of files) {
      if (!file.name.toLowerCase().endsWith('.uplugin')) continue;
      const info = file.isSymbolicLink() ? await stat(join(physical, file.name)).catch(missing) : file;
      if (!info?.isFile()) continue;
      const descriptor = file.name.slice(0, -'.uplugin'.length).toLowerCase();
      const matches = descriptors.get(descriptor) ?? [];
      matches.push({ routes, physical });
      descriptors.set(descriptor, matches);
      plugin = true;
      break;
    }
    // Do not even resolve child links below a descriptor.
    if (plugin) continue;
    for (const file of files) {
      if (file.name.toLowerCase() !== 'content' && (file.isDirectory() || file.isSymbolicLink()))
        roots.push(join(path, file.name));
    }
  }
  return descriptors;
}

/** One lazy, read-only snapshot per operation. Never persist a developer's aliases. */
export class PluginLinkVisibility {
  private index?: ReturnType<typeof discover>;

  constructor(private readonly workspace: string) {}

  async check(
    target: { name: string; installPath: string },
    descriptor: string,
    checkout: string,
    previousPath?: string,
    level: 'error' | 'warning' = 'error',
  ): Promise<Duplicate | undefined> {
    const descriptors = await (this.index ??= discover(this.workspace));
    const matches = descriptors.get(descriptor.toLowerCase());
    if (!matches) return;
    const project = await realpath(this.workspace);
    // A switch can move an existing mount. Both the incoming and outgoing locations
    // belong to that switch and are independently verified by LocalPluginLinks.
    const managed = new Set<string>();
    for (const path of [target.installPath, previousPath]) {
      if (!path) continue;
      managed.add(key(resolve(project, path)));
      managed.add(key(resolve(this.workspace, path)));
    }
    const conflicts: string[] = [];
    for (const { routes, physical } of matches) {
      if (managed.has(key(physical))) continue;
      // A redirect occupying the destination will be replaced. A second route
      // to that redirect's target, however, will still expose the plugin.
      const path = routes.find((route) => !managed.has(key(route)));
      if (!path) continue;
      const local = relative(this.workspace, path);
      conflicts.push((isAbsolute(local) ? path : local || '.').split(sep).join('/'));
    }
    conflicts.sort();
    if (!conflicts.length) return;
    const { name: packageName, installPath } = target;
    return createDiagnostic(
      'PLUGIN_LINK_DUPLICATE_VISIBLE',
      level,
      `Unreal can discover ${descriptor}.uplugin for ${packageName} in multiple locations.\n` +
        `Managed plugin: ${installPath}\nOther locations: ${conflicts.join(', ')}\nCheckout: ${checkout}\n` +
        (level === 'error'
          ? 'Unreal may select another copy and bypass build isolation. '
          : 'Unreal may select another copy instead of the restored plugin. ') +
        'Remove the extra junction or search entry, or move the conflicting plugin outside Unreal’s search paths.',
      { packageName, descriptor, installPath, checkout, conflicts },
    );
  }
}

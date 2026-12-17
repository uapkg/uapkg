import { posix } from 'node:path';
import { readShardRuntimeMap, shardLocations, type ShardRuntimeInfo, type ShardLocation } from '@uapkg/installer';
import type { WorkspaceMember } from '@uapkg/package-manifest';
import { SHARD_RUNTIME_PATH, type Lockfile, type Manifest } from '@uapkg/package-manifest-schema';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { memberGraph } from '#cli/commands/MemberGraph.ts';

type Query = { command: 'list'; direct: boolean } | { command: 'why'; target: string };
type Graph = Lockfile | ReturnType<typeof memberGraph>;
type Parent = { kind: Manifest['kind']; name: string; version: string; id?: string };

// Even a mistyped module ID must stay offline. Underscores cannot occur in package names.
export function isRuntimeTarget(target: string) {
  return /^UapkgRt_/i.test(target);
}

/** Follow reverse edges once per distinct ancestor instead of enumerating all
 * paths through a diamond. These are locked consumers, including disabled plugins. */
function ancestry(graph: Graph, owner: Manifest) {
  const parents = new Map<string, Parent[]>();
  function attach(parent: Parent, edges?: Record<string, string>) {
    for (const id of Object.values(edges ?? {})) {
      const entries = parents.get(id) ?? [];
      entries.push(parent);
      parents.set(id, entries);
    }
  }
  attach({ name: owner.name, kind: owner.kind, version: owner.version }, graph.rootShards);
  for (const [name, entry] of Object.entries(graph.packages))
    attach({ name, kind: 'plugin', version: entry.version }, entry.shards);
  for (const [id, entry] of Object.entries(graph.shards ?? {}))
    attach({ id, name: entry.name, kind: 'shard', version: entry.version }, entry.shards);
  return (id: string) => {
    const reached = new Set<Parent>();
    const queue = new Set([id]);
    for (const item of queue)
      for (const parent of parents.get(item) ?? []) {
        if (parent.id) queue.add(parent.id);
        else reached.add(parent);
      }
    return { declaredBy: parents.get(id) ?? [], consumers: [...reached] };
  };
}

function describe(location: ShardLocation, lock: Lockfile, manifest: Manifest, binding?: ShardRuntimeInfo) {
  const { id, entry, path } = location;
  const { name, version, git, local, registry, patch } = entry;
  const link = manifest.kind === 'project' ? manifest.overrides?.[entry.override ?? name]?.link : undefined;
  const workspace = local && lock.workspaces?.members[name]?.path === local;
  const source = link ? 'link' : workspace ? 'workspace' : local ? 'local' : git ? 'git' : 'registry';
  return {
    id,
    name,
    version,
    source,
    path: link ?? path,
    git,
    registry: local || git ? undefined : registry,
    ...(link && { link, pinnedPath: path }),
    ...(patch && { patch: patch.path, patchSuspended: !!link }),
    mode: binding?.mode ?? 'unknown',
    ...(binding && { boundVersion: binding.version, runtime: binding.runtime }),
  };
}

function view(
  lock: Lockfile,
  manifest: Manifest,
  locations: ReadonlyMap<string, ShardLocation>,
  bindings: ReadonlyMap<string, ShardRuntimeInfo>,
  query: Query,
  member?: WorkspaceMember,
) {
  const locked = member && lock.workspaces?.members[member.original.name];
  const graph = member
    ? memberGraph(
        lock,
        member,
        Object.keys({ ...locked?.dependencies, ...locked?.devDependencies, ...locked?.peerDependencies }),
      )
    : lock;
  const explain = query.command === 'why' ? ancestry(graph, member?.original ?? manifest) : undefined;
  const runtimeTarget =
    query.command === 'why' && isRuntimeTarget(query.target) ? query.target.toLowerCase() : undefined;
  const ids =
    query.command === 'list' && query.direct ? Object.values(graph.rootShards ?? {}) : Object.keys(graph.shards ?? {});
  const shards = ids
    .flatMap((id) => {
      const location = locations.get(id);
      if (!location || (query.command === 'why' && !runtimeTarget && location.entry.name !== query.target)) return [];
      const row = describe(location, lock, manifest, bindings.get(id));
      if (runtimeTarget && row.runtime?.toLowerCase() !== runtimeTarget) return [];
      return [
        {
          ...row,
          ...explain?.(id),
          ...(query.command === 'why' &&
            row.runtime && {
              modulePath: posix.join(SHARD_RUNTIME_PATH, row.runtime),
              sharedHeader: posix.join(row.path, 'shared/include/shard.h'),
              sharedSources: posix.join(row.path, 'shared/src'),
            }),
        },
      ];
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en') ||
        a.version.localeCompare(b.version, 'en', { numeric: true }) ||
        a.id.localeCompare(b.id, 'en'),
    );
  const runtimeCount = new Set(shards.flatMap((item) => (item.runtime ? [item.runtime] : []))).size;
  return { ...(member && { workspace: member.original.name }), shards, runtimeCount };
}

function print(result: ReturnType<typeof view>, query: Query) {
  const { shards, runtimeCount, workspace } = result;
  if (workspace) process.stdout.write(workspace + '\n');
  if (!shards.length && query.command === 'why') {
    process.stdout.write(
      isRuntimeTarget(query.target)
        ? `No generated runtime "${query.target}" in the selected bindings. Check "uapkg list --shards" or refresh the project with "uapkg sync".\n`
        : `No shard "${query.target}" in the selected lockfile graph.\n`,
    );
    return;
  }
  const label = (parent: Parent) => `${parent.kind} ${parent.name}@${parent.version}`;
  for (const row of shards) {
    const origin =
      row.source === 'registry'
        ? 'registry ' + row.registry
        : row.source === 'git'
          ? 'git ' + row.git!.commit.slice(0, 12)
          : row.source;
    const actual = row.boundVersion && row.boundVersion !== row.version ? ' → ' + row.boundVersion : '';
    const module = row.runtime ? '  ' + row.runtime : '';
    process.stdout.write(`  ${row.name}@${row.version}${actual}  ${row.mode}${module}  [${origin}]\n`);
    if (query.command === 'why') {
      process.stdout.write('    Path  ' + row.path + '\n');
      if (row.modulePath) {
        process.stdout.write(
          `    Shared header  ${row.sharedHeader}\n    Shared sources  ${row.sharedSources}\n    Generated module  ${row.modulePath}\n`,
        );
      }
      if (row.patch)
        process.stdout.write('    Patch  ' + row.patch + (row.patchSuspended ? ' (suspended)' : '') + '\n');
      if (row.declaredBy?.length)
        process.stdout.write('    Declared by  ' + row.declaredBy.map(label).join(', ') + '\n');
      if (row.consumers?.length && row.declaredBy?.some((p) => p.id))
        process.stdout.write('    Reached from  ' + row.consumers.map(label).join(', ') + '\n');
    }
  }
  process.stdout.write(
    `${shards.length} locked shard${shards.length === 1 ? '' : 's'}, ${runtimeCount} generated runtime${runtimeCount === 1 ? '' : 's'}\n`,
  );
  if (shards.some((item) => item.mode === 'unknown'))
    process.stdout.write(
      'Some shards have no matching build bindings. Run "uapkg sync" in the host project or "uapkg install" if dependencies are missing.\n',
    );
  if (query.command === 'why')
    process.stdout.write('Consumers reflect the lockfile. Unreal selects the modules for each build target.\n');
}

/** Both reports are strictly offline. Neither falls back to resolving a missing lock. */
export async function reportShardRuntimes(
  root: CompositionRoot,
  format: 'text' | 'json',
  query: Query,
): Promise<number> {
  const manifest = await root.packageManifest.readManifest();
  const lock = await root.packageManifest.readLockfile();
  const selection = root.selection;
  const diagnostics = [...(selection?.context.diagnostics ?? []), ...manifest.diagnostics, ...lock.diagnostics];
  if (format === 'text') root.diagnostics.reportAll(diagnostics);
  if (!manifest.ok || !lock.ok) {
    if (format === 'json') root.json.emit({ status: 'error', command: query.command, diagnostics });
    return 1;
  }
  const locations = shardLocations(lock.value.shards);
  const bindings = await readShardRuntimeMap(root.cwd, manifest.value, lock.value, locations);
  const members = selection?.all ? selection.context.members : [selection?.member];
  const results = members.map((member) => view(lock.value, manifest.value, locations, bindings, query, member));
  if (format === 'json')
    root.json.emitSuccess(
      query.command,
      {
        ...(query.command === 'why' && { target: query.target }),
        ...(selection?.all ? { workspaces: results } : results[0]),
      },
      diagnostics,
    );
  else for (const result of results) print(result, query);
  return query.command === 'why' && !results.some((result) => result.shards.length) ? 3 : 0;
}

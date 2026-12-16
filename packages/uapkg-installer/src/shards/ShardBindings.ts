import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { projectStateDirectory, sha256, stableStringify, stateDirectoryExists, toForwardSlash } from '@uapkg/common';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import { generatedTreeFiles, planGeneratedTree, verifyGeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';
import { alias, shardHeaders, shardSource, token } from '#installer/shards/ShardCpp.ts';
import { shardRules } from '#installer/shards/ShardRules.ts';
import { planShardIndex, type ShardIndexPlan } from '#installer/shards/ShardIndexPlan.ts';
import { reconcileShardIndex } from '#installer/shards/ShardIndexStore.ts';

export interface ShardConsumer {
  directory: string;
  shards: Record<string, string>;
}

export interface ShardBindingNode extends ShardConsumer {
  name: string;
}

async function sources(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (!entry.isFile()) throw new Error('Unexpected link or special file in shard: ' + path);
      else if (entry.name.endsWith('.cpp')) result.push(path);
    }
  }
  if (await stateDirectoryExists(join(root, 'src'), false)) await visit(join(root, 'src'));
  return result.sort();
}

const nativeNamespace = (id: string) => 'UAPKG_SHARD_NS_' + id;

/** Generate wrappers once per node. UBT supplies the consuming module's namespace at compile time. */
async function wrappers(root: string, id: string, node: ShardBindingNode, files: Record<string, string>) {
  const header = join(node.directory, 'include', 'shard.h');
  if (
    !(await stateDirectoryExists(node.directory, false)) ||
    !(await stateDirectoryExists(dirname(header), false)) ||
    !(await lstat(header)).isFile()
  )
    throw new Error(`Shard "${node.name}" requires a regular include/shard.h file at ${header}.`);

  const prefix = join(root, id);
  const headers = shardHeaders(id, node, relative(prefix, header), nativeNamespace, (key) => key);
  for (const [file, content] of Object.entries(headers)) files[id + '/' + file] = content;
  const paths: string[] = [];
  for (const source of await sources(node.directory)) {
    const path = toForwardSlash(relative(node.directory, source));
    paths.push(path);
    const file = token(path);
    files[`${id}/src/uapkg_${id}_${file}.cxx`] = shardSource(
      nativeNamespace(id),
      '../binding.h',
      relative(join(prefix, 'src'), source),
    );
  }
  return paths;
}

const portableRoot = '.uapkg/bindings/shards';
const rulesRoot = 'Plugins/uapkg/UapkgShardRules';
type Nodes = Readonly<Record<string, ShardBindingNode>>;
type Warn = (message: string) => void;

/** Render from the actual source lists, without reading installer receipts or creating state. */
async function renderBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes, vendor: boolean) {
  const active = consumers.filter(({ shards }) => Object.keys(shards).length);
  const root = join(workspace, vendor ? portableRoot : '.uapkg/state/shards');
  const helper = join(workspace, rulesRoot);
  if (vendor) {
    for (const { directory } of [...active, ...Object.values(nodes)]) {
      if (!containsPath(workspace, directory))
        throw new Error('Cannot vendor an external shard or consumer: ' + directory);
    }
  }
  const files: Record<string, string> = {};
  const sourcePaths = new Map<string, string[]>();
  const resolved = new Map<string, string[]>();
  const visiting = new Set<string>();
  function bindings(shards: Record<string, string>): Record<string, string[]> {
    const aliases = new Set<string>();
    return Object.fromEntries(
      Object.keys(shards)
        .sort()
        .map((name) => {
          const id = shards[name];
          const key = alias(name);
          if (aliases.has(key)) throw new Error('Conflicting shard C++ namespace: ' + key);
          aliases.add(key);
          if (!Object.hasOwn(nodes, id) || nodes[id].name !== name)
            throw new Error('Missing shard binding for ' + name);
          if (visiting.has(id)) throw new Error('Circular shard dependency at ' + name);
          if (!resolved.has(id)) {
            visiting.add(id);
            const children = Object.values(bindings(nodes[id].shards)).flat();
            resolved.set(id, [...new Set([token(id), ...children])]);
            visiting.delete(id);
          }
          return [name, resolved.get(id)!];
        }),
    );
  }
  if (active.length) {
    const entries = active.map(({ directory, shards }) => ({
      directory: toForwardSlash(relative(workspace, directory)) || '.',
      shards: bindings(shards),
    }));
    if (vendor) entries.sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));
    for (const id of resolved.keys()) sourcePaths.set(id, await wrappers(root, token(id), nodes[id], files));
    files['bindings.json'] = stableStringify({ consumers: entries }, 2) + '\n';
  }
  const graph = vendor && active.length ? sha256(stableStringify(files)) : undefined;
  return { root, helper, files, graph, active, sourcePaths, nodes };
}

type Rendered = Awaited<ReturnType<typeof renderBindings>>;

/** Inventory keys use Git's project-relative path format, even on Windows. */
export async function renderVendorShardBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes) {
  const { files, graph } = await renderBindings(workspace, consumers, nodes, true);
  const result: Record<string, string> = {};
  for (const [name, text] of Object.entries(generatedTreeFiles(files))) result[portableRoot + '/' + name] = text;
  if (graph)
    for (const [name, text] of Object.entries(generatedTreeFiles(shardRules(graph))))
      result[rulesRoot + '/' + name] = text;
  return result;
}

async function checkParents(workspace: string) {
  for (const prefix of ['Plugins/uapkg', '.uapkg/bindings']) {
    const directory = join(workspace, prefix);
    if (await stateDirectoryExists(dirname(directory), false)) await stateDirectoryExists(directory, false);
  }
}

function unavailable(warn: Warn | undefined, error: unknown) {
  warn?.(
    'Shard indexing unavailable. Using native bindings. ' + (error instanceof Error ? error.message : String(error)),
  );
}

async function indexPlan(workspace: string, rendered: Rendered, indexing: boolean, warn?: Warn) {
  const { active, nodes, sourcePaths } = rendered;
  if (!indexing || !active.length) return;
  try {
    return await planShardIndex(workspace, active, nodes, sourcePaths);
  } catch (error) {
    unavailable(warn, error);
  }
}

/** Publish the optional lookup last. It is never an input to a native compilation. */
async function publishIndex(workspace: string, graph: string | undefined, index?: ShardIndexPlan) {
  const state = await projectStateDirectory(workspace, index ? 'write' : 'read');
  const root = join(state, 'shard-index');
  const views: Record<string, string> = {};
  if (graph && index) {
    views['views.json'] =
      stableStringify({ graph, project: resolve(workspace), views: Object.fromEntries(index.views) }, 2) + '\n';
  }
  const publish = await planGeneratedTree(root, views).catch(async (error) => {
    // A corrupt or unowned lookup cannot be replaced safely. Detach any owned view.
    await reconcileShardIndex(workspace);
    throw error;
  });
  try {
    await reconcileShardIndex(workspace, index);
  } catch (error) {
    // A replaced Source link might still point to the same folder. Disable its stale lookup.
    if (graph) {
      const invalidate = await planGeneratedTree(root, {});
      await invalidate();
    }
    throw error;
  }
  await publish();
}

/** Verify before offering any writes. The returned operation affects only local navigation. */
export async function verifyVendorShardBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes) {
  await checkParents(workspace);
  const rendered = await renderBindings(workspace, consumers, nodes, true);
  const { files, graph, root, helper } = rendered;
  const bindings = await verifyGeneratedTree(root, files);
  const rules = await verifyGeneratedTree(helper, graph ? shardRules(graph) : {});
  const index = async (indexing = true, warn?: Warn) => {
    try {
      await publishIndex(workspace, graph, await indexPlan(workspace, rendered, indexing, warn));
    } catch (error) {
      unavailable(warn, error);
    }
  };
  return {
    files: [
      ...bindings.map((file) => portableRoot + '/' + file),
      ...rules.map((file) => rulesRoot + '/' + file),
    ].sort(),
    index,
  };
}

export async function writeShardBindings(
  workspace: string,
  consumers: readonly ShardConsumer[],
  nodes: Nodes,
  indexing = true,
  warn?: Warn,
  vendor = false,
): Promise<void> {
  await checkParents(workspace);
  const rendered = await renderBindings(workspace, consumers, nodes, vendor);
  const { root, helper, files, graph, active } = rendered;
  const state = await projectStateDirectory(workspace, active.length ? 'write' : 'read');
  const other = vendor ? join(state, 'shards') : join(workspace, portableRoot);
  const index = await indexPlan(workspace, rendered, indexing, warn);
  // Preflight all three destinations before any switch. Publish the rules last,
  // so a project file refresh always sees the matching inputs.
  let updateHelper = await planGeneratedTree(helper, active.length ? shardRules(graph ?? index) : {});
  const updateBindings = await planGeneratedTree(root, files);
  const removeOther = await planGeneratedTree(other, {});
  await updateBindings();
  try {
    await publishIndex(workspace, graph, index);
  } catch (error) {
    unavailable(warn, error);
    // Preserved .Build.cs files can still reference ConfigureIndex after the last shard is removed.
    if (!active.length) return removeOther();
    if (index && !graph) updateHelper = await planGeneratedTree(helper, shardRules());
  }
  await updateHelper();
  await removeOther();
}

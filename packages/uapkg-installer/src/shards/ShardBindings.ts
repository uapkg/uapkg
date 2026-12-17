import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { projectStateDirectory, sha256, stableStringify, stateDirectoryExists, toForwardSlash } from '@uapkg/common';
import {
  reflectionHeader,
  validateShardCpp,
  validateShardFiles,
  SHARD_RUNTIME_PATH,
  type ShardManifest,
} from '@uapkg/package-manifest-schema';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import { generatedTreeFiles, planGeneratedTree, verifyGeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';
import {
  runtimeKey,
  shardFacade,
  shardHeaders,
  shardSource,
  runtimeInclude,
  nativeNamespace,
  token,
} from '#installer/shards/ShardCpp.ts';
import { shardGraph } from '#installer/shards/ShardGraph.ts';
import { hasGeneratedRuntime, planRuntime, runtimeSources } from '#installer/shards/ShardRuntime.ts';
import { shardRules } from '#installer/shards/ShardRules.ts';
import { planShardIndex, type ShardIndexPlan } from '#installer/shards/ShardIndexPlan.ts';
import { reconcileShardIndex } from '#installer/shards/ShardIndexStore.ts';

export interface ShardConsumer {
  directory: string;
  shards: Record<string, string>;
  /** Scoped to this manifest, even when several consumers share the same resolved node. */
  cppAliases?: Record<string, string>;
}

export interface ShardBindingNode extends ShardConsumer {
  name: string;
  /** Actual checkout version, which can differ from a temporarily overridden pin. */
  version: string;
  /** Canonical, project-relative checkout from readLocalPackage, including development links. */
  local?: string;
  /** Resolved ID of the checkout when multiple linked pins share one binding. */
  canonical?: string;
  shardType: ShardManifest['shardType'];
  build?: ShardManifest['build'];
}

/** Generate wrappers once per node. UBT supplies the consuming module's namespace at compile time. */
async function wrappers(root: string, id: string, node: ShardBindingNode, files: Record<string, string>) {
  const header = join(node.directory, 'include/shard.h');
  if (
    !(await stateDirectoryExists(node.directory, false)) ||
    !(await stateDirectoryExists(dirname(header), false)) ||
    !(await lstat(header)).isFile()
  )
    throw new Error(`Shard "${node.name}" requires a regular include/shard.h file at ${header}.`);

  // Recheck the final source directory after staging, patching or linking. Never
  // generate a compiler include through a redirected directory.
  const filesInShard = ['include/shard.h'];
  async function visit(path: string) {
    for (const entry of await readdir(join(node.directory, path), { withFileTypes: true })) {
      const file = path + '/' + entry.name;
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) filesInShard.push(file);
      else throw new Error('Unexpected link or special file in shard: ' + join(node.directory, file));
    }
  }
  if (await stateDirectoryExists(join(node.directory, 'src'), false)) await visit('src');
  const paths = validateShardFiles(filesInShard, node);
  const prefix = join(root, id);
  if (node.shardType === 'runtime')
    files[id + '/runtime.h'] =
      '#pragma once\n' + runtimeInclude(runtimeKey(id, node), relative(prefix, header), node, true);
  const headers = shardHeaders(id, node, relative(prefix, header), nativeNamespace, (key) => key);
  for (const [file, content] of Object.entries(headers)) files[id + '/' + file] = content;
  if (node.shardType === 'runtime') {
    if (!filesInShard.includes(reflectionHeader)) return { paths };
    const content = await readFile(join(node.directory, reflectionHeader));
    const reflection = validateShardCpp(reflectionHeader, content.toString('utf8'), node);
    return { paths, reflection, reflectionHash: sha256(content) };
  }
  for (const path of paths) {
    const source = join(node.directory, path);
    const file = token(path);
    files[`${id}/src/uapkg_${id}_${file}.cxx`] = shardSource(
      nativeNamespace(id),
      '../binding.h',
      relative(join(prefix, 'src'), source),
      node,
      path,
    );
  }
  return { paths };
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
  const runtime: Record<string, string> = {};
  let runtimes = 0;
  if (active.length) {
    const { keys, bindings, roots } = shardGraph(active, nodes);
    const entries = active.map(({ directory, cppAliases }, i) => {
      const shards = roots[i]!;
      const facades: Record<string, string> = {};
      for (const [name, alias] of Object.entries(cppAliases ?? {})) {
        if (!Object.hasOwn(shards, name)) continue;
        const id = shards[name]!;
        // Different consumers may choose aliases that differ only by case, even on Windows.
        const folder = token(alias);
        const headers = shardFacade(name, nativeNamespace(id), cppAliases, folder);
        for (const [path, body] of Object.entries(headers)) files[id + '/' + path] = body;
        facades[name] = folder;
      }
      return {
        directory: toForwardSlash(relative(workspace, directory)) || '.',
        shards,
        ...(Object.keys(facades).length && { facades }),
      };
    });
    if (vendor) entries.sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));
    const details: Record<string, unknown> = {};
    for (const [id, key] of keys) {
      const node = nodes[id];
      const { paths, reflection, reflectionHash } = await wrappers(root, key, node, files);
      if (node.shardType === 'runtime') {
        Object.assign(runtime, runtimeSources(workspace, root, key, node, paths, reflection));
        runtimes++;
      }
      sourcePaths.set(id, node.shardType === 'runtime' ? [] : paths);
      details[key] = {
        ...bindings[key],
        name: node.name,
        directory: toForwardSlash(relative(workspace, node.directory)) || '.',
        sources: paths,
        ...(reflectionHash && { reflectionHash }),
      };
    }
    files['bindings.json'] = stableStringify({ consumers: entries, nodes: details }, 2) + '\n';
  }
  const graph = vendor && active.length ? sha256(stableStringify(files)) : undefined;
  const summary = { shards: sourcePaths.size, runtimes, consumers: active.length };
  return { root, helper, files, graph, active, sourcePaths, nodes, runtime, summary };
}

type Rendered = Awaited<ReturnType<typeof renderBindings>>;

/** Inventory keys use Git's project-relative path format, even on Windows. */
export async function renderVendorShardBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes) {
  const { files, graph, runtime } = await renderBindings(workspace, consumers, nodes, true);
  const result: Record<string, string> = {};
  for (const [name, text] of Object.entries(generatedTreeFiles(files))) result[portableRoot + '/' + name] = text;
  for (const [name, text] of Object.entries(generatedTreeFiles(runtime)))
    result[SHARD_RUNTIME_PATH + '/' + name] = text;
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
    return await planShardIndex(workspace, active, nodes, sourcePaths, rendered.root);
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
  const { files, graph, root, helper, runtime } = rendered;
  const bindings = await verifyGeneratedTree(root, files);
  const rules = await verifyGeneratedTree(helper, graph ? shardRules(graph) : {});
  // Ignore user-owned Source directories when no runtime is in use. Check the
  // parent before inspecting a required tree, including on a clean checkout.
  let modules: string[] = [];
  if (Object.keys(runtime).length || (await hasGeneratedRuntime(workspace))) {
    await stateDirectoryExists(join(workspace, 'Source'), false);
    modules = await verifyGeneratedTree(join(workspace, SHARD_RUNTIME_PATH), runtime);
  }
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
      ...modules.map((file) => SHARD_RUNTIME_PATH + '/' + file),
    ].sort(),
    index,
    summary: rendered.summary,
  };
}

export async function writeShardBindings(
  workspace: string,
  consumers: readonly ShardConsumer[],
  nodes: Nodes,
  indexing = true,
  warn?: Warn,
  mode: 'project' | 'vendor' | 'standalone' = 'project',
  inputs?: string,
) {
  await checkParents(workspace);
  const vendor = mode === 'vendor';
  const rendered = await renderBindings(workspace, consumers, nodes, vendor);
  const { root, helper, files, graph, active } = rendered;
  if (!vendor && active.length && inputs) files['inputs.sha256'] = inputs + '\n';
  const state = await projectStateDirectory(workspace, active.length ? 'write' : 'read');
  const other = vendor ? join(state, 'shards') : join(workspace, portableRoot);
  const index = await indexPlan(workspace, rendered, indexing, warn);
  // Preflight all destinations before any switch. Publish the rules last,
  // so a project file refresh always sees the matching inputs.
  // Standalone packages still validate all edges and get private bindings.
  // Their Source/ folders never own the host's shared Unreal modules.
  const updateRuntime = mode === 'standalone' ? undefined : await planRuntime(workspace, rendered.runtime);
  let updateHelper = await planGeneratedTree(helper, active.length ? shardRules(graph ?? index) : {});
  const updateBindings = await planGeneratedTree(root, files);
  const removeOther = await planGeneratedTree(other, {});
  await updateBindings();
  await updateRuntime?.();
  try {
    await publishIndex(workspace, graph, index);
  } catch (error) {
    unavailable(warn, error);
    // Preserved .Build.cs files can still reference ConfigureIndex after the last shard is removed.
    if (!active.length) {
      await removeOther();
      return rendered.summary;
    }
    if (index && !graph) updateHelper = await planGeneratedTree(helper, shardRules());
  }
  await updateHelper();
  await removeOther();
  return rendered.summary;
}

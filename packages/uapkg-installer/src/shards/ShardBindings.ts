import { lifecycleSource, runtimeInterface, startHeader } from '#installer/shards/lifecycle/Runtime.ts';
import { guardModule } from '#installer/shards/lifecycle/Guards.ts';
import { manifestContext, Experiments } from '@uapkg/common-schema';
import { reflectionName } from '#installer/shards/experimental/runtime-reflection/Generation.ts';
import { reflectionViews, bindReflection } from '#installer/shards/experimental/runtime-reflection/Bindings.ts';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { projectStateDirectory, sha256, stableStringify, stateDirectoryExists, toForwardSlash } from '@uapkg/common';
import {
  effectiveShardBuild,
  isReflectionHeader,
  isShardSourceFile,
  validateReflectionHeaders,
  type ShardReflection,
  validateShardCpp,
  validateShardFiles,
  SHARD_RUNTIME_PATH,
  type ShardManifest,
} from '@uapkg/package-manifest-schema';
import { containsPath } from '#installer/core/WorkspaceInstallPath.ts';
import { publishGeneratedTrees, shardOutputPaths, type CommitShards } from '#installer/shards/ShardTransaction.ts';
import {
  generatedTreeFiles,
  originalMatches,
  planGeneratedTree,
  verifyGeneratedTree,
} from '#installer/shards/GeneratedShardFiles.ts';
import {
  shardFacade,
  shardHeaders,
  shardSource,
  nativeNamespace,
  runtimeKey,
  runtimeName,
  token,
} from '#installer/shards/ShardCpp.ts';
import { importHeaders, publicPrelude, resolveApi, shardApi, type ShardApi } from '#installer/shards/ShardApi.ts';
import { shardGraph } from '#installer/shards/ShardGraph.ts';
import { editorImageVersions } from '#installer/shards/ShardLiveCoding.ts';
import { hasGeneratedRuntime, planRuntime, runtimeImports, runtimeSources } from '#installer/shards/ShardRuntime.ts';
import { shardRules } from '#installer/shards/ShardRules.ts';
import type { ReflectionView } from '#installer/shards/experimental/runtime-reflection/Index.ts';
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
  experimental?: ShardManifest['experimental'];
  build?: ReturnType<typeof effectiveShardBuild>;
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
  const filesInShard: string[] = [];
  async function visit(path: string) {
    for (const entry of await readdir(join(node.directory, path), { withFileTypes: true })) {
      const file = path + '/' + entry.name;
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) filesInShard.push(file);
      else throw new Error('Unexpected link or special file in shard: ' + join(node.directory, file));
    }
  }
  await visit('include');
  if (await stateDirectoryExists(join(node.directory, 'src'), false)) await visit('src');
  const paths = validateShardFiles(filesInShard, node);
  const prefix = join(root, id);
  const headers = shardHeaders(
    id,
    node,
    relative(prefix, header),
    nativeNamespace,
    (key) => key,
    undefined,
    paths.includes(lifecycleSource),
  );
  for (const [file, content] of Object.entries(headers)) files[id + '/' + file] = content;
  const reflection: ShardReflection[] = [];
  const reflectionHashes: Record<string, string> | undefined =
    node.shardType === 'runtime' && manifestContext(node).experiments.has(Experiments.RuntimeShardReflection)
      ? {}
      : undefined;
  const publicHashes: Record<string, string> = {};
  const inputs = new Map<string, string>();
  for (const file of filesInShard.filter(isShardSourceFile).sort()) {
    const content = await readFile(join(node.directory, file));
    const text = content.toString('utf8');
    const parsed = validateShardCpp(file, text, node);
    if (parsed) reflection.push(parsed);
    if (node.shardType === 'runtime') {
      if (reflectionHashes && isReflectionHeader(file)) reflectionHashes[file] = sha256(content);
      else if (file.startsWith('include/')) publicHashes[file] = sha256(content);
    }
    if (parsed || text.includes('deps') || text.includes('reflection') || text.includes('../')) inputs.set(file, text);
  }
  const visible = validateReflectionHeaders(reflection, node.build);
  if (node.shardType === 'runtime') {
    const views = reflectionViews(reflection, visible);
    return { paths, reflection, reflectionHashes, publicHashes, views, inputs, visible };
  }
  for (const path of paths) {
    const source = join(node.directory, path);
    const file = token(path);
    files[`${id}/src/uapkg_${id}_${file}.cxx`] = shardSource(
      nativeNamespace(id),
      headers['private.h'] ? '../private.h' : '../binding.h',
      relative(join(prefix, 'src'), source),
      node,
      path,
      id,
    );
  }
  return { paths, reflection, inputs, visible };
}

const { portable: portableRoot, rules: rulesRoot } = shardOutputPaths;
type Nodes = Readonly<Record<string, ShardBindingNode>>;
type Warn = (message: string) => void;

/** Render from the actual source lists, without reading installer receipts or creating state. */
async function renderBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes, vendor: boolean) {
  const active = consumers.filter(({ shards }) => Object.keys(shards).length);
  const portableDirectory = (directory: string) => toForwardSlash(relative(workspace, directory)) || '.';
  const root = join(workspace, vendor ? portableRoot : shardOutputPaths.bindings);
  const helper = join(workspace, rulesRoot);
  if (vendor) {
    for (const { directory } of [...active, ...Object.values(nodes)]) {
      if (!containsPath(workspace, directory))
        throw new Error('Cannot vendor an external shard or consumer: ' + directory);
    }
    // The explicit starter also records a dependency-first order. Make both
    // it and the binding map independent of the order consumers were added.
    active.sort((a, b) => {
      const left = portableDirectory(a.directory);
      const right = portableDirectory(b.directory);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  }
  const files: Record<string, string> = {};
  const sourcePaths = new Map<string, string[]>();
  const runtime: Record<string, string> = {};
  const reflected = new Map<string, ReflectionView[]>();
  const apis = new Map<string, ShardApi>();
  let runtimes = 0;
  let usesReflection = false;
  let callbacks = false;
  if (active.length) {
    const { keys, bindings, roots, order, runtimes: runtimeIds } = shardGraph(active, nodes);
    const versions = editorImageVersions(runtimeIds);
    const facadeFolders = new Map<string, Set<string>>();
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
        const folders = facadeFolders.get(id) ?? new Set(['include']);
        folders.add(folder);
        facadeFolders.set(id, folders);
      }
      return {
        directory: portableDirectory(directory),
        shards,
        ...(Object.keys(facades).length && { facades }),
      };
    });
    const details: Record<string, unknown> = {};
    const scanned = new Map<string, Awaited<ReturnType<typeof wrappers>>>();
    for (const [id, key] of keys) {
      const node = nodes[id];
      const data = await wrappers(root, key, node, files);
      scanned.set(key, data);
      usesReflection ||= !!data.reflectionHashes;
      apis.set(key, shardApi(key, node, data.reflection));
    }
    for (const [id, key] of keys) {
      const node = nodes[id];
      const api = apis.get(key)!;
      const { paths, reflection, reflectionHashes, publicHashes, views, inputs, visible } = scanned.get(key)!;
      resolveApi(node, api, inputs, apis, nodes, visible);
      if (node.shardType === 'runtime') {
        const prelude = publicPrelude(key, node, api, apis, (child) => '../' + child + '/runtime.h');
        if (prelude)
          files[key + '/runtime.h'] =
            '#pragma once\n' + prelude + files[key + '/runtime.h'].slice('#pragma once\n'.length);
        const groups = reflection.length
          ? bindReflection(api, key, node, files, facadeFolders.get(key) ?? ['include'], bindings[key])
          : new Map<string, number>();
        const always = reflection.filter((h) => !groups.has(h.file));
        if (always.some((h) => h.file.startsWith('include/')))
          bindings[key].modules = runtimeImports(api.id, node, true);
        Object.assign(
          runtime,
          runtimeSources(workspace, root, key, node, paths, versions.get(api.id)!, reflection, api, { groups, files }),
        );
        callbacks ||= paths.includes(lifecycleSource);
        if (views?.length) reflected.set(id, views);
        runtimes++;
      }
      sourcePaths.set(id, paths);
      details[key] = {
        ...bindings[key],
        name: node.name,
        directory: toForwardSlash(relative(workspace, node.directory)) || '.',
        sources: paths,
        ...(paths.includes(lifecycleSource) && node.shardType === 'runtime' && { lifecycle: true }),
        ...(publicHashes && Object.keys(publicHashes).length && { publicHashes }),
        ...(reflectionHashes && { reflectionHashes }),
      };
    }
    const modules = order
      .filter((id) => nodes[id].shardType === 'runtime')
      .map((id) => runtimeName(runtimeKey(keys.get(id)!, nodes[id])));
    if (callbacks) {
      files['lifecycle/UapkgRuntimeLifecycle.h'] = runtimeInterface;
      Object.assign(runtime, guardModule);
    }
    files['lifecycle/uapkg/lifecycle.hpp'] = startHeader(modules);
    files['lifecycle/uapkg/lifecycle.h'] = '#pragma once\n#include "lifecycle.hpp"\n';
    const imports = importHeaders(apis, (key, file) => reflectionName(apis.get(key)!.id, file) + '.h');
    for (const [path, body] of Object.entries(imports)) files['imports/' + path] = body;
    files['bindings.json'] = stableStringify({ consumers: entries, nodes: details }, 2) + '\n';
  }
  const graph = vendor && active.length ? sha256(stableStringify(files)) : undefined;
  const summary = { shards: sourcePaths.size, runtimes, consumers: active.length };
  const bootstrap = callbacks ? 'callbacks' : runtimes ? 'ordinary' : 'none';
  return {
    bootstrap,
    usesReflection,
    root,
    helper,
    files,
    graph,
    active,
    sourcePaths,
    reflected,
    apis,
    nodes,
    runtime,
    summary,
  } as const;
}

type Rendered = Awaited<ReturnType<typeof renderBindings>>;

/** Inventory keys use Git's project-relative path format, even on Windows. */
export async function renderVendorShardBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes) {
  const { files, graph, runtime, usesReflection, bootstrap } = await renderBindings(workspace, consumers, nodes, true);
  const result: Record<string, string> = {};
  for (const [name, text] of Object.entries(generatedTreeFiles(files))) result[portableRoot + '/' + name] = text;
  for (const [name, text] of Object.entries(generatedTreeFiles(runtime)))
    result[SHARD_RUNTIME_PATH + '/' + name] = text;
  if (graph)
    for (const [name, text] of Object.entries(generatedTreeFiles(shardRules(graph, usesReflection, bootstrap))))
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
    return await planShardIndex(workspace, active, nodes, sourcePaths, rendered.reflected, rendered.apis);
  } catch (error) {
    unavailable(warn, error);
  }
}

/** Publish the optional lookup after the IDE links. It is never an input to a native compilation. */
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
      await publishGeneratedTrees(workspace, [invalidate]);
    }
    throw error;
  }
  await publishGeneratedTrees(workspace, [publish]);
}

/** Verify before offering any writes. The returned operation affects only local navigation. */
export async function verifyVendorShardBindings(workspace: string, consumers: readonly ShardConsumer[], nodes: Nodes) {
  await checkParents(workspace);
  const rendered = await renderBindings(workspace, consumers, nodes, true);
  const { files, graph, root, helper, runtime } = rendered;
  const bindings = await verifyGeneratedTree(root, files);
  const rules = await verifyGeneratedTree(
    helper,
    graph ? shardRules(graph, rendered.usesReflection, rendered.bootstrap) : {},
    true,
  );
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
  commit?: CommitShards,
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
  let updateHelper = await planGeneratedTree(
    helper,
    active.length ? shardRules(graph ?? index, rendered.usesReflection, rendered.bootstrap) : {},
    true,
  );
  const updateBindings = await planGeneratedTree(root, files);
  const removeOther = await planGeneratedTree(other, {});
  if (!active.length) {
    // Detach before removing the last helper. Preserved .Build.cs files can
    // still reference ConfigureIndex if a developer has replaced the link.
    try {
      await publishIndex(workspace, graph);
    } catch (error) {
      unavailable(warn, error);
      updateHelper = undefined;
    }
  }
  // If the installed helper already matches the native fallback, only its IDE
  // support would change. Keep it intact until the optional views are available.
  const nativeRules = () => shardRules(undefined, rendered.usesReflection, rendered.bootstrap);
  const indexOnly =
    index && !graph && updateHelper && originalMatches(updateHelper, nativeRules()) ? updateHelper : undefined;
  await publishGeneratedTrees(
    workspace,
    [updateBindings, updateRuntime, indexOnly ? undefined : updateHelper, removeOther],
    commit,
  );
  if (active.length) {
    // Only expose new IDE modules once their native rules and lock have committed.
    // TryIndex already falls back to native bindings when the views are missing.
    try {
      await publishIndex(workspace, graph, index);
      if (indexOnly) await publishGeneratedTrees(workspace, [indexOnly]);
    } catch (error) {
      unavailable(warn, error);
      if (index && !graph && !indexOnly) {
        try {
          const fallback = await planGeneratedTree(helper, nativeRules(), true);
          await publishGeneratedTrees(workspace, [fallback]);
        } catch (fallbackError) {
          unavailable(warn, fallbackError);
        }
      }
    }
  }
  return rendered.summary;
}

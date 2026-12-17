import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { stateDirectoryExists } from '@uapkg/common';
import { SHARD_RUNTIME_PATH } from '@uapkg/package-manifest-schema';
import { planGeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';
import {
  include,
  namespaceAlias,
  origin,
  runtimeKey,
  runtimeName,
  runtimeNamespace,
  sharedInclude,
  sharedNamespace,
  token,
} from '#installer/shards/ShardCpp.ts';

function engineModules(node: ShardBindingNode) {
  const exposed = [...(node.shared?.publicDependencyModuleNames ?? [])];
  const internal = node.shared ? (node.shared.privateDependencyModuleNames ?? []) : ['CoreUObject', 'Engine'];
  if (![...exposed, ...internal].some((name) => name.toLowerCase() === 'core')) exposed.unshift('Core');
  return { exposed, internal };
}

/** A consumer calling an exported function from a public engine library must link that library too. */
export function runtimeImports(id: string, node: ShardBindingNode) {
  return [runtimeName(id), ...engineModules(node).exposed];
}

function moduleRules(
  name: string,
  bindingKey: string,
  node: ShardBindingNode,
  exposed: string[],
  internal: string[],
  conditionalChildren: string[],
) {
  const list = (values: string[]) => values.map((value) => JSON.stringify(value)).join(', ');
  const add = (field: string, names?: string[]) =>
    names?.length ? `        ${field}.AddRange(new[] { ${list(names)} });\n` : '';
  let setup = add('PublicDependencyModuleNames', exposed) + add('PrivateDependencyModuleNames', internal);
  setup += add('DynamicallyLoadedModuleNames', node.shared?.dynamicallyLoadedModuleNames);
  setup += add('PrivateDefinitions', node.shared?.privateDefinitions);
  // Rule evaluation reads the current graph even when the DLL name is unchanged.
  setup += `        Uapkg.ConfigureRuntime(this, ${list([bindingKey, ...conditionalChildren])});\n`;
  return `${origin(node, 'shared runtime ' + name)}using UnrealBuildTool;

public class ${name} : ModuleRules
{
    public ${name}(ReadOnlyTargetRules target) : base(target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
${setup}        UnityFileTypes &= ~ModuleRules.UnityFileType.CXX;
    }
}
`;
}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Cleanup can survive a deleted state directory. Never descend into a redirected Source tree. */
export async function hasGeneratedRuntime(workspace: string) {
  const runtime = join(workspace, SHARD_RUNTIME_PATH);
  return !!(
    (await entry(join(workspace, 'Source')))?.isDirectory() &&
    (await entry(runtime))?.isDirectory() &&
    (await entry(join(runtime, '.uapkg-generated')))?.isFile()
  );
}

/** Use a real project module so project plugins can import the same API without descriptor dependencies. */
export async function planRuntime(workspace: string, sources: Record<string, string>) {
  const create = Object.keys(sources).length > 0;
  if (!create && !(await hasGeneratedRuntime(workspace))) return async () => {};
  await stateDirectoryExists(join(workspace, 'Source'), false);
  return planGeneratedTree(join(workspace, SHARD_RUNTIME_PATH), sources);
}

/** Shared edges belong to the implementation. Never include a grandchild's DLL API in a consumer header. */
export function runtimeSources(
  workspace: string,
  bindings: string,
  bindingKey: string,
  node: ShardBindingNode,
  nodes: Readonly<Record<string, ShardBindingNode>>,
) {
  const id = runtimeKey(bindingKey, node);
  const name = runtimeName(id);
  const root = join(workspace, SHARD_RUNTIME_PATH, name, 'Private');
  const { exposed, internal } = engineModules(node);
  const seen = new Set(exposed.map((n) => n.toLowerCase()));
  const dependencies: string[] = [];
  const conditionalChildren: string[] = [];
  function link(modules: string[]) {
    for (const module of modules) {
      const key = module.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      dependencies.push(module);
    }
  }
  link(internal);
  let prelude = '#include "CoreMinimal.h"\n';
  for (const child of Object.keys(node.shards).sort()) {
    const identity = node.shards[child];
    const dependency = nodes[identity];
    if (!dependency.sharedSources) {
      if (node.sharedOnly)
        throw new Error(`Shared-only shard "${node.name}" requires "${child}" to provide a shared runtime.`);
      continue;
    }
    const key = token(identity);
    const childRuntime = runtimeKey(key, dependency);
    link(runtimeImports(childRuntime, dependency));
    if (dependency.shared?.conditions?.some((rule) => rule.publicDependencyModuleNames?.length))
      conditionalChildren.push(key);
    prelude += include(relative(root, join(bindings, key, 'shared.h')));
    prelude += `namespace ${sharedNamespace(id)}::deps { ${namespaceAlias(child, runtimeNamespace(childRuntime), node.cppAliases)} }\n`;
  }
  for (const module of node.shared?.dynamicallyLoadedModuleNames ?? [])
    if (seen.has(module.toLowerCase()))
      throw new Error(
        `Shard "${node.name}" cannot dynamically load "${module}" because a direct dependency already links it.`,
      );
  const files: Record<string, string> = {
    [`${name}/${name}.Build.cs`]: moduleRules(name, bindingKey, node, exposed, dependencies, conditionalChildren),
    [`${name}/Private/${name}.cpp`]:
      origin(node, 'shared runtime ' + name) +
      `#include "Modules/ModuleManager.h"\n\nIMPLEMENT_MODULE(FDefaultModuleImpl, ${name})\n`,
  };
  for (const path of node.sharedSources!) {
    const unit = `${name}/Private/uapkg_shared_${id}_${token(path)}.cxx`;
    files[unit] =
      origin(node, 'shared ' + path) + prelude + sharedInclude(id, relative(root, join(node.directory, path)), node);
  }
  return files;
}

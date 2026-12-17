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
  runtimeInclude,
  nativeNamespace,
  token,
} from '#installer/shards/ShardCpp.ts';

function engineModules(node: ShardBindingNode) {
  const exposed = [
    ...(node.build && 'publicDependencyModuleNames' in node.build
      ? (node.build.publicDependencyModuleNames ?? [])
      : []),
  ];
  const internal = node.build ? (node.build.privateDependencyModuleNames ?? []) : ['CoreUObject', 'Engine'];
  if (![...exposed, ...internal].some((name) => name.toLowerCase() === 'core')) exposed.unshift('Core');
  return { exposed, internal };
}

/** A consumer calling an exported function from a public engine library must link that library too. */
export function runtimeImports(id: string, node: ShardBindingNode) {
  return [runtimeName(id), ...engineModules(node).exposed];
}

function moduleRules(name: string, bindingKey: string, node: ShardBindingNode, exposed: string[], internal: string[]) {
  const list = (values: string[]) => values.map((value) => JSON.stringify(value)).join(', ');
  const add = (field: string, names?: string[]) =>
    names?.length ? `        ${field}.AddRange(new[] { ${list(names)} });\n` : '';
  let setup = add('PublicDependencyModuleNames', exposed) + add('PrivateDependencyModuleNames', internal);
  setup += add('DynamicallyLoadedModuleNames', node.build?.dynamicallyLoadedModuleNames);
  setup += add(
    'PrivateDefinitions',
    node.build && 'privateDefinitions' in node.build ? node.build.privateDefinitions : undefined,
  );
  // Rule evaluation reads the current graph even when the DLL name is unchanged.
  setup += `        Uapkg.ConfigureRuntime(this, "${bindingKey}", ConditionalAddModuleDirectory);\n`;
  return `${origin(node, 'runtime ' + name)}using UnrealBuildTool;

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

/** Runtime dependencies belong to the implementation. Never include a grandchild's DLL API in a consumer header. */
export function runtimeSources(
  workspace: string,
  bindings: string,
  bindingKey: string,
  node: ShardBindingNode,
  paths: readonly string[],
) {
  const id = runtimeKey(bindingKey, node);
  const name = runtimeName(id);
  const root = join(workspace, SHARD_RUNTIME_PATH, name, 'Private');
  const { exposed, internal } = engineModules(node);
  // Only implementations receive dependency aliases. Each binding uses this
  // generated module's own namespace for embedded code, including diamonds.
  let prelude = '#include "CoreMinimal.h"\n' + include(relative(root, join(bindings, bindingKey, 'runtime.h')));
  for (const child of Object.keys(node.shards).sort()) {
    const key = token(node.shards[child]);
    prelude += include(relative(root, join(bindings, key, 'binding.h')));
    prelude += `namespace ${runtimeNamespace(id)}::deps { ${namespaceAlias(child, nativeNamespace(key), node.cppAliases)} }\n`;
  }
  const files: Record<string, string> = {
    [`${name}/${name}.Build.cs`]: moduleRules(name, bindingKey, node, exposed, internal),
    [`${name}/Private/${name}.cpp`]:
      origin(node, 'runtime ' + name) +
      `#include "Modules/ModuleManager.h"\n\nIMPLEMENT_MODULE(FDefaultModuleImpl, ${name})\n`,
  };
  for (const path of paths) {
    const unit = `${name}/Private/uapkg_runtime_${id}_${token(path)}.cxx`;
    files[unit] =
      origin(node, 'runtime ' + path) + prelude + runtimeInclude(id, relative(root, join(node.directory, path)), node);
  }
  return files;
}

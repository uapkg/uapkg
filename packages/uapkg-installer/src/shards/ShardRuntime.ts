import { lifecycleDispatch, lifecycleModule, lifecycleSource } from '#installer/shards/lifecycle/Runtime.ts';
import { generateReflectionHeaders } from '#installer/shards/experimental/runtime-reflection/Generation.ts';
import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { stateDirectoryExists } from '@uapkg/common';
import { SHARD_RUNTIME_PATH, type ShardReflection } from '@uapkg/package-manifest-schema';
import { planGeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';
import {
  include,
  runtimePrelude,
  origin,
  runtimeKey,
  runtimeName,
  runtimeInclude,
  nativeNamespace,
  token,
} from '#installer/shards/ShardCpp.ts';

import type { ShardApi } from '#installer/shards/ShardApi.ts';

function engineModules(node: ShardBindingNode, publicReflection = false) {
  const exposed = [
    ...(node.build && 'publicDependencyModuleNames' in node.build
      ? (node.build.publicDependencyModuleNames ?? [])
      : []),
  ];
  const internal = [...(node.build?.privateDependencyModuleNames ?? [])];
  if (![...exposed, ...internal].some((name) => name.toLowerCase() === 'core')) exposed.unshift('Core');
  if (publicReflection) {
    const i = internal.findIndex((m) => m.toLowerCase() === 'coreuobject');
    if (i !== -1) internal.splice(i, 1);
    if (!exposed.some((m) => m.toLowerCase() === 'coreuobject')) exposed.push('CoreUObject');
  }
  return { exposed, internal };
}

/** A consumer calling an exported function from a public engine library must link that library too. */
export function runtimeImports(id: string, node: ShardBindingNode, publicReflection = false) {
  return [runtimeName(id), ...engineModules(node, publicReflection).exposed];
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

/** Each runtime has its own module. Only explicitly exposed types get public headers. */
export function runtimeSources(
  workspace: string,
  bindings: string,
  bindingKey: string,
  node: ShardBindingNode,
  paths: readonly string[],
  imageVersion: string,
  reflection: readonly ShardReflection[] = [],
  api?: ShardApi,
  conditional?: { groups: ReadonlyMap<string, number>; files: Record<string, string> },
) {
  const id = runtimeKey(bindingKey, node);
  const name = runtimeName(id);
  const root = join(workspace, SHARD_RUNTIME_PATH, name, 'Private');
  const always = reflection.filter((h) => !conditional?.groups.has(h.file));
  const { exposed, internal } = engineModules(
    node,
    always.some((h) => h.file.startsWith('include/')),
  );
  if (always.length && ![...exposed, ...internal].some((module) => module.toLowerCase() === 'coreuobject'))
    internal.push('CoreUObject');
  // Only implementation wrappers receive private aliases and embedded code.
  const prelude = runtimePrelude(
    bindingKey,
    node,
    relative(root, join(bindings, bindingKey, 'runtime.h')),
    (key) => relative(root, join(bindings, key, 'binding.h')),
    nativeNamespace,
  );
  const lifecycle = paths.includes(lifecycleSource);
  if (lifecycle) internal.push('UapkgGuard');
  const registration = lifecycle
    ? lifecycleModule(id, include(relative(root, join(bindings, 'lifecycle/UapkgRuntimeLifecycle.h'))), node)
    : `#include "Modules/ModuleManager.h"

class F${name} final : public FDefaultModuleImpl
{
public:
    bool SupportsDynamicReloading() override { return false; }
};
IMPLEMENT_MODULE(F${name}, ${name})
`;
  const files: Record<string, string> = {
    [`${name}/${name}.Build.cs`]: moduleRules(name, bindingKey, node, exposed, internal),
    [`${name}/Private/${name}.cpp`]:
      origin(node, 'runtime ' + name) +
      registration +
      `
#if defined(UAPKG_SET_EDITOR_IMAGE_VERSION) && PLATFORM_WINDOWS && defined(_WIN64) && WITH_EDITOR && WITH_LIVE_CODING && !IS_MONOLITHIC && defined(_MSC_VER) && !defined(__clang__)
// Distinguish otherwise identical DLL headers in Windows Live Coding.
#pragma comment(linker, "/VERSION:${imageVersion}")
#endif
`,
  };
  if (reflection.length) generateReflectionHeaders(id, name, bindingKey, reflection, files, api, conditional);
  for (const path of paths) {
    const unit = `${name}/Private/uapkg_runtime_${id}_${token(path)}.cxx`;
    files[unit] =
      origin(node, 'runtime ' + path) +
      '#if !defined(UAPKG_INDEX_RUNTIME)\n' +
      prelude +
      runtimeInclude(id, relative(root, join(node.directory, path)), node, 'native', lifecycle) +
      (path === lifecycleSource ? lifecycleDispatch(id) : '') +
      '#endif\n';
  }
  return files;
}

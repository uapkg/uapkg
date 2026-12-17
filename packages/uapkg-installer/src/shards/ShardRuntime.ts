import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { stateDirectoryExists } from '@uapkg/common';
import { SHARD_RUNTIME_PATH, type ShardReflection } from '@uapkg/package-manifest-schema';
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
  const internal = node.build ? [...(node.build.privateDependencyModuleNames ?? [])] : ['CoreUObject', 'Engine'];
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

// UHT sees literal identifiers at global scope. Only the runtime's own C++ wrappers
// see the author's short names. This leaves bAllowUETypesInNamespaces untouched.
function privateHeader(id: string, header: string, reflection: ShardReflection) {
  const { source, names, references, verseNames, generatedInclude } = reflection;
  const replacements = new Map<string, string>();
  const aliases: string[] = [];
  for (const [name, kind] of names) {
    // Preserve Unreal's F/U/I/A/E prefix, including both halves of interfaces.
    const unique = kind === 'namespace' ? 'Uapkg' + id + '_' + name : name[0] + 'Uapkg' + id + '_' + name.slice(1);
    replacements.set(name, unique);
    aliases.push((kind === 'namespace' ? 'namespace ' : 'using ') + name + ' = ::' + unique + ';');
  }
  let body = '';
  let cursor = 0;
  for (const current of [...references, ...verseNames, generatedInclude].sort((a, b) => a.offset - b.offset)) {
    body += source.slice(cursor, current.offset);
    if (current === generatedInclude) body += '#include "' + header + '.generated.h"';
    else if (current.text.startsWith('"')) body += '"Uapkg' + id + '_' + current.text.slice(1);
    else body += replacements.get(current.text)!;
    cursor = current.offset + current.text.length;
  }
  return body + source.slice(cursor) + '\nnamespace ' + runtimeNamespace(id) + ' {\n' + aliases.join('\n') + '\n}\n';
}

/** Runtime dependencies belong to the implementation. Never include a grandchild's DLL API in a consumer header. */
export function runtimeSources(
  workspace: string,
  bindings: string,
  bindingKey: string,
  node: ShardBindingNode,
  paths: readonly string[],
  reflection?: ShardReflection,
) {
  const id = runtimeKey(bindingKey, node);
  const name = runtimeName(id);
  const root = join(workspace, SHARD_RUNTIME_PATH, name, 'Private');
  const { exposed, internal } = engineModules(node);
  if (reflection && ![...exposed, ...internal].some((module) => module.toLowerCase() === 'coreuobject'))
    internal.push('CoreUObject');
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
  if (reflection) {
    const header = 'UapkgReflection_' + id;
    files[name + '/Private/' + header + '.h'] = privateHeader(id, header, reflection);
    prelude += include(header + '.h');
  }
  for (const path of paths) {
    const unit = `${name}/Private/uapkg_runtime_${id}_${token(path)}.cxx`;
    files[unit] =
      origin(node, 'runtime ' + path) + prelude + runtimeInclude(id, relative(root, join(node.directory, path)), node);
  }
  return files;
}

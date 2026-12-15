import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { projectStateDirectory, sha256, stableStringify, stateDirectoryExists, toForwardSlash } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import { planGeneratedTree } from '#installer/shards/GeneratedShardFiles.ts';
import { shardRules } from '#installer/shards/ShardRules.ts';

export interface ShardConsumer {
  directory: string;
  shards: Record<string, string>;
}

export interface ShardBindingNode extends ShardConsumer {
  name: string;
}

const token = (id: string) => sha256(id).slice(0, 16);
const cppKeywords = new Set(
  `alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t
char16_t char32_t class compl concept const consteval constexpr constinit const_cast continue co_await co_return
co_yield decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto
if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public
register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template
this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while
xor xor_eq`.split(/\s+/),
);

function alias(name: string) {
  PackageNameSchema.parse(name);
  const identifier = name.replace(/^@/, '').replace(/[-/]+/g, '_');
  return /^\d/.test(identifier) || cppKeywords.has(identifier) ? '_' + identifier : identifier;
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

function withNamespace(id: string, from: string, file: string) {
  const path = toForwardSlash(relative(from, file));
  if (/["\r\n]/.test(path)) throw new Error('Invalid C++ include path: ' + path);
  return `#pragma push_macro("UAPKG_SHARD_NAMESPACE")
#undef UAPKG_SHARD_NAMESPACE
#define UAPKG_SHARD_NAMESPACE UAPKG_SHARD_NS_${id}
#include "${path}"
#pragma pop_macro("UAPKG_SHARD_NAMESPACE")
`;
}

/** Generate wrappers once per node. UBT supplies the consuming module's namespace at compile time. */
async function wrappers(root: string, id: string, node: ShardBindingNode, files: Record<string, string>) {
  const header = join(node.directory, 'include', 'shard.h');
  if (
    !(await stateDirectoryExists(node.directory, false)) ||
    !(await stateDirectoryExists(dirname(header), false)) ||
    !(await lstat(header)).isFile()
  )
    throw new Error(`Shard "${node.name}" requires a regular include/shard.h file at ${header}.`);

  const deps = Object.entries(node.shards).sort(([a], [b]) => a.localeCompare(b, 'en'));
  const prefix = join(root, id);
  let binding = '#pragma once\n';
  for (const [, child] of deps) binding += `#include "../${token(child)}/binding.h"\n`;
  if (deps.length) {
    binding += `namespace UAPKG_SHARD_NS_${id}::deps {\n`;
    for (const [name, child] of deps) binding += `namespace ${alias(name)} = ::UAPKG_SHARD_NS_${token(child)};\n`;
    binding += '}\n';
  }
  files[id + '/binding.h'] = binding + withNamespace(id, prefix, header);

  const facade = id + '/include/uapkg/' + node.name + '.h';
  const entry = toForwardSlash(relative(dirname(join(root, facade)), join(prefix, 'binding.h')));
  files[facade] = `#pragma once
#include "${entry}"
namespace uapkg { namespace ${alias(node.name)} = ::UAPKG_SHARD_NS_${id}; }
`;
  for (const source of await sources(node.directory)) {
    const file = token(toForwardSlash(relative(node.directory, source)));
    files[`${id}/src/uapkg_${id}_${file}.cxx`] =
      '#include "../binding.h"\n' + withNamespace(id, join(prefix, 'src'), source);
  }
}

export async function writeShardBindings(
  workspace: string,
  consumers: readonly ShardConsumer[],
  nodes: Readonly<Record<string, ShardBindingNode>>,
): Promise<void> {
  const active = consumers.filter(({ shards }) => Object.keys(shards).length);
  const state = await projectStateDirectory(workspace, active.length ? 'write' : 'read');
  const root = join(state, 'shards');
  const plugins = join(workspace, 'Plugins');
  const managed = join(plugins, 'uapkg');
  const helper = join(managed, 'UapkgShardRules');
  if (await stateDirectoryExists(plugins, false)) await stateDirectoryExists(managed, false);
  const files: Record<string, string> = {};
  const resolved = new Map<string, string[]>();
  const visiting = new Set<string>();
  function bindings(shards: Record<string, string>): Record<string, string[]> {
    const aliases = new Set<string>();
    return Object.fromEntries(
      Object.entries(shards).map(([name, id]) => {
        const key = alias(name);
        if (aliases.has(key)) throw new Error('Conflicting shard C++ namespace: ' + key);
        aliases.add(key);
        if (!Object.hasOwn(nodes, id) || nodes[id].name !== name) throw new Error('Missing shard binding for ' + name);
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
    for (const id of resolved.keys()) await wrappers(root, token(id), nodes[id], files);
    files['bindings.json'] = stableStringify({ consumers: entries }, 2) + '\n';
  }
  // Check both destinations before replacing either one.
  const updateHelper = await planGeneratedTree(helper, active.length ? shardRules : {});
  const updateBindings = await planGeneratedTree(root, files);
  await updateBindings();
  await updateHelper();
}

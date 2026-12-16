import { posix } from 'node:path';
import { sha256, toForwardSlash } from '@uapkg/common';
import { PackageNameSchema } from '@uapkg/common-schema';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';

export const token = (id: string) => sha256(id).slice(0, 16);
const cppKeywords = new Set(
  `alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t
char16_t char32_t class compl concept const consteval constexpr constinit const_cast continue co_await co_return
co_yield decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto
if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public
register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template
this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while
xor xor_eq`.split(/\s+/),
);

export function alias(name: string) {
  PackageNameSchema.parse(name);
  const identifier = name.replace(/^@/, '').replace(/[-/]+/g, '_');
  return /^\d/.test(identifier) || cppKeywords.has(identifier) ? '_' + identifier : identifier;
}

function include(file: string) {
  const path = toForwardSlash(file);
  if (/["\r\n]/.test(path)) throw new Error('Invalid C++ include path: ' + path);
  return `#include "${path}"\n`;
}

function withNamespace(namespace: string, file: string) {
  return `#pragma push_macro("UAPKG_SHARD_NAMESPACE")
#undef UAPKG_SHARD_NAMESPACE
#define UAPKG_SHARD_NAMESPACE ${namespace}
${include(file)}#pragma pop_macro("UAPKG_SHARD_NAMESPACE")
`;
}

export function shardSource(namespace: string, binding: string, source: string) {
  return include(binding) + withNamespace(namespace, source);
}

/** Native and editor headers expose the same aliases. Only their namespace and include paths differ. */
export function shardHeaders(
  id: string,
  node: ShardBindingNode,
  header: string,
  namespace: (token: string) => string,
  directory: (token: string) => string,
) {
  const deps = Object.entries(node.shards).sort(([a], [b]) => a.localeCompare(b, 'en'));
  let binding = '#pragma once\n';
  for (const [, child] of deps) binding += include(`../${directory(token(child))}/binding.h`);
  if (deps.length) {
    binding += `namespace ${namespace(id)}::deps {\n`;
    for (const [name, child] of deps) binding += `namespace ${alias(name)} = ::${namespace(token(child))};\n`;
    binding += '}\n';
  }
  const facade = 'include/uapkg/' + node.name + '.h';
  const entry = posix.relative(posix.dirname(facade), 'binding.h');
  return {
    'binding.h': binding + withNamespace(namespace(id), header),
    [facade]: `#pragma once
#include "${entry}"
namespace uapkg { namespace ${alias(node.name)} = ::${namespace(id)}; }
`,
  };
}

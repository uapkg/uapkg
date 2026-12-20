import { reflectionInclude, type ShardReflection } from '@uapkg/package-manifest-schema';
import type { ShardApi } from '#installer/shards/ShardApi.ts';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';
import { reflectionName } from '#installer/shards/experimental/runtime-reflection/Generation.ts';

export function reflectionViews(
  reflection: readonly ShardReflection[],
  visible: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const external = new Map(
    reflection.map((header) => [
      header.file,
      [
        ...header.guards,
        ...header.includes.filter(
          (t) => t !== header.generatedInclude && !visible.has(reflectionInclude(header, t) ?? ''),
        ),
      ]
        .sort((a, b) => a.offset - b.offset)
        .map((t) => t.text)
        .join('\n'),
    ]),
  );
  const views = reflection.map(({ file }) => ({
    file,
    includes: [...visible.get(file)!].map((path) => external.get(path)!).filter(Boolean),
  }));
  return views;
}

export function bindReflection(
  api: ShardApi,
  key: string,
  node: ShardBindingNode,
  files: Record<string, string>,
  folders: Iterable<string>,
  binding: { build?: ShardBindingNode['build'] },
) {
  for (const [path, h] of api.headers) {
    if (!h.file.startsWith('include/')) continue;
    for (const folder of folders)
      files[key + '/' + folder + '/uapkg/' + node.name + '/' + path] =
        '#pragma once\n#include "uapkg/' + node.name + '.h"\n#include "' + reflectionName(api.id, h.file) + '.h"\n';
  }
  // UHT scans the module tree even for inactive C++ branches. Place each
  // optional group outside that tree and let UBT select its directory.
  const groups = new Map<string, number>();
  const build = binding.build;
  if (build?.conditions) {
    const conditions = build.conditions.map((rule, index) => {
      if (!('reflectionHeaders' in rule) || !rule.reflectionHeaders?.length) return rule;
      const headers = rule.reflectionHeaders.map((path) => api.headers.get(path)!.file);
      for (const file of headers) groups.set(file, index);
      return {
        ...rule,
        reflectionGroup: index,
        publicReflection: headers.some((file) => file.startsWith('include/')),
      };
    });
    binding.build = { ...build, conditions };
  }
  return groups;
}

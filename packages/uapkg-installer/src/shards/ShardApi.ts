import { reflectionName, concreteType } from '#installer/shards/experimental/runtime-reflection/Generation.ts';
import { posix } from 'node:path';
import { shardNamespace } from '@uapkg/package-manifest';
import { reflectionPath, scanShardCpp, type ShardReflection, type ShardToken } from '@uapkg/package-manifest-schema';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';
import {
  include,
  dependencyPrelude,
  shardNames,
  runtimeKey,
  runtimeNamespace,
  token,
} from '#installer/shards/ShardCpp.ts';

export type Edit = ShardToken & { value: string };
export interface ShardApi {
  id: string;
  types: Map<string, ShardReflection>;
  headers: Map<string, ShardReflection>;
  publicNames: Set<string>;
  edits: Map<string, Edit[]>;
  routes: Map<string, { key: string; file: string }>;
}

export function shardApi(key: string, node: ShardBindingNode, reflection: readonly ShardReflection[]): ShardApi {
  const api: ShardApi = {
    id: node.shardType === 'runtime' ? runtimeKey(key, node) : key,
    types: new Map(),
    headers: new Map(),
    publicNames: shardNames(node, 'publicShards'),
    edits: new Map(),
    routes: new Map(),
  };
  for (const h of reflection) {
    for (const name of h.names.keys()) api.types.set(name, h);
    if (h.file.startsWith('include/')) api.routes.set(reflectionPath(h.file), { key, file: h.file });
    api.headers.set(reflectionPath(h.file).slice('uapkg/reflection/'.length), h);
  }
  return api;
}

// Only rewrite explicit, fully qualified dependency type references inside UHT inputs.
// Ordinary C++ resolves the same names via its own namespace aliases.
function references(tokens: ShardToken[]) {
  const refs: { path: string; name?: string; first: ShardToken; last: ShardToken }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i]!;
    if (first.text !== 'deps' || (tokens[i - 1]?.text === ':' && tokens[i - 2]?.text === ':')) continue;
    const parts: string[] = [];
    let j = i;
    while (tokens[j + 1]?.text === ':' && tokens[j + 2]?.text === ':' && /^\w+$/.test(tokens[j + 3]?.text ?? '')) {
      j += 3;
      parts.push(tokens[j]!.text);
      const levels = parts[0] === 'pkg' ? 2 : parts[0] === 'org' ? 3 : 1;
      if (parts.length !== levels) continue;
      // A namespace alias or using-directive can expose the dependency without naming a type.
      const next = tokens[j + 1]?.text === ':' && tokens[j + 2]?.text === ':' ? tokens[j + 3] : undefined;
      refs.push({ path: parts.join('::'), name: next?.text, first, last: next ?? tokens[j]! });
      break;
    }
  }
  return refs;
}

export function resolveApi(
  node: ShardBindingNode,
  api: ShardApi,
  inputs: Map<string, string>,
  apis: ReadonlyMap<string, ShardApi>,
  nodes: Readonly<Record<string, ShardBindingNode>>,
  visible: ReadonlyMap<string, Set<string>>,
) {
  const names = new Map<string, string>();
  for (const [name, id] of Object.entries(node.shards)) {
    names.set(shardNamespace(name, node.cppAliases), name);
    const key = token(id);
    api.routes.set('uapkg/deps/' + name + '/shard.h', { key, file: '' });
    if (nodes[id].shardType !== 'runtime') continue;
    const child = apis.get(key)!;
    for (const [file, h] of child.headers) {
      if (h.file.startsWith('include/')) api.routes.set('uapkg/deps/' + name + '/' + file, { key, file: h.file });
    }
  }
  const local = new Map([...api.headers.values()].map((h) => [h.file, h]));

  for (const [file, source] of inputs) {
    const reflection = local.get(file);
    const exposed = file.startsWith('include/');

    const { includes, tokens } = reflection ?? scanShardCpp(source);
    const edits: Edit[] = [];
    const error = (t: ShardToken, message: string): never => {
      const line = source.slice(0, t.offset).split('\n').length;
      throw new Error(node.name + '@' + node.version + ' ' + file + ':' + line + ': ' + message);
    };
    const dependency = (name: string, t: ShardToken) => {
      if (!Object.hasOwn(node.shards, name))
        return error(t, 'Unknown shard "' + name + '". Declare it under "dependencies" in uapkg.json.');
      const id = node.shards[name];
      const key = token(id);
      if (exposed && !api.publicNames.has(name))
        error(
          t,
          'Private shard "' +
            name +
            '" cannot appear in a public header. Declare it in publicShards for the matching targets or move the use to src/.',
        );
      return apis.get(key)!;
    };

    for (const t of includes) {
      const path = /["<]([^">]+)[">]$/.exec(t.text)?.[1] ?? '';
      if (exposed && posix.join(posix.dirname(file), path).startsWith('src/'))
        error(t, 'A public header cannot import a private source. Move the declaration into include/.');
      const internal = local.get(posix.join(posix.dirname(file), path));
      if (!reflection && internal)
        error(
          t,
          'Include "' +
            reflectionPath(internal.file) +
            '" instead of "' +
            path +
            '" so Unreal sees the generated type.',
        );
      if (path.startsWith('uapkg/reflection/')) {
        const target = api.headers.get(path.slice('uapkg/reflection/'.length));
        if (!target) return error(t, 'Unknown reflected header "' + path + '". Check its path and run uapkg sync.');
        if (exposed && !target.file.startsWith('include/'))
          error(
            t,
            'Private reflection cannot appear in a public header. Move ' + target.file + ' to include/reflection/.',
          );
        continue;
      }
      if (!path.startsWith('uapkg/deps/')) continue;
      const match = /^uapkg\/deps\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(path);
      if (!match) return error(t, 'Use uapkg/deps/<package>/<header>.h.');
      const child = dependency(match[1]!, t);
      const route = api.routes.get(path);
      if (!route) {
        const owner = child.headers.get(match[2]!);
        error(
          t,
          owner
            ? 'Private header ' + owner.file + ' of ' + match[1] + '. Move it to include/reflection/.'
            : 'Unknown public header "' + path + '". Use shard.h or a header under include/reflection/.',
        );
        continue;
      }

      if (reflection) {
        if (!route.file)
          error(t, 'Include the specific public reflection header instead of shard.h in a reflection declaration.');
        edits.push({ ...t, value: '#include "' + reflectionName(child.id, route.file) + '.h"' });
      }
    }
    if (reflection) api.edits.set(file, edits);
    if (!exposed && !reflection) continue;
    for (const { path, name, first, last } of references(tokens)) {
      const pkg = names.get(path);
      if (!pkg)
        return error(
          first,
          'Unknown dependency namespace deps::' + path + '. Check the declared shards and C++ aliases.',
        );
      const child = dependency(pkg, first);
      if (!reflection) continue;
      if (!name) return error(first, 'Use a fully qualified reflected dependency type here.');
      const owner = child.types.get(name);
      if (!owner)
        return error(
          first,
          'Unknown reflected type ' + name + ' in ' + pkg + '. Only public runtime reflection types can be used here.',
        );
      if (!owner.file.startsWith('include/'))
        error(
          first,
          pkg + '::' + name + ' is private to ' + owner.file + '. Move the declaration to include/reflection/.',
        );
      const expected = 'uapkg/deps/' + pkg + '/' + reflectionPath(owner.file).slice('uapkg/reflection/'.length);
      const paths = visible.get(file)!;
      // Imports in a local reflection header are visible to headers including it.
      if (
        ![...paths].some((p) =>
          local
            .get(p)
            ?.includes.some((t) => t.text.endsWith('"' + expected + '"') || t.text.endsWith('<' + expected + '>')),
        )
      )
        error(first, 'Include "' + expected + '" before using ' + name + '.');
      edits.push({
        offset: first.offset,
        text: source.slice(first.offset, last.offset + last.text.length),
        value: concreteType(child.id, name, owner.names.get(name)!),
      });
    }
  }
}

// Public runtime aliases use stable module identities in every consuming module.
export function publicPrelude(
  key: string,
  node: ShardBindingNode,
  api: ShardApi,
  apis: ReadonlyMap<string, ShardApi>,
  entry: (key: string) => string,
) {
  return dependencyPrelude(key, node, 'public', runtimeNamespace(api.id), entry, (child) =>
    runtimeNamespace(apis.get(child)!.id),
  );
}

// The same literal include can name two versions in one translation unit.
// Re-evaluate the active author's ID on every include. Only the target has pragma once.
export function importHeaders(apis: ReadonlyMap<string, ShardApi>, target: (key: string, file: string) => string) {
  const files: Record<string, string> = {};
  for (const [owner, api] of [...apis].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    for (const [path, { key, file }] of api.routes) {
      const content = files[path] ?? '';
      const guard =
        owner === key
          ? ''
          : '#if !defined(UAPKG_PUBLIC_' +
            owner +
            '_' +
            key +
            ') && !defined(UAPKG_PRIVATE_' +
            owner +
            '_' +
            key +
            ')\n' +
            '#error "Inactive shard import ' +
            path +
            '. Check build.conditions and the C++ guard."\n#else\n';
      files[path] =
        content +
        (content ? '#elif' : '#if') +
        ' UAPKG_OWNER == 0x' +
        api.id +
        'ULL\n' +
        guard +
        (file ? include(target(key, file)) : '') +
        (guard ? '#endif\n' : '');
    }
  }
  for (const path of Object.keys(files))
    files[path] +=
      '#else\n#error "Undeclared uapkg dependency import: ' +
      path +
      '. Check the owning shard and run uapkg sync."\n#endif\n';
  return files;
}

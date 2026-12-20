import { posix } from 'node:path';
import { reflectionInclude, reflectionPath, type ShardReflection } from '@uapkg/package-manifest-schema';
import { include, runtimeName, runtimeNamespace, token } from '#installer/shards/ShardCpp.ts';
import type { ShardApi, Edit } from '#installer/shards/ShardApi.ts';

export function reflectionName(id: string, file: string) {
  return 'UapkgReflection_' + id + '_' + token(file);
}
export function concreteType(id: string, name: string, kind: 'type' | 'namespace') {
  return kind === 'namespace' ? 'Uapkg' + id + '_' + name : name[0] + 'Uapkg' + id + '_' + name.slice(1);
}
// UHT sees unique global names. Ordinary C++ sees aliases scoped by instance.
function reflectedHeader(
  id: string,
  headers: Map<string, string>,
  reflection: ShardReflection,
  replacements: Map<string, string>,
  dependencies: readonly Edit[],
) {
  const { source, names, references, verseNames, generatedInclude, declarations } = reflection;
  const aliases: string[] = [];
  for (const [name, kind] of names) {
    if (kind === 'type') aliases.push('#define UAPKG_REFLECTED_' + id + '_' + name + ' ' + replacements.get(name)!);
    aliases.push((kind === 'namespace' ? 'namespace ' : 'using ') + name + ' = ::' + replacements.get(name)! + ';');
  }
  const edits = [
    ...dependencies,
    ...reflection.tokens
      .filter((t) => t.text === 'UAPKG_EXPORT')
      .map((t) => ({ ...t, value: runtimeName(id).toUpperCase() + '_API' })),
    ...declarations.map((t) => ({ ...t, value: replacements.get(t.text)! })),
    ...references.map((t) => ({ ...t, value: replacements.get(t.name)! })),
    ...verseNames.map((t) => ({ ...t, value: '"Uapkg' + id + '_' + t.text.slice(1) })),
    { ...generatedInclude, value: '#include "' + headers.get(reflection.file) + '.generated.h"' },
  ];
  for (const t of reflection.includes) {
    const path = reflectionInclude(reflection, t);
    if (path && headers.has(path)) edits.push({ ...t, value: '#include "' + headers.get(path) + '.h"' });
  }
  let body = '';
  let cursor = 0;
  for (const { offset, text, value } of edits.sort((a, b) => a.offset - b.offset)) {
    body += source.slice(cursor, offset) + value;
    cursor = offset + text.length;
  }
  return body + source.slice(cursor) + '\nnamespace ' + runtimeNamespace(id) + ' {\n' + aliases.join('\n') + '\n}\n';
}

export function generateReflectionHeaders(
  id: string,
  name: string,
  bindingKey: string,
  reflection: readonly ShardReflection[],
  files: Record<string, string>,
  api?: ShardApi,
  conditional?: { groups: ReadonlyMap<string, number>; files: Record<string, string> },
) {
  const headers = new Map<string, string>();
  const replacements = new Map<string, string>();
  for (const { file, names } of reflection) {
    headers.set(file, reflectionName(id, file));
    for (const [type, kind] of names) {
      // Preserve Unreal's F/U/I/A/E prefix, including both halves of interfaces.
      replacements.set(type, concreteType(id, type, kind));
    }
  }
  for (const header of reflection) {
    const filename = headers.get(header.file)! + '.h';
    const exposed = header.file.startsWith('include/');
    const group = conditional?.groups.get(header.file);
    const output = group === undefined ? files : conditional!.files;
    const directory = group === undefined ? name : bindingKey + '/r' + group;
    output[directory + (exposed ? '/Public/' : '/Private/') + filename] = reflectedHeader(
      id,
      headers,
      header,
      replacements,
      api?.edits.get(header.file) ?? [],
    );
    if (exposed) continue;
    // UHT needs distinct basenames. The implementation includes only the private headers it uses.
    const forward = reflectionPath(header.file);
    output[directory + '/Private/' + forward] =
      '#pragma once\n' + include(posix.relative(posix.dirname(forward), filename));
  }
}

import { isCppKeyword, PackageNameSchema, ShardAliasSchema } from '@uapkg/common-schema';
import type { Dependency } from '@uapkg/package-manifest-schema';

function segment(part: string) {
  const identifier = part.replaceAll('-', '_');
  return /^\d/.test(identifier) || isCppKeyword(identifier) ? '_' + identifier : identifier;
}

/** Only the declaring consumer chooses a C++ alias. The package name still selects the source. */
export function shardNamespace(name: string, aliases?: Readonly<Record<string, string>>) {
  PackageNameSchema.parse(name);
  if (aliases && Object.hasOwn(aliases, name)) return ShardAliasSchema.parse(aliases[name]);
  if (!name.startsWith('@')) return 'pkg::' + segment(name);
  const [scope, leaf] = name.slice(1).split('/');
  return `org::${segment(scope)}::${segment(leaf)}`;
}

export function shardAliases(declarations?: Readonly<Record<string, Dependency>>) {
  if (!declarations) return;
  const entries = Object.entries(declarations).flatMap(([name, dep]) => (dep.alias ? [[name, dep.alias]] : []));
  return entries.length ? (Object.fromEntries(entries) as Record<string, string>) : undefined;
}

/** Explicit aliases are single identifiers. The two generated roots are reserved for defaults. */
export function checkShardNamespaces(owner: string, names: string[], aliases?: Readonly<Record<string, string>>) {
  const leaves = new Map<string, string>();
  for (const name of names) {
    const path = shardNamespace(name, aliases);
    const other = leaves.get(path);
    if (other) {
      throw new Error(
        `Conflicting shard C++ namespace in "${owner}": "${other}" (${shardNamespace(other, aliases)}) and "${name}" (${path}). ` +
          `Set a distinct "alias" on one of these entries in the "shards" section of uapkg.json.`,
      );
    }
    leaves.set(path, name);
  }
}

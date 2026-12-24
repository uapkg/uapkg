import type { WorkspaceMember } from '@uapkg/package-manifest';
import type { LockDependency, Lockfile, LockShard } from '@uapkg/package-manifest-schema';

/** A member sees its own direct dependencies and their transitive closure. */
export function memberGraph(lock: Lockfile, member: WorkspaceMember, declared: string[]) {
  const rootShards = lock.workspaces?.members[member.original.name]?.shards;
  const sources: Record<string, LockDependency> = lock.packages;
  const packages: Record<string, LockDependency> = Object.create(null);
  const shards: Record<string, LockShard> = Object.create(null);
  const ids = new Set(Object.values(rootShards ?? {}));
  const names = new Set(declared.filter((name) => !Object.hasOwn(rootShards ?? {}, name)));
  for (const name of names) {
    const entry = Object.hasOwn(sources, name) ? sources[name] : undefined;
    if (!entry) continue;
    packages[name] = entry;
    for (const next of Object.keys(entry.dependencies ?? {})) names.add(next);
    for (const id of Object.values(entry.shards ?? {})) ids.add(id);
  }
  for (const id of ids) {
    const entry = lock.shards?.[id];
    if (!entry) continue;
    shards[id] = entry;
    for (const next of Object.values(entry.shards ?? {})) ids.add(next);
  }
  return { packages, ...(rootShards || Object.keys(shards).length ? { shards, rootShards } : {}) };
}

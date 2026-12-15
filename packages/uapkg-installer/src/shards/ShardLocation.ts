import { posix } from 'node:path';
import { PackageNameSchema, PackageVersionSchema } from '@uapkg/common-schema';
import type { Lockfile, LockShard } from '@uapkg/package-manifest-schema';

export interface ShardLocation {
  readonly id: string;
  readonly entry: LockShard;
  readonly path: string;
}

const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function cacheStem(entry: LockShard) {
  // Use the same paths on all platforms. An underscore cannot start a package name.
  const name = PackageNameSchema.parse(entry.name)
    .split('/')
    .map((part) => (windowsDevice.test(part) ? '_' + part : part))
    .join('/');
  // Leave room for the separator and even a full SHA-256 in a 255-character component.
  const version = PackageVersionSchema.parse(entry.version).slice(0, 190);
  return `Plugins/uapkg/.shards/${name}/${version}-`;
}

/** Derive all paths from one graph, independent of traversal order and what is on disk.
 * Only default installations compete for short names. Keep the full ID for all ownership checks. */
export function shardLocations(shards: Lockfile['shards']): ReadonlyMap<string, ShardLocation> {
  const locations = new Map<string, ShardLocation>();
  const groups = new Map<string, string[]>();
  for (const [id, entry] of Object.entries(shards ?? {})) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid shard identity.');
    const explicit = entry.local ?? (entry.path && posix.normalize(entry.path).replace(/\/$/, ''));
    if (explicit) {
      locations.set(id, { id, entry, path: explicit });
      continue;
    }
    const path = cacheStem(entry) + id.slice(0, 8);
    locations.set(id, { id, entry, path });
    const key = path.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(id);
    else groups.set(key, [id]);
  }
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    let length = 12;
    while (new Set(ids.map((id) => id.slice(0, length))).size !== ids.length) length += 4;
    for (const id of ids) {
      const location = locations.get(id)!;
      locations.set(id, { ...location, path: location.path + id.slice(8, length) });
    }
  }
  return locations;
}

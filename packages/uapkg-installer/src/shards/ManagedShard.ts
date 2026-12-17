import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectShardSource, shardAliases, ManifestReader } from '@uapkg/package-manifest';
import { PublishedShardManifestSchema, type LockShard, type Manifest } from '@uapkg/package-manifest-schema';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';

export type ShardSettings = Pick<ShardBindingNode, 'local' | 'shardType' | 'cppAliases' | 'build'>;

export function shardSettings({ manifest, local }: { manifest: Manifest; local?: string }): ShardSettings {
  if (manifest.kind !== 'shard') throw new Error('Expected a shard manifest.');
  return {
    local,
    shardType: manifest.shardType,
    build: manifest.build,
    cppAliases: shardAliases(manifest.shards),
  };
}

/** Bind to the actual consumer, including a patched plugin or temporary development checkout. */
export async function pluginShardConsumer(directory: string, shards: Record<string, string>) {
  const path = join(directory, 'uapkg.json');
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular consumer manifest at ' + path);
  const result = await new ManifestReader().read(directory);
  if (!result.ok) throw new Error(path + ': ' + result.diagnostics.map((item) => item.message).join(' '));
  return { directory, shards, cppAliases: shardAliases(result.value.shards) };
}

/** Read the actual installed layout, including changes introduced by a saved patch.
 * Build settings belong to the integrity-checked package, not the registry index. */
export async function readManagedShard(directory: string, entry: LockShard) {
  const path = join(directory, 'uapkg.json');
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular shard manifest at ' + path);
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const manifest = PublishedShardManifestSchema.parse(raw);
  if (manifest.name !== entry.name || manifest.version !== entry.version)
    throw new Error('Invalid shard package identity for ' + entry.name + '.');
  await inspectShardSource(directory, { shardType: manifest.shardType });
  return { raw, manifest };
}

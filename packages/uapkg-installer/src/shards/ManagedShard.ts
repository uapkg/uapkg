import { sameExperiments } from '@uapkg/common-schema';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectShardSource, shardAliases, ManifestReader } from '@uapkg/package-manifest';
import {
  effectiveShardBuild,
  ignoredSettingsWarnings,
  PublishedShardManifestSchema,
  type LockShard,
  type Manifest,
} from '@uapkg/package-manifest-schema';
import type { ShardBindingNode } from '#installer/shards/ShardBindings.ts';

export type ShardSettings = Pick<ShardBindingNode, 'local' | 'shardType' | 'cppAliases' | 'build' | 'experimental'> & {
  ignoredSettings: ReturnType<typeof ignoredSettingsWarnings>;
};

export function shardSettings({ manifest, local }: { manifest: Manifest; local?: string }): ShardSettings {
  if (manifest.kind !== 'shard') throw new Error('Expected a shard manifest.');
  const build = effectiveShardBuild(manifest);
  return {
    local,
    shardType: manifest.shardType,
    ignoredSettings: ignoredSettingsWarnings(manifest),
    experimental: manifest.experimental,
    build,
    cppAliases: shardAliases(manifest.dependencies),
  };
}

/** Bind to the actual consumer, including a patched plugin or temporary development checkout. */
export async function pluginShardConsumer(
  directory: string,
  shards: Record<string, string>,
  entry: Pick<LockShard, 'experimental'>,
) {
  const path = join(directory, 'uapkg.json');
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular consumer manifest at ' + path);
  const result = await new ManifestReader().read(directory);
  if (!result.ok) throw new Error(path + ': ' + result.diagnostics.map((item) => item.message).join(' '));
  if (!sameExperiments(result.value, entry))
    throw new Error('Experimental settings in ' + path + ' differ from uapkg.lock. Run uapkg install.');
  return {
    directory,
    shards,
    cppAliases: shardAliases(result.value.dependencies),
  };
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
  if (!sameExperiments(manifest, entry))
    throw new Error('Experimental settings in ' + path + ' differ from uapkg.lock. Run uapkg install.');
  await inspectShardSource(directory, manifest);
  return { raw, manifest };
}

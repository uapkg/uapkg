import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, posix, relative, resolve } from 'node:path';
import { stateDirectoryExists, toForwardSlash } from '@uapkg/common';
import { PackageVersionSchema } from '@uapkg/common-schema';
import { CheckoutPathSchema, type Lockfile, type Manifest } from '@uapkg/package-manifest-schema';
import { activeOverride } from '#installer/core/LocalPluginCheckout.ts';
import { runtimeKey, runtimeName, token } from '#installer/shards/ShardCpp.ts';
import { shardLocations, type ShardLocation } from '#installer/shards/ShardLocation.ts';

export interface ShardRuntimeInfo {
  mode: 'embedded' | 'runtime';
  version: string;
  runtime?: string;
}

/** A development link substitutes both the checkout and the version of a pin.
 * Only resolve an explicit manifest path if it may traverse a symlink. */
async function bindingIdentity(
  workspace: string,
  manifest: Manifest,
  { entry, path }: ShardLocation,
  version: string,
  directory: string,
) {
  const { name, local } = entry;
  const link = activeOverride(manifest, name, entry)?.link;
  if (!link) return entry.version === version && path === directory ? { name, version, local } : undefined;
  if (local || !CheckoutPathSchema.safeParse(directory).success) return;
  if (posix.normalize(link).replace(/\/$/, '') !== directory) {
    try {
      const root = await realpath(workspace);
      const checkout = await realpath(resolve(workspace, link));
      if (toForwardSlash(relative(root, checkout)) !== directory) return;
    } catch {
      return;
    }
  }
  return { name, version, local: directory };
}

/** Read the last generated graph once. No path from the map is opened. */
export async function readShardRuntimeMap(
  workspace: string,
  manifest: Manifest,
  lock: Lockfile,
  locations = shardLocations(lock.shards),
) {
  const result = new Map<string, ShardRuntimeInfo>();
  if (!locations.size) return result;
  const byKey = new Map([...locations].map(([id, location]) => [token(id), location]));
  try {
    let dir = workspace;
    for (const part of ['.uapkg', manifest.vendor ? 'bindings' : 'state', 'shards']) {
      dir = join(dir, part);
      if (!(await stateDirectoryExists(dir, false))) return result;
    }
    const file = join(dir, 'bindings.json');
    if (!(await lstat(file)).isFile()) return result;
    const { nodes } = JSON.parse(await readFile(file, 'utf8'));
    for (const [key, node] of Object.entries(nodes)) {
      const location = byKey.get(key);
      if (!location || !node || typeof node !== 'object' || !('version' in node)) continue;
      if (!('name' in node) || node.name !== location.entry.name) continue;
      if (!('directory' in node) || typeof node.directory !== 'string') continue;
      const version = PackageVersionSchema.safeParse(node.version);
      if (!version.success || !('dependencies' in node) || !Array.isArray(node.dependencies)) continue;
      const identity = await bindingIdentity(workspace, manifest, location, version.data, node.directory);
      if (!identity) continue;
      if (!('shardType' in node) || (node.shardType !== 'runtime' && node.shardType !== 'embedded')) continue;
      const runtime = node.shardType === 'runtime' ? runtimeName(runtimeKey(key, identity)) : undefined;
      if (
        runtime
          ? !('modules' in node) || !Array.isArray(node.modules) || node.modules[0] !== runtime
          : 'modules' in node
      )
        continue;
      const info: ShardRuntimeInfo = {
        mode: node.shardType,
        version: version.data,
        ...(runtime && manifest.kind === 'project' && { runtime }),
      };
      result.set(location.id, info);
      if (!identity.local || !('aliases' in node) || !Array.isArray(node.aliases)) continue;
      for (const alias of node.aliases) {
        const other = byKey.get(alias);
        if (!other || Object.hasOwn(nodes, alias) || other.entry.name !== identity.name) continue;
        const target = await bindingIdentity(workspace, manifest, other, version.data, node.directory);
        if (target?.local === identity.local) result.set(other.id, info);
      }
    }
  } catch {
    // A clean checkout may have just the lockfile. Never infer embedded
    // isolation from missing, stale or unreadable build metadata.
    result.clear();
  }
  return result;
}

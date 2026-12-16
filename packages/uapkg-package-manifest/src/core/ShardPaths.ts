import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SHARD_INDEX_PATH, SHARD_MANAGED_PATHS } from '@uapkg/package-manifest-schema';

const storage = Object.freeze(SHARD_MANAGED_PATHS.filter((path) => path !== SHARD_INDEX_PATH));

/** An authored Source/UapkgIndex is ordinary package content. Skip only the generated link,
 * including when its target is absent after cleaning project state. */
export function shardPackageExclusions(root: string): readonly string[] {
  const source = join(root, 'Source');
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return storage;
  const link = join(root, SHARD_INDEX_PATH);
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return storage;
  const physical = realpathSync(root);
  const target = resolve(physical, 'Source', readlinkSync(link));
  return relative(join(physical, '.uapkg/state/UapkgIndex'), target) === '' ? SHARD_MANAGED_PATHS : storage;
}

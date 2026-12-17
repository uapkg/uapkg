import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SHARD_INDEX_PATH, SHARD_MANAGED_PATHS, SHARD_RUNTIME_PATH } from '@uapkg/package-manifest-schema';

const storage = Object.freeze(
  SHARD_MANAGED_PATHS.filter((path) => path !== SHARD_INDEX_PATH && path !== SHARD_RUNTIME_PATH),
);

/** Authored modules are ordinary package content. Skip the marked runtime and the
 * generated index link, even when its target is absent after cleaning project state. */
export function shardPackageExclusions(root: string): readonly string[] {
  const source = join(root, 'Source');
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return storage;
  const excluded = [...storage];
  const runtime = join(root, SHARD_RUNTIME_PATH);
  if (
    lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(join(runtime, '.uapkg-generated'), { throwIfNoEntry: false })?.isFile()
  )
    excluded.push(SHARD_RUNTIME_PATH);
  const link = join(root, SHARD_INDEX_PATH);
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return excluded;
  const physical = realpathSync(root);
  const target = resolve(physical, 'Source', readlinkSync(link));
  if (relative(join(physical, '.uapkg/state/UapkgIndex'), target) === '') excluded.push(SHARD_INDEX_PATH);
  return excluded;
}
